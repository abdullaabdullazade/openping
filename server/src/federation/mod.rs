//! Federation: shared channels between separate OpenPing servers (Slack
//! Connect / Mattermost Shared Channels), e.g. Acmecorp and a subsidiary.
//!
//! - Identity: every server has a stable id and an Ed25519 key, published at
//!   GET /api/federation/.well-known.
//! - Connecting: an admin creates a one-time invite token (URL, server id,
//!   public key, secret); the other admin pastes it. The joiner proves the
//!   secret over a signed request and both sides pin each other's key.
//! - Sharing: an admin offers a channel to a connected remote; the remote's
//!   admin maps it to a new or existing local channel. Messages, edits,
//!   deletes, reactions, thread replies and attachments then sync both ways.
//! - Transport: signed JSON envelopes POSTed server to server (see crypto.rs),
//!   a durable outbox fed by database triggers (migration 0038) with retry and
//!   per-share ordering, nonce + time window replay protection, idempotent
//!   apply, and loop prevention.
//!
//! Off unless FEDERATION_ENABLED=true.

pub mod crypto;
mod admin;
mod inbound;
mod outbound;

use std::{sync::OnceLock, time::Duration};

use axum::{routing, Router};
use ed25519_dalek::SigningKey;
use reqwest::StatusCode;
use serde_json::{json, Value};
use sqlx::PgPool;

use crate::{
    util::{new_id, now_ms},
    AppState,
};

pub use admin::{is_remote_member, rpc, Caller};

pub const H_FROM: &str = "x-osfed-from";
pub const H_CONN: &str = "x-osfed-conn";
pub const H_TS: &str = "x-osfed-ts";
pub const H_NONCE: &str = "x-osfed-nonce";
pub const H_SIG: &str = "x-osfed-sig";

pub const EVENTS_PATH: &str = "/api/federation/events";
pub const CONNECT_PATH: &str = "/api/federation/connect";

pub struct FedConfig {
    /// this server's public base URL as remotes reach it (no trailing slash)
    pub public_url: String,
    pub name: String,
    pub key_file: Option<String>,
    /// plain http remotes (development / tests only)
    pub allow_http: bool,
    /// classified channels may be shared with an explicit, audited reason
    pub allow_override: bool,
    /// classification names (lowercase substrings) that block sharing
    pub blocked: Vec<String>,
}

impl FedConfig {
    fn from_env() -> Option<anyhow::Result<Self>> {
        if std::env::var("FEDERATION_ENABLED").as_deref() != Ok("true") {
            return None;
        }
        Some((|| {
            let allow_http = std::env::var("FEDERATION_ALLOW_HTTP").as_deref() == Ok("true");
            anyhow::ensure!(
                !(allow_http && std::env::var("APP_ENV").as_deref() == Ok("production")),
                "refusing to start in production: FEDERATION_ALLOW_HTTP must not be true (server-to-server traffic must use https)"
            );
            let public_url = std::env::var("FEDERATION_PUBLIC_URL")
                .map_err(|_| anyhow::anyhow!("FEDERATION_PUBLIC_URL is required when FEDERATION_ENABLED=true"))?;
            let public_url = public_url.trim().trim_end_matches('/').to_string();
            anyhow::ensure!(
                url_allowed(&public_url, allow_http),
                "FEDERATION_PUBLIC_URL must be an https:// URL (http:// only with FEDERATION_ALLOW_HTTP=true)"
            );
            let blocked = std::env::var("FEDERATION_BLOCKED_CLASSIFICATIONS")
                .unwrap_or_else(|_| "confidential,restricted,secret".into())
                .split(',')
                .map(|s| s.trim().to_lowercase())
                .filter(|s| !s.is_empty())
                .collect();
            Ok(FedConfig {
                public_url,
                name: clean_text(&std::env::var("FEDERATION_SERVER_NAME").unwrap_or_else(|_| "OpenPing".into()), 60, "OpenPing"),
                key_file: std::env::var("FEDERATION_KEY_FILE").ok().filter(|s| !s.trim().is_empty()),
                allow_http,
                allow_override: std::env::var("FEDERATION_CONFIDENTIAL_OVERRIDE").as_deref() == Ok("true"),
                blocked,
            })
        })())
    }
}

pub struct Fed {
    pub cfg: FedConfig,
    pub server_id: String,
    key: SigningKey,
    http: reqwest::Client,
    /// wakes the outbox worker right after something was queued
    pub kick: tokio::sync::Notify,
}

static FED: OnceLock<Fed> = OnceLock::new();

/// The running federation, or None when it's turned off.
pub fn get() -> Option<&'static Fed> {
    FED.get()
}

/// Load or create this server's identity. Call after migrations.
pub async fn init(db: &PgPool) -> anyhow::Result<()> {
    let Some(cfg) = FedConfig::from_env() else { return Ok(()) };
    let cfg = cfg?;
    let row: Option<(String, Option<String>)> =
        sqlx::query_as("SELECT id, private_key FROM federation_server").fetch_optional(db).await?;
    let (server_id, db_key) = match row {
        Some(r) => r,
        None => {
            let id = new_id();
            let key = cfg.key_file.is_none().then(|| crypto::encode_key(&crypto::generate_key()));
            sqlx::query("INSERT INTO federation_server (id, private_key, created_at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING")
                .bind(&id).bind(&key).bind(now_ms()).execute(db).await?;
            // another instance may have won the race: use whatever is stored
            sqlx::query_as("SELECT id, private_key FROM federation_server").fetch_one(db).await?
        }
    };
    let key = match &cfg.key_file {
        Some(path) => load_or_create_key_file(path)?,
        None => match db_key {
            Some(k) => crypto::decode_key(&k).ok_or_else(|| anyhow::anyhow!("federation_server.private_key is corrupt"))?,
            None => {
                // the key used to live in a file; keep one in the database from now on
                let k = crypto::generate_key();
                sqlx::query("UPDATE federation_server SET private_key = $1").bind(crypto::encode_key(&k)).execute(db).await?;
                tracing::warn!("federation: no FEDERATION_KEY_FILE and no stored key - generated a new key; remotes must reconnect");
                k
            }
        },
    };
    let http = reqwest::Client::builder()
        // a remote must answer itself: following redirects would let it point us anywhere
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(30))
        .user_agent("OpenPing-Federation/1")
        .build()?;
    tracing::info!("federation on: server {} ({}) at {}, key {}", cfg.name, server_id, cfg.public_url, crypto::public_key(&key));
    let _ = FED.set(Fed { cfg, server_id, key, http, kick: tokio::sync::Notify::new() });
    Ok(())
}

fn load_or_create_key_file(path: &str) -> anyhow::Result<SigningKey> {
    match std::fs::read_to_string(path) {
        Ok(s) => crypto::decode_key(&s).ok_or_else(|| anyhow::anyhow!("FEDERATION_KEY_FILE {path}: not a valid key")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let k = crypto::generate_key();
            std::fs::write(path, crypto::encode_key(&k)).map_err(|e| anyhow::anyhow!("FEDERATION_KEY_FILE {path}: {e}"))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
            }
            tracing::info!("federation: generated a new key in {path}");
            Ok(k)
        }
        Err(e) => Err(anyhow::anyhow!("FEDERATION_KEY_FILE {path}: {e}")),
    }
}

/// HTTP endpoints (they answer 404 while federation is off).
pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/federation/.well-known", routing::get(inbound::well_known))
        .route(CONNECT_PATH, routing::post(inbound::connect))
        .route(EVENTS_PATH, routing::post(inbound::events))
        .route("/api/federation/files/{id}", routing::get(inbound::file))
}

/// Start the outbox worker (no-op while federation is off).
pub fn spawn(st: AppState) {
    if get().is_some() {
        outbound::spawn(st);
    }
}

impl Fed {
    pub fn public_key(&self) -> String {
        crypto::public_key(&self.key)
    }

    pub fn identity(&self) -> Value {
        json!({
            "id": self.server_id,
            "name": self.cfg.name,
            "publicKey": self.public_key(),
            "endpoint": self.cfg.public_url,
            "protocol": 1,
        })
    }

    /// Signature headers for one request to `to` over connection `conn`.
    fn signed_headers(&self, method: &str, path: &str, to: &str, conn: &str, body: Option<&Value>) -> anyhow::Result<Vec<(&'static str, String)>> {
        let ts = now_ms();
        let nonce = crypto::new_nonce();
        let hash = crypto::body_hash(body);
        let parts = crypto::SignedParts { method, path, from: &self.server_id, to, conn, ts, nonce: &nonce, body_hash: &hash };
        let sig = crypto::sign(&self.key, &parts).ok_or_else(|| anyhow::anyhow!("unsignable request"))?;
        Ok(vec![
            (H_FROM, self.server_id.clone()),
            (H_CONN, conn.to_string()),
            (H_TS, ts.to_string()),
            (H_NONCE, nonce),
            (H_SIG, sig),
        ])
    }

    /// Signed POST of a JSON body (sent in canonical form). Returns the status
    /// and the JSON reply (Null if the reply isn't JSON).
    pub async fn post(&self, endpoint: &str, path: &str, to: &str, conn: &str, body: &Value) -> anyhow::Result<(StatusCode, Value)> {
        let mut req = self
            .http
            .post(format!("{endpoint}{path}"))
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(crypto::canonical(body));
        for (k, v) in self.signed_headers("POST", path, to, conn, Some(body))? {
            req = req.header(k, v);
        }
        let res = req.send().await?;
        let status = res.status();
        let bytes = read_capped(res, 256 * 1024).await?;
        Ok((status, serde_json::from_slice(&bytes).unwrap_or(Value::Null)))
    }

    /// Signed GET of a file attachment from the server that has it.
    pub async fn get_file(&self, endpoint: &str, path: &str, to: &str, conn: &str, max: usize) -> anyhow::Result<Option<Vec<u8>>> {
        let mut req = self.http.get(format!("{endpoint}{path}"));
        for (k, v) in self.signed_headers("GET", path, to, conn, None)? {
            req = req.header(k, v);
        }
        let res = req.send().await?;
        match res.status() {
            s if s.is_success() => Ok(Some(read_capped(res, max).await?)),
            StatusCode::NOT_FOUND | StatusCode::GONE => Ok(None),
            s => anyhow::bail!("file fetch: HTTP {s}"),
        }
    }
}

/// Read a response body, refusing anything larger than `max` bytes.
async fn read_capped(mut res: reqwest::Response, max: usize) -> anyhow::Result<Vec<u8>> {
    if res.content_length().is_some_and(|n| n as usize > max) {
        anyhow::bail!("response too large");
    }
    let mut out = Vec::new();
    while let Some(chunk) = res.chunk().await? {
        out.extend_from_slice(&chunk);
        anyhow::ensure!(out.len() <= max, "response too large");
    }
    Ok(out)
}

pub fn url_allowed(url: &str, allow_http: bool) -> bool {
    let rest = if let Some(r) = url.strip_prefix("https://") {
        r
    } else if let Some(r) = url.strip_prefix("http://").filter(|_| allow_http) {
        r
    } else {
        return false;
    };
    let host = rest.split('/').next().unwrap_or("");
    !host.is_empty()
        && !host.contains('@')
        && rest.len() <= 200
        && rest.chars().all(|c| c.is_ascii_graphic() && !matches!(c, '?' | '#' | '\\' | '"' | '<' | '>'))
}

/// Ids from remotes (message, reaction, file, user, share, event): our own
/// id alphabet, bounded length.
pub fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
}

/// Display text from a remote: no control characters, trimmed, bounded.
pub fn clean_text(raw: &str, max: usize, fallback: &str) -> String {
    let s: String = raw.chars().filter(|c| !c.is_control()).collect::<String>().trim().chars().take(max).collect();
    if s.is_empty() { fallback.to_string() } else { s }
}

/// Is this classification name one that may not leave the org?
pub fn classification_blocked(blocked: &[String], name: &str) -> bool {
    let n = name.to_lowercase();
    blocked.iter().any(|b| n.contains(b.as_str()))
}

/// Queue a control event (share offer/accept/end) for a remote.
pub async fn enqueue<'e, E: sqlx::PgExecutor<'e>>(db: E, remote_id: &str, share_id: Option<&str>, kind: &str, payload: Value) -> sqlx::Result<()> {
    let now = now_ms();
    sqlx::query(
        "INSERT INTO federation_outbox (event_id, remote_id, share_id, kind, payload, created_at, next_attempt_at) VALUES ($1,$2,$3,$4,$5,$6,$6)",
    )
    .bind(new_id())
    .bind(remote_id)
    .bind(share_id)
    .bind(kind)
    .bind(payload)
    .bind(now)
    .execute(db)
    .await?;
    if let Some(f) = get() {
        f.kick.notify_one();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn urls() {
        assert!(url_allowed("https://chat.example.az", false));
        assert!(url_allowed("https://chat.example.az:8443/os", false));
        assert!(!url_allowed("http://chat.example.az", false));
        assert!(url_allowed("http://127.0.0.1:4261", true));
        assert!(!url_allowed("ftp://x", true));
        assert!(!url_allowed("https://user@evil", false));
        assert!(!url_allowed("https://", false));
        assert!(!url_allowed("https://a b", false));
    }

    #[test]
    fn ids_and_text() {
        assert!(valid_id("0190f3a2b4c47d8e9f00112233445566"));
        assert!(!valid_id("../etc"));
        assert!(!valid_id(""));
        assert!(!valid_id(&"a".repeat(65)));
        assert_eq!(clean_text("  Aysel\u{0007} M.\n ", 80, "x"), "Aysel M.");
        assert_eq!(clean_text("\n", 80, "Unknown"), "Unknown");
    }

    #[test]
    fn classification_policy() {
        let b = vec!["confidential".to_string(), "secret".to_string()];
        assert!(classification_blocked(&b, "Confidential"));
        assert!(classification_blocked(&b, "Strictly confidential"));
        assert!(classification_blocked(&b, "TOP SECRET"));
        assert!(!classification_blocked(&b, "Internal"));
        assert!(!classification_blocked(&b, "Public"));
    }
}
