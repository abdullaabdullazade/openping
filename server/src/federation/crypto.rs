//! Federation request signing: Ed25519 over a fixed, line-based signing string
//! that covers the method, path, both server ids, the connection, a timestamp,
//! a one-time nonce and the SHA-256 of the canonical JSON body.
//!
//! Pure logic only (no database, no HTTP) so it can be unit tested; the
//! nonce store is a trait so replay rejection is tested with an in-memory one.

use data_encoding::{BASE64URL_NOPAD, HEXLOWER};
use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use serde_json::Value;
use sha2::{Digest, Sha256};

/// Version tag at the top of every signing string: a signature made for this
/// protocol can never be valid for anything else.
const DOMAIN: &str = "OSFED1";
/// Requests older/newer than this (clock skew + transit) are refused. Nonces
/// are remembered for at least twice as long, so a replay can't slip in.
pub const MAX_SKEW_MS: i64 = 5 * 60 * 1000;

/// Canonical JSON: object keys sorted by their UTF-8 bytes, no insignificant
/// whitespace, strings escaped by serde_json. Both servers sign and verify
/// this form, so a proxy that re-encodes the body doesn't break signatures,
/// and what is verified is exactly what is acted on.
pub fn canonical(v: &Value) -> String {
    let mut out = String::new();
    write_canonical(v, &mut out);
    out
}

fn write_canonical(v: &Value, out: &mut String) {
    match v {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort_by(|a, b| a.as_bytes().cmp(b.as_bytes()));
            out.push('{');
            for (i, k) in keys.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(k).unwrap_or_default());
                out.push(':');
                write_canonical(&map[k.as_str()], out);
            }
            out.push('}');
        }
        Value::Array(items) => {
            out.push('[');
            for (i, x) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_canonical(x, out);
            }
            out.push(']');
        }
        other => out.push_str(&serde_json::to_string(other).unwrap_or_default()),
    }
}

/// SHA-256 (hex) of the canonical form of a body; "" for no body (GET).
pub fn body_hash(body: Option<&Value>) -> String {
    let bytes = body.map(canonical).unwrap_or_default();
    HEXLOWER.encode(&Sha256::digest(bytes.as_bytes()))
}

/// Everything a signature covers.
#[derive(Clone, Debug)]
pub struct SignedParts<'a> {
    pub method: &'a str,
    pub path: &'a str,
    /// sender's server id
    pub from: &'a str,
    /// receiver's server id: a request can't be replayed against another server
    pub to: &'a str,
    /// connection (invite) id
    pub conn: &'a str,
    pub ts: i64,
    pub nonce: &'a str,
    pub body_hash: &'a str,
}

/// Fields are joined by "\n"; none of them may contain one, so the string
/// can't be re-split into different fields.
pub fn signing_string(p: &SignedParts) -> Option<String> {
    let fields = [p.method, p.path, p.from, p.to, p.conn, p.nonce, p.body_hash];
    if fields.iter().any(|f| f.is_empty() || f.contains('\n') || f.contains('\r')) {
        return None;
    }
    Some(format!(
        "{DOMAIN}\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}",
        p.method.to_ascii_uppercase(),
        p.path,
        p.from,
        p.to,
        p.conn,
        p.ts,
        p.nonce,
        p.body_hash
    ))
}

pub fn generate_key() -> SigningKey {
    use rand::RngCore;
    let mut seed = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut seed);
    SigningKey::from_bytes(&seed)
}

pub fn encode_key(k: &SigningKey) -> String {
    BASE64URL_NOPAD.encode(&k.to_bytes())
}

pub fn decode_key(s: &str) -> Option<SigningKey> {
    let b = BASE64URL_NOPAD.decode(s.trim().as_bytes()).ok()?;
    Some(SigningKey::from_bytes(&b.try_into().ok()?))
}

pub fn public_key(k: &SigningKey) -> String {
    BASE64URL_NOPAD.encode(k.verifying_key().as_bytes())
}

pub fn decode_public(s: &str) -> Option<VerifyingKey> {
    let b: [u8; 32] = BASE64URL_NOPAD.decode(s.trim().as_bytes()).ok()?.try_into().ok()?;
    let k = VerifyingKey::from_bytes(&b).ok()?;
    // small-order keys would make "valid" signatures trivial to produce
    (!k.is_weak()).then_some(k)
}

pub fn sign(k: &SigningKey, p: &SignedParts) -> Option<String> {
    let s = signing_string(p)?;
    Some(BASE64URL_NOPAD.encode(&k.sign(s.as_bytes()).to_bytes()))
}

/// Strict verification (rejects malleable / non-canonical signatures).
pub fn verify(public: &str, p: &SignedParts, sig: &str) -> bool {
    let (Some(key), Some(s)) = (decode_public(public), signing_string(p)) else { return false };
    let Ok(bytes) = BASE64URL_NOPAD.decode(sig.trim().as_bytes()) else { return false };
    let Ok(arr) = <[u8; 64]>::try_from(bytes.as_slice()) else { return false };
    key.verify_strict(s.as_bytes(), &Signature::from_bytes(&arr)).is_ok()
}

pub fn new_nonce() -> String {
    use rand::RngCore;
    let mut b = [0u8; 18];
    rand::rngs::OsRng.fill_bytes(&mut b);
    BASE64URL_NOPAD.encode(&b)
}

pub fn valid_nonce(n: &str) -> bool {
    (16..=64).contains(&n.len()) && n.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
}

/// Remembers nonces: `insert_new` is true only the first time a
/// (server, nonce) pair is seen.
#[allow(async_fn_in_trait)]
pub trait NonceStore {
    async fn insert_new(&self, server: &str, nonce: &str, now: i64) -> anyhow::Result<bool>;
}

#[derive(Debug, PartialEq)]
pub enum Rejected {
    Malformed,
    Stale,
    BadSignature,
    Replay,
}

/// Verify a request: shape, time window, signature, then nonce (only after the
/// signature, so strangers can't fill the nonce table).
pub async fn authenticate<S: NonceStore>(
    store: &S,
    public: &str,
    p: &SignedParts<'_>,
    sig: &str,
    now: i64,
) -> Result<(), Rejected> {
    if !valid_nonce(p.nonce) || signing_string(p).is_none() {
        return Err(Rejected::Malformed);
    }
    if (now - p.ts).abs() > MAX_SKEW_MS {
        return Err(Rejected::Stale);
    }
    if !verify(public, p, sig) {
        return Err(Rejected::BadSignature);
    }
    match store.insert_new(p.from, p.nonce, now).await {
        Ok(true) => Ok(()),
        Ok(false) => Err(Rejected::Replay),
        // can't record it: refuse rather than risk accepting a replay
        Err(_) => Err(Rejected::Replay),
    }
}

/// Constant-time comparison for invite secrets (hex digests of equal length).
pub fn ct_eq(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

pub fn sha256_hex(s: &str) -> String {
    HEXLOWER.encode(&Sha256::digest(s.as_bytes()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::{collections::HashSet, sync::Mutex};

    struct Mem(Mutex<HashSet<(String, String)>>);
    impl NonceStore for Mem {
        async fn insert_new(&self, server: &str, nonce: &str, _now: i64) -> anyhow::Result<bool> {
            Ok(self.0.lock().unwrap().insert((server.into(), nonce.into())))
        }
    }

    fn parts<'a>(nonce: &'a str, hash: &'a str, ts: i64) -> SignedParts<'a> {
        SignedParts { method: "POST", path: "/api/federation/events", from: "srvA", to: "srvB", conn: "c1", ts, nonce, body_hash: hash }
    }

    #[test]
    fn canonical_sorts_keys_and_strips_whitespace() {
        let v: Value = serde_json::from_str(r#"{ "b": 1, "a": { "z": [1, 2, {"y": "x", "c": null}], "m": true }, "A": "é\n" }"#).unwrap();
        assert_eq!(canonical(&v), r#"{"A":"é\n","a":{"m":true,"z":[1,2,{"c":null,"y":"x"}]},"b":1}"#);
        // same value, different key order / spacing => same canonical form and hash
        let w: Value = serde_json::from_str(r#"{"A":"é\n","b":1,"a":{"m":true,"z":[1,2,{"y":"x","c":null}]}}"#).unwrap();
        assert_eq!(canonical(&v), canonical(&w));
        assert_eq!(body_hash(Some(&v)), body_hash(Some(&w)));
        // a changed value changes the hash
        assert_ne!(body_hash(Some(&v)), body_hash(Some(&json!({"b": 2}))));
        // empty body (GET) is the hash of ""
        assert_eq!(body_hash(None), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    }

    #[test]
    fn sign_and_verify() {
        let k = generate_key();
        let pubk = public_key(&k);
        let h = body_hash(Some(&json!({"kind": "message.create"})));
        let p = parts("nonce-0123456789abcdef", &h, 1_000);
        let sig = sign(&k, &p).unwrap();
        assert!(verify(&pubk, &p, &sig));
        // any covered field changed => invalid
        assert!(!verify(&pubk, &SignedParts { path: "/api/federation/files/x", ..p.clone() }, &sig));
        assert!(!verify(&pubk, &SignedParts { to: "srvC", ..p.clone() }, &sig));
        assert!(!verify(&pubk, &SignedParts { conn: "c2", ..p.clone() }, &sig));
        assert!(!verify(&pubk, &SignedParts { ts: 1_001, ..p.clone() }, &sig));
        assert!(!verify(&pubk, &SignedParts { nonce: "nonce-0123456789abcdeX", ..p.clone() }, &sig));
        let h2 = body_hash(Some(&json!({"kind": "message.delete"})));
        assert!(!verify(&pubk, &SignedParts { body_hash: &h2, ..p.clone() }, &sig));
        // another server's key => invalid; garbage signature/key => invalid
        assert!(!verify(&public_key(&generate_key()), &p, &sig));
        assert!(!verify(&pubk, &p, "not-a-signature"));
        assert!(!verify("bad-key", &p, &sig));
        // newline injection can't produce a signing string
        assert!(signing_string(&SignedParts { conn: "c1\nPOST", ..p.clone() }).is_none());
        // keys round-trip
        assert_eq!(public_key(&decode_key(&encode_key(&k)).unwrap()), pubk);
    }

    #[tokio::test]
    async fn replay_and_staleness_rejected() {
        let store = Mem(Mutex::new(HashSet::new()));
        let k = generate_key();
        let pubk = public_key(&k);
        let h = body_hash(Some(&json!({"x": 1})));
        let now = 10_000_000;
        let p = parts("nonce-aaaaaaaaaaaaaaaa", &h, now);
        let sig = sign(&k, &p).unwrap();
        assert_eq!(authenticate(&store, &pubk, &p, &sig, now).await, Ok(()));
        // exact same request again => replay
        assert_eq!(authenticate(&store, &pubk, &p, &sig, now + 10).await, Err(Rejected::Replay));
        // outside the window => stale (even with a fresh nonce)
        let old = parts("nonce-bbbbbbbbbbbbbbbb", &h, now - MAX_SKEW_MS - 1);
        let sig_old = sign(&k, &old).unwrap();
        assert_eq!(authenticate(&store, &pubk, &old, &sig_old, now).await, Err(Rejected::Stale));
        let future = parts("nonce-cccccccccccccccc", &h, now + MAX_SKEW_MS + 1);
        let sig_f = sign(&k, &future).unwrap();
        assert_eq!(authenticate(&store, &pubk, &future, &sig_f, now).await, Err(Rejected::Stale));
        // bad signature doesn't burn the nonce
        let p2 = parts("nonce-dddddddddddddddd", &h, now);
        assert_eq!(authenticate(&store, &pubk, &p2, &sig, now).await, Err(Rejected::BadSignature));
        let sig2 = sign(&k, &p2).unwrap();
        assert_eq!(authenticate(&store, &pubk, &p2, &sig2, now).await, Ok(()));
        // malformed nonce
        let p3 = parts("short", &h, now);
        assert_eq!(authenticate(&store, &pubk, &p3, &sign(&k, &p3).unwrap(), now).await, Err(Rejected::Malformed));
    }

    #[test]
    fn constant_time_eq() {
        assert!(ct_eq(&sha256_hex("a"), &sha256_hex("a")));
        assert!(!ct_eq(&sha256_hex("a"), &sha256_hex("b")));
        assert!(!ct_eq("ab", "abc"));
    }
}
