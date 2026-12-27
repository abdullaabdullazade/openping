//! Small versions of uploaded pictures (`/api/files/{id}?w=720`): a phone
//! photo is megabytes, the chat shows it 350 pixels wide.
//!
//! Made the first time someone asks and kept beside the original as
//! `<id>_w<width>` (no row in `files` has such an id, so it can't be fetched
//! by name). An empty one means "use the original": it is animated, already
//! small, or not something we can read.

use std::io::Cursor;

use image::{
    codecs::{jpeg::JpegEncoder, png::PngDecoder, webp::WebPDecoder},
    DynamicImage, ImageDecoder, ImageFormat, ImageReader, Limits,
};

use crate::storage::Storage;

/// 128: avatars. 720: a picture in a message on a high-density screen.
const WIDTHS: [u32; 2] = [128, 720];
/// Smaller originals are sent as they are; bigger ones aren't loaded.
const SOURCE_BYTES: std::ops::RangeInclusive<i64> = 30_000..=40_000_000;
/// A tiny file can claim to be a huge picture.
const MAX_SIDE: u32 = 16_000;
const MAX_DECODED: u64 = 256 * 1024 * 1024;

/// The small version (content type, bytes), or None: send the original.
pub async fn small(storage: &Storage, id: &str, content_type: &str, size: i64, width: u32) -> Option<(&'static str, Vec<u8>)> {
    if !WIDTHS.contains(&width) || !SOURCE_BYTES.contains(&size) || !matches!(content_type, "image/jpeg" | "image/png" | "image/webp") {
        return None;
    }
    let key = format!("{id}_w{width}");
    if let Some(kept) = storage.get(&key).await.ok()? {
        return typed(kept);
    }
    // decoding takes memory: two at a time, whoever waited finds it ready
    static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    let _slot = SLOTS.acquire().await.ok()?;
    if let Some(kept) = storage.get(&key).await.ok()? {
        return typed(kept);
    }
    let original = storage.get(id).await.ok()??;
    let made = tokio::task::spawn_blocking(move || shrink(&original, width)).await.ok()?.unwrap_or_default();
    if let Err(e) = storage.put(&key, &made).await {
        tracing::warn!("keeping {key} failed: {e:#}");
    }
    typed(made)
}

fn typed(bytes: Vec<u8>) -> Option<(&'static str, Vec<u8>)> {
    match bytes.first()? {
        0xFF => Some(("image/jpeg", bytes)),
        _ => Some(("image/png", bytes)),
    }
}

fn shrink(original: &[u8], width: u32) -> Option<Vec<u8>> {
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_SIDE);
    limits.max_image_height = Some(MAX_SIDE);
    limits.max_alloc = Some(MAX_DECODED);
    let mut reader = ImageReader::new(Cursor::new(original)).with_guessed_format().ok()?;
    let animated = match reader.format()? {
        ImageFormat::Png => PngDecoder::with_limits(Cursor::new(original), limits.clone()).ok()?.is_apng().ok()?,
        ImageFormat::WebP => WebPDecoder::new(Cursor::new(original)).ok()?.has_animation(),
        ImageFormat::Jpeg => false,
        _ => return None,
    };
    if animated {
        return None;
    }
    reader.limits(limits);
    let mut decoder = reader.into_decoder().ok()?;
    let turned = decoder.orientation().ok()?; // how the phone was held
    let mut img = DynamicImage::from_decoder(decoder).ok()?;
    img.apply_orientation(turned);
    if img.width() > width {
        img = img.thumbnail(width, u32::MAX);
    }
    let mut out = Vec::new();
    let see_through = img.color().has_alpha() && img.to_rgba8().pixels().any(|p| p[3] < 255);
    if see_through {
        img.write_to(&mut Cursor::new(&mut out), ImageFormat::Png).ok()?;
    } else {
        img.to_rgb8().write_with_encoder(JpegEncoder::new_with_quality(&mut out, 82)).ok()?;
    }
    (out.len() < original.len() * 3 / 4).then_some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{Rgb, RgbImage, Rgba, RgbaImage};

    fn png(img: impl Into<DynamicImage>) -> Vec<u8> {
        let mut out = Vec::new();
        img.into().write_to(&mut Cursor::new(&mut out), ImageFormat::Png).unwrap();
        out
    }
    fn noise(x: u32, y: u32) -> u8 {
        (x.wrapping_mul(7919) ^ y.wrapping_mul(104_729)).wrapping_mul(2_654_435_761).to_be_bytes()[0]
    }

    #[test]
    fn big_pictures_shrink_and_keep_their_shape() {
        let big = png(RgbImage::from_fn(1600, 800, |x, y| Rgb([noise(x, y), noise(y, x), 90])));
        let small = shrink(&big, 720).unwrap();
        let (ct, small) = typed(small).unwrap();
        let img = image::load_from_memory(&small).unwrap();
        assert_eq!((ct, img.width(), img.height()), ("image/jpeg", 720, 360));
        assert!(small.len() * 4 < big.len());
    }

    #[test]
    fn transparency_stays() {
        let logo = png(RgbaImage::from_fn(1500, 1500, |x, y| Rgba([noise(x, y), 0, 0, if x < 700 { 0 } else { 255 }])));
        let (ct, small) = typed(shrink(&logo, 128).unwrap()).unwrap();
        assert_eq!(ct, "image/png");
        assert_eq!(image::load_from_memory(&small).unwrap().to_rgba8().get_pixel(5, 64)[3], 0);
    }

    #[test]
    fn unreadable_or_not_worth_it_means_the_original() {
        assert!(shrink(b"\x89PNG not really", 720).is_none());
        assert!(shrink(&png(RgbImage::from_pixel(300, 300, Rgb([1, 2, 3]))), 720).is_none());
        assert!(typed(vec![]).is_none());
    }
}
