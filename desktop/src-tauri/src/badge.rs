//! Slack-style taskbar badge: a red circle with the mention count, or a small
//! dot when there are only unread messages. Drawn in code (32x32 RGBA).

const FONT: [[u8; 5]; 11] = [
    [0b111, 0b101, 0b101, 0b101, 0b111], // 0
    [0b010, 0b110, 0b010, 0b010, 0b111], // 1
    [0b111, 0b001, 0b111, 0b100, 0b111], // 2
    [0b111, 0b001, 0b111, 0b001, 0b111], // 3
    [0b101, 0b101, 0b111, 0b001, 0b001], // 4
    [0b111, 0b100, 0b111, 0b001, 0b111], // 5
    [0b111, 0b100, 0b111, 0b101, 0b111], // 6
    [0b111, 0b001, 0b010, 0b010, 0b010], // 7
    [0b111, 0b101, 0b111, 0b101, 0b111], // 8
    [0b111, 0b101, 0b111, 0b001, 0b111], // 9
    [0b000, 0b010, 0b111, 0b010, 0b000], // +
];
const N: usize = 32;
const RED: [u8; 4] = [0xe0, 0x1e, 0x5a, 0xff];

fn circle(px: &mut [u8], r: f32) {
    let c = (N as f32 - 1.0) / 2.0;
    for y in 0..N {
        for x in 0..N {
            let d = ((x as f32 - c).powi(2) + (y as f32 - c).powi(2)).sqrt();
            // soft edge
            let a = (r - d + 0.5).clamp(0.0, 1.0);
            if a > 0.0 {
                let i = (y * N + x) * 4;
                px[i..i + 3].copy_from_slice(&RED[..3]);
                px[i + 3] = (a * 255.0) as u8;
            }
        }
    }
}

fn text(px: &mut [u8], glyphs: &[usize]) {
    let scale = if glyphs.len() == 1 { 4 } else { 3 };
    let w = glyphs.len() * 3 * scale + (glyphs.len() - 1) * scale;
    let h = 5 * scale;
    let (x0, y0) = ((N - w) / 2, (N - h) / 2);
    for (gi, g) in glyphs.iter().enumerate() {
        for (row, bits) in FONT[*g].iter().enumerate() {
            for col in 0..3 {
                if bits & (0b100 >> col) == 0 {
                    continue;
                }
                for dy in 0..scale {
                    for dx in 0..scale {
                        let x = x0 + gi * 4 * scale + col * scale + dx;
                        let y = y0 + row * scale + dy;
                        let i = (y * N + x) * 4;
                        px[i..i + 4].copy_from_slice(&[0xff, 0xff, 0xff, 0xff]);
                    }
                }
            }
        }
    }
}

/// RGBA pixels for the overlay, or None for no badge.
pub fn render(mentions: u32, unread: bool) -> Option<Vec<u8>> {
    let mut px = vec![0u8; N * N * 4];
    if mentions > 0 {
        circle(&mut px, 15.5);
        let glyphs: Vec<usize> = match mentions {
            1..=9 => vec![mentions as usize],
            10..=99 => vec![(mentions / 10) as usize, (mentions % 10) as usize],
            _ => vec![9, 10],
        };
        text(&mut px, &glyphs);
    } else if unread {
        circle(&mut px, 7.5);
    } else {
        return None;
    }
    Some(px)
}

pub const SIZE: u32 = N as u32;

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn badges() {
        assert!(render(0, false).is_none());
        assert_eq!(render(0, true).unwrap().len(), N * N * 4);
        for n in [1, 9, 10, 42, 99, 100, 5000] {
            assert_eq!(render(n, false).unwrap().len(), N * N * 4);
        }
    }
}
