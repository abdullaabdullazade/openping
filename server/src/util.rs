use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Time-ordered id (UUIDv7) without dashes.
pub fn new_id() -> String {
    uuid::Uuid::now_v7().simple().to_string()
}

pub fn join_code() -> String {
    use rand::Rng;
    const CHARS: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut rng = rand::thread_rng();
    (0..6)
        .map(|_| CHARS[rng.gen_range(0..CHARS.len())] as char)
        .collect()
}

/// Quill delta JSON -> plain text.
pub fn delta_text(body: &str) -> String {
    match serde_json::from_str::<serde_json::Value>(body) {
        Ok(v) => v["ops"]
            .as_array()
            .map(|ops| {
                ops.iter()
                    .filter_map(|o| o["insert"].as_str())
                    .collect::<String>()
            })
            .unwrap_or_default()
            .trim()
            .to_string(),
        Err(_) => body.to_string(),
    }
}
