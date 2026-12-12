//! Two-factor authentication: TOTP (RFC 6238, the codes authenticator apps
//! show) plus one-time recovery codes.

use data_encoding::BASE32_NOPAD;
use hmac::{Hmac, Mac};
use rand::{distributions::Alphanumeric, Rng, RngCore};
use sha1::Sha1;
use sha2::{Digest, Sha256};

const STEP: i64 = 30;
const DIGITS: u32 = 6;

/// A new random secret, base32 (what goes in the QR / is typed into the app).
pub fn new_secret() -> String {
    let mut b = [0u8; 20];
    rand::thread_rng().fill_bytes(&mut b);
    BASE32_NOPAD.encode(&b)
}

fn code_at(secret: &[u8], step: i64) -> u32 {
    let mut mac = Hmac::<Sha1>::new_from_slice(secret).expect("any key length");
    mac.update(&(step as u64).to_be_bytes());
    let h = mac.finalize().into_bytes();
    let off = (h[19] & 0xf) as usize;
    let bin = ((h[off] as u32 & 0x7f) << 24) | ((h[off + 1] as u32) << 16) | ((h[off + 2] as u32) << 8) | h[off + 3] as u32;
    bin % 10u32.pow(DIGITS)
}

/// The time step a code matches (±1 step for clock drift), if any.
/// Callers keep the last used step so a code can't be replayed.
pub fn verify(secret_b32: &str, code: &str, now_ms: i64) -> Option<i64> {
    let code = code.trim().replace(' ', "");
    if code.len() != DIGITS as usize || !code.bytes().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let want: u32 = code.parse().ok()?;
    let secret = BASE32_NOPAD.decode(secret_b32.as_bytes()).ok()?;
    let now = now_ms / 1000 / STEP;
    (-1..=1).map(|d| now + d).find(|&s| code_at(&secret, s) == want)
}

pub fn otpauth_uri(secret: &str, account: &str, issuer: &str) -> String {
    let enc = |s: &str| {
        s.bytes()
            .map(|b| match b {
                b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => (b as char).to_string(),
                _ => format!("%{b:02X}"),
            })
            .collect::<String>()
    };
    format!(
        "otpauth://totp/{}:{}?secret={secret}&issuer={}&algorithm=SHA1&digits=6&period=30",
        enc(issuer),
        enc(account),
        enc(issuer)
    )
}

pub fn qr_svg(data: &str) -> String {
    match qrcode::QrCode::new(data.as_bytes()) {
        Ok(q) => q
            .render::<qrcode::render::svg::Color>()
            .min_dimensions(180, 180)
            .quiet_zone(true)
            .build(),
        Err(_) => String::new(),
    }
}

/// Ten one-time recovery codes like "k3f9x-2mq7d".
pub fn recovery_codes() -> Vec<String> {
    let mut r = rand::thread_rng();
    (0..10)
        .map(|_| {
            let s: String = (&mut r).sample_iter(&Alphanumeric).take(10).map(|c| (c as char).to_ascii_lowercase()).collect();
            format!("{}-{}", &s[..5], &s[5..])
        })
        .collect()
}

/// Stored form of a recovery code (they're random, so a plain hash is enough).
pub fn hash_recovery(code: &str) -> String {
    let norm: String = code.trim().to_ascii_lowercase().chars().filter(|c| c.is_ascii_alphanumeric()).collect();
    BASE32_NOPAD.encode(&Sha256::digest(norm.as_bytes()))
}

#[cfg(test)]
mod tests {
    use super::*;

    // RFC 6238 appendix B (SHA1, secret "12345678901234567890"), 6-digit
    #[test]
    fn rfc6238_vectors() {
        let secret = b"12345678901234567890";
        assert_eq!(code_at(secret, 59 / 30), 287082);
        assert_eq!(code_at(secret, 1111111109 / 30), 81804);
        assert_eq!(code_at(secret, 1234567890 / 30), 5924);
        assert_eq!(code_at(secret, 2000000000 / 30), 279037);
    }

    #[test]
    fn verify_window_and_format() {
        let s = BASE32_NOPAD.encode(b"12345678901234567890");
        let t = 1111111109_000;
        assert_eq!(verify(&s, "081804", t), Some(1111111109 / 30));
        assert_eq!(verify(&s, "081 804", t), Some(1111111109 / 30));
        assert!(verify(&s, "081804", t + 30_000).is_some()); // one step late: ok
        assert!(verify(&s, "081804", t + 95_000).is_none()); // three steps late: no
        assert!(verify(&s, "81804", t).is_none());
        assert!(verify(&s, "abcdef", t).is_none());
    }

    #[test]
    fn recovery_codes_hash_normalised() {
        let c = recovery_codes();
        assert_eq!(c.len(), 10);
        assert_eq!(hash_recovery(&c[0]), hash_recovery(&c[0].to_uppercase().replace('-', " ")));
        assert_ne!(hash_recovery(&c[0]), hash_recovery(&c[1]));
    }

    #[test]
    fn uri_escapes() {
        let u = otpauth_uri("ABC", "a b@x.az", "Acmecorp");
        assert!(u.starts_with("otpauth://totp/Acmecorp:a%20b%40x.az?secret=ABC&issuer=Acmecorp"));
    }
}
