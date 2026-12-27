//! Huddle recording with LiveKit Egress (self-hosted, nothing leaves the
//! org). A participant starts/stops a RoomComposite egress through LiveKit's
//! Twirp API; everyone in the huddle sees the "Recording" indicator over the
//! realtime channel. When the egress finishes, the file is moved into file
//! storage (local folder or S3) and posted as a file message in the huddle's
//! channel / DM.
//!
//! Env (all optional; recording is off unless HUDDLE_RECORDING is set):
//!   HUDDLE_RECORDING        local | s3
//!     local: egress writes to a folder shared with this server
//!            (RECORDING_EGRESS_DIR as egress sees it, default /out;
//!             RECORDING_LOCAL_DIR as this server sees it, default ./data/recordings)
//!     s3:    egress uploads to the S3 bucket (S3_BUCKET, S3_ACCESS_KEY, S3_SECRET_KEY,
//!            S3_REGION; RECORDING_S3_ENDPOINT if egress reaches S3 at another address)
//!   RECORDING_VIDEO=true    MP4 with the video grid (needs Chrome in egress); default audio-only OGG
//!   RECORDING_MAX_MINUTES   stop automatically after this long (default 120)
//!   LIVEKIT_API_URL         LiveKit's HTTP API (default: LIVEKIT_PUBLIC_URL with ws -> http)

use std::{
    io::{Read, Seek, SeekFrom},
    path::PathBuf,
    sync::OnceLock,
};

use jsonwebtoken::{encode, EncodingKey, Header};
use serde::Serialize;
use serde_json::{json, Value};

use crate::realtime::{Change, HUDDLE_QUERIES};
use crate::{
    auth::audit_at,
    error::{ApiError, ApiResult},
    util::{new_id, now_ms},
    AppState,
};

#[derive(Clone, Debug)]
pub enum Output {
    Local { egress_dir: String, local_dir: PathBuf },
    S3 { endpoint: String, bucket: String, region: String, access_key: String, secret_key: String },
}

#[derive(Clone, Debug)]
pub struct RecordingConfig {
    pub output: Output,
    pub video: bool,
    pub max_ms: i64,
    pub api_url: String,
    /// our own page for egress to film (src/app/recording-template), as egress
    /// reaches the web app, e.g. http://host.docker.internal:4100/recording-template
    pub template_url: Option<String>,
}

/// None when recording isn't configured.
pub fn config() -> Option<&'static RecordingConfig> {
    static C: OnceLock<Option<RecordingConfig>> = OnceLock::new();
    C.get_or_init(|| match from_env() {
        Ok(c) => c,
        Err(e) => {
            tracing::error!("huddle recording off: {e}");
            None
        }
    })
    .as_ref()
}

fn from_env() -> anyhow::Result<Option<RecordingConfig>> {
    let get = |k: &str| std::env::var(k).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
    let output = match get("HUDDLE_RECORDING").as_deref() {
        None | Some("off") | Some("false") => return Ok(None),
        Some("local") => Output::Local {
            egress_dir: get("RECORDING_EGRESS_DIR").unwrap_or_else(|| "/out".into()).trim_end_matches('/').to_string(),
            local_dir: get("RECORDING_LOCAL_DIR").unwrap_or_else(|| "./data/recordings".into()).into(),
        },
        Some("s3") => Output::S3 {
            endpoint: get("RECORDING_S3_ENDPOINT").or_else(|| get("S3_ENDPOINT")).ok_or_else(|| anyhow::anyhow!("HUDDLE_RECORDING=s3 needs S3_ENDPOINT"))?,
            bucket: get("S3_BUCKET").unwrap_or_else(|| "openping".into()),
            region: get("S3_REGION").unwrap_or_else(|| "us-east-1".into()),
            access_key: get("S3_ACCESS_KEY").ok_or_else(|| anyhow::anyhow!("HUDDLE_RECORDING=s3 needs S3_ACCESS_KEY"))?,
            secret_key: get("S3_SECRET_KEY").ok_or_else(|| anyhow::anyhow!("HUDDLE_RECORDING=s3 needs S3_SECRET_KEY"))?,
        },
        Some(other) => anyhow::bail!("HUDDLE_RECORDING={other}: use local or s3"),
    };
    let api_url = get("LIVEKIT_API_URL").unwrap_or_else(|| {
        let public = get("LIVEKIT_PUBLIC_URL").unwrap_or_else(|| "ws://localhost:4280".into());
        public.replacen("wss://", "https://", 1).replacen("ws://", "http://", 1)
    });
    Ok(Some(RecordingConfig {
        output,
        video: get("RECORDING_VIDEO").as_deref() == Some("true"),
        max_ms: get("RECORDING_MAX_MINUTES").and_then(|m| m.parse::<i64>().ok()).filter(|m| *m > 0).unwrap_or(120) * 60_000,
        api_url: api_url.trim_end_matches('/').to_string(),
        template_url: get("RECORDING_TEMPLATE_URL").filter(|u| u.starts_with("http://") || u.starts_with("https://")),
    }))
}

impl RecordingConfig {
    fn ext(&self) -> &'static str {
        if self.video { "mp4" } else { "ogg" }
    }
    fn content_type(&self) -> &'static str {
        if self.video { "video/mp4" } else { "audio/ogg" }
    }
}

// ---- LiveKit Egress (Twirp) ------------------------------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RecordGrant {
    room_record: bool,
}

#[derive(Serialize)]
struct Claims {
    iss: String,
    sub: String,
    nbf: i64,
    exp: i64,
    video: RecordGrant,
}

/// Server API token: only the roomRecord grant, valid for a few minutes.
fn egress_token(key: &str, secret: &str) -> anyhow::Result<String> {
    let now = now_ms() / 1000;
    let claims = Claims { iss: key.into(), sub: "openping-server".into(), nbf: now - 10, exp: now + 600, video: RecordGrant { room_record: true } };
    Ok(encode(&Header::default(), &claims, &EncodingKey::from_secret(secret.as_bytes()))?)
}

fn client() -> &'static reqwest::Client {
    static C: OnceLock<reqwest::Client> = OnceLock::new();
    C.get_or_init(|| reqwest::Client::builder().timeout(std::time::Duration::from_secs(30)).build().expect("http client"))
}

async fn twirp(st: &AppState, rc: &RecordingConfig, method: &str, body: Value) -> anyhow::Result<Value> {
    let token = egress_token(&st.cfg.livekit_key, &st.cfg.livekit_secret)?;
    let r = client()
        .post(format!("{}/twirp/livekit.Egress/{method}", rc.api_url))
        .bearer_auth(token)
        .json(&body)
        .send()
        .await?;
    let status = r.status();
    let text = r.text().await.unwrap_or_default();
    anyhow::ensure!(status.is_success(), "LiveKit {method}: {status} {}", text.chars().take(300).collect::<String>());
    Ok(serde_json::from_str(&text)?)
}

/// protojson field: lowerCamelCase or the proto (snake_case) name.
fn field<'a>(v: &'a Value, camel: &str, snake: &str) -> &'a Value {
    if v[camel].is_null() { &v[snake] } else { &v[camel] }
}

/// int64s come back as strings in protojson.
fn int(v: &Value) -> i64 {
    v.as_i64().or_else(|| v.as_str().and_then(|s| s.parse().ok())).unwrap_or(0)
}

/// Egress status by name (protojson) or number; unset = EGRESS_STARTING.
fn egress_status(info: &Value) -> &'static str {
    const NAMES: [&str; 7] = [
        "EGRESS_STARTING", "EGRESS_ACTIVE", "EGRESS_ENDING", "EGRESS_COMPLETE", "EGRESS_FAILED", "EGRESS_ABORTED", "EGRESS_LIMIT_REACHED",
    ];
    match &info["status"] {
        Value::String(s) => NAMES.iter().find(|n| **n == s).copied().unwrap_or("EGRESS_STARTING"),
        Value::Number(n) => n.as_u64().and_then(|i| NAMES.get(i as usize)).copied().unwrap_or("EGRESS_STARTING"),
        _ => "EGRESS_STARTING",
    }
}

/// Request for a RoomComposite egress writing one file for recording `rec_id`.
fn start_request(rc: &RecordingConfig, room: &str, rec_id: &str, title: &str) -> Value {
    let file_type = if rc.video { "MP4" } else { "OGG" };
    let output = match &rc.output {
        Output::Local { egress_dir, .. } => json!({
            "file_type": file_type, "filepath": format!("{egress_dir}/{rec_id}.{}", rc.ext()), "disable_manifest": true,
        }),
        Output::S3 { endpoint, bucket, region, access_key, secret_key } => json!({
            "file_type": file_type,
            "filepath": format!("recordings/{rec_id}.{}", rc.ext()),
            "disable_manifest": true,
            "s3": { "access_key": access_key, "secret": secret_key, "region": region, "endpoint": endpoint,
                    "bucket": bucket, "force_path_style": true },
        }),
    };
    let mut req = json!({ "room_name": room, "audio_only": !rc.video, "file_outputs": [output] });
    if rc.video {
        req["layout"] = json!("grid");
        // film our huddle page (avatars for people without a camera) instead of
        // LiveKit's stock grid, which shows only cameras - black for audio calls
        // (title in the path: egress replaces the query with its own ?url=&token=)
        if let Some(base) = &rc.template_url {
            req["custom_base_url"] = json!(format!("{}/{}", base.trim_end_matches('/'), crate::files::pct(title)));
        }
    }
    req
}

// ---- RPC -------------------------------------------------------------------------------

/// "#general" or "Demo & Aysel" - the heading of a recorded huddle.
async fn recording_title(db: &sqlx::PgPool, channel: Option<&str>, conv: Option<&str>) -> String {
    if let Some(ch) = channel {
        let name: Option<String> = sqlx::query_scalar("SELECT name FROM channels WHERE id = $1").bind(ch).fetch_optional(db).await.ok().flatten();
        return name.map(|n| format!("#{n}")).unwrap_or_else(|| "Huddle".into());
    }
    if let Some(cv) = conv {
        let names: Vec<String> = sqlx::query_scalar(
            "SELECT coalesce(u.name, u.email) FROM conversations c JOIN members m ON m.id IN (c.member_one_id, c.member_two_id)
               JOIN users u ON u.id = m.user_id WHERE c.id = $1 ORDER BY m.id",
        )
        .bind(cv)
        .fetch_all(db)
        .await
        .unwrap_or_default();
        if !names.is_empty() {
            return names.join(" & ");
        }
    }
    "Huddle".into()
}

/// The caller's current huddle in `ws`: (huddle id, channel id, conversation id).
async fn my_huddle(db: &sqlx::PgPool, member_id: &str, ws: &str) -> ApiResult<Option<(String, Option<String>, Option<String>)>> {
    Ok(sqlx::query_as(
        "SELECT h.id, h.channel_id, h.conversation_id FROM huddle_participants hp JOIN huddles h ON h.id = hp.huddle_id
          WHERE hp.member_id = $1 AND h.workspace_id = $2",
    )
    .bind(member_id)
    .bind(ws)
    .fetch_optional(db)
    .await?)
}

async fn workspace_allows(db: &sqlx::PgPool, ws: &str) -> ApiResult<bool> {
    Ok(sqlx::query_scalar("SELECT huddle_recording FROM workspaces WHERE id = $1").bind(ws).fetch_optional(db).await?.unwrap_or(false))
}

/// `huddles.recording` (state for the caller's huddle), `huddles.record_start`,
/// `huddles.record_stop`. rpc.rs has checked that `member_id` belongs to the
/// caller and is a member of `ws`; participation is checked here.
pub async fn rpc(st: &AppState, member_id: &str, ws: &str, name: &str) -> ApiResult<Value> {
    match name {
        "huddles.recording" => {
            let allowed = workspace_allows(&st.db, ws).await?;
            let Some((hid, ..)) = my_huddle(&st.db, member_id, ws).await? else {
                return Ok(json!({ "available": config().is_some() && allowed, "allowed": allowed, "active": null }));
            };
            let active: Option<(String, String, i64, Option<String>, Option<i64>)> = sqlx::query_as(
                "SELECT r.id, r.status, r.started_at, u.name, r.live_at FROM huddle_recordings r
                   LEFT JOIN members m ON m.id = r.started_by LEFT JOIN users u ON u.id = m.user_id
                  WHERE r.huddle_id = $1 AND r.status IN ('recording', 'stopping')",
            )
            .bind(&hid)
            .fetch_optional(&st.db)
            .await?;
            Ok(json!({
                "available": config().is_some() && allowed,
                "allowed": allowed,
                // live: the file is being written (video takes a while to start)
                "active": active.map(|(id, status, at, by, live)| json!({
                    "id": id, "status": status, "startedAt": at, "startedByName": by,
                    "live": live.is_some(), "liveAt": live,
                })),
            }))
        }
        "huddles.record_start" => {
            let rc = config().ok_or_else(|| ApiError::BadRequest("Recording isn't set up on this server".into()))?;
            if !workspace_allows(&st.db, ws).await? {
                return Err(ApiError::Forbidden("Recording huddles is turned off in this workspace".into()));
            }
            let (hid, ch, cv) = my_huddle(&st.db, member_id, ws).await?.ok_or_else(|| ApiError::BadRequest("Join the huddle to record it".into()))?;
            let id = new_id();
            let inserted = sqlx::query(
                "INSERT INTO huddle_recordings (id, huddle_id, workspace_id, channel_id, conversation_id, started_by, started_at)
                 VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING",
            )
            .bind(&id)
            .bind(&hid)
            .bind(ws)
            .bind(&ch)
            .bind(&cv)
            .bind(member_id)
            .bind(now_ms())
            .execute(&st.db)
            .await?;
            if inserted.rows_affected() == 0 {
                return Err(ApiError::BadRequest("This huddle is already being recorded".into()));
            }
            let title = recording_title(&st.db, ch.as_deref(), cv.as_deref()).await;
            match twirp(st, rc, "StartRoomCompositeEgress", start_request(rc, &format!("huddle-{hid}"), &id, &title)).await {
                Ok(info) => {
                    let egress = field(&info, "egressId", "egress_id").as_str().unwrap_or("").to_string();
                    sqlx::query("UPDATE huddle_recordings SET egress_id = $2 WHERE id = $1").bind(&id).bind(&egress).execute(&st.db).await?;
                    Ok(json!({ "id": id, "huddleId": hid }))
                }
                Err(e) => {
                    tracing::error!("start recording: {e:#}");
                    let msg: String = format!("{e:#}").chars().take(300).collect();
                    sqlx::query("UPDATE huddle_recordings SET status = 'failed', error = $2, stopped_at = $3 WHERE id = $1")
                        .bind(&id)
                        .bind(&msg)
                        .bind(now_ms())
                        .execute(&st.db)
                        .await?;
                    Err(ApiError::BadRequest("Couldn't start recording - the recording service isn't reachable".into()))
                }
            }
        }
        "huddles.record_stop" => {
            let (hid, ..) = my_huddle(&st.db, member_id, ws).await?.ok_or_else(|| ApiError::BadRequest("Join the huddle to stop its recording".into()))?;
            let rec: Option<(String, Option<String>)> = sqlx::query_as(
                "UPDATE huddle_recordings SET status = 'stopping', stopped_by = $2, stopped_at = $3
                  WHERE huddle_id = $1 AND status = 'recording' RETURNING id, egress_id",
            )
            .bind(&hid)
            .bind(member_id)
            .bind(now_ms())
            .fetch_optional(&st.db)
            .await?;
            let Some((id, egress)) = rec else { return Err(ApiError::BadRequest("This huddle isn't being recorded".into())) };
            if let (Some(rc), Some(egress)) = (config(), egress.filter(|e| !e.is_empty())) {
                stop_egress(st, rc, &egress).await;
            }
            Ok(json!({ "id": id }))
        }
        _ => Err(ApiError::NotFound(format!("Unknown function {name}"))),
    }
}

/// Ask egress to stop; an egress that already ended is fine.
async fn stop_egress(st: &AppState, rc: &RecordingConfig, egress: &str) {
    if let Err(e) = twirp(st, rc, "StopEgress", json!({ "egress_id": egress })).await {
        tracing::warn!("stop egress {egress}: {e:#}");
    }
}

/// `admin.huddleRecording` / `admin.setHuddleRecording` (rpc.rs checked admin).
pub async fn admin_rpc(st: &AppState, ws: &str, name: &str, a: &Value) -> ApiResult<Value> {
    if name == "admin.setHuddleRecording" {
        let on = a["enabled"].as_bool().ok_or_else(|| ApiError::BadRequest("enabled required".into()))?;
        sqlx::query("UPDATE workspaces SET huddle_recording = $2 WHERE id = $1").bind(ws).bind(on).execute(&st.db).await?;
        if !on {
            // turning it off stops recordings in progress
            let open: Vec<(String, Option<String>)> = sqlx::query_as(
                "UPDATE huddle_recordings SET status = 'stopping', stopped_at = $2 WHERE workspace_id = $1 AND status = 'recording' RETURNING id, egress_id",
            )
            .bind(ws)
            .bind(now_ms())
            .fetch_all(&st.db)
            .await?;
            if let Some(rc) = config() {
                for (_, egress) in open {
                    if let Some(e) = egress.filter(|e| !e.is_empty()) {
                        stop_egress(st, rc, &e).await;
                    }
                }
            }
        }
    }
    Ok(json!({ "configured": config().is_some(), "enabled": workspace_allows(&st.db, ws).await? }))
}

// ---- finishing recordings ----------------------------------------------------------------

#[derive(sqlx::FromRow)]
struct OpenRec {
    id: String,
    huddle_id: String,
    workspace_id: String,
    channel_id: Option<String>,
    conversation_id: Option<String>,
    egress_id: Option<String>,
    started_by: String,
    started_at: i64,
    live_at: Option<i64>,
    stopped_at: Option<i64>,
    status: String,
}

/// Watches open recordings: stops them when the huddle ended or they ran too
/// long, and posts the file when egress has finished.
pub fn spawn(st: AppState) {
    let Some(rc) = config() else { return };
    tracing::info!(
        "huddle recording on ({}, {}) via {}",
        if rc.video { "video MP4" } else { "audio OGG" },
        match &rc.output { Output::Local { local_dir, .. } => format!("folder {}", local_dir.display()), Output::S3 { bucket, .. } => format!("S3 bucket {bucket}") },
        rc.api_url
    );
    tokio::spawn(async move {
        loop {
            // one node drives the egress watcher in a cluster
            if !crate::cluster::is_leader("recording").await {
                tokio::time::sleep(std::time::Duration::from_secs(5)).await;
                continue;
            }
            if let Err(e) = tick(&st, rc).await {
                tracing::error!("recording watcher: {e:#}");
            }
            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
        }
    });
}

async fn tick(st: &AppState, rc: &RecordingConfig) -> anyhow::Result<()> {
    let open: Vec<OpenRec> = sqlx::query_as(
        "SELECT r.id, r.huddle_id, r.workspace_id, r.channel_id, r.conversation_id, r.egress_id, r.started_by, r.started_at, r.stopped_at, r.status, r.live_at
           FROM huddle_recordings r WHERE r.status IN ('recording', 'stopping')",
    )
    .fetch_all(&st.db)
    .await?;
    for r in open {
        let Some(egress) = r.egress_id.clone().filter(|e| !e.is_empty()) else {
            // start is still in flight (or the server died mid-start)
            if now_ms() - r.started_at > 60_000 {
                fail(st, &r, "recording never started").await;
            }
            continue;
        };
        if r.status == "recording" {
            let huddle_alive: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM huddles WHERE id = $1)")
                .bind(&r.huddle_id)
                .fetch_one(&st.db)
                .await?;
            if !huddle_alive || now_ms() - r.started_at > rc.max_ms {
                let n = sqlx::query("UPDATE huddle_recordings SET status = 'stopping', stopped_at = $2 WHERE id = $1 AND status = 'recording'")
                    .bind(&r.id)
                    .bind(now_ms())
                    .execute(&st.db)
                    .await?;
                if n.rows_affected() == 1 {
                    stop_egress(st, rc, &egress).await;
                    st.hub.publish_change(&st.db, &Change::for_workspace(&r.workspace_id, HUDDLE_QUERIES)).await;
                }
            }
        }
        let list = match twirp(st, rc, "ListEgress", json!({ "egress_id": egress })).await {
            Ok(l) => l,
            Err(e) => {
                tracing::warn!("recording {}: {e:#}", r.id);
                continue;
            }
        };
        let Some(info) = list["items"].as_array().and_then(|i| i.first()).cloned() else {
            // egress forgot it (restarted): give it a minute, then give up
            if now_ms() - r.stopped_at.unwrap_or(r.started_at) > 120_000 {
                fail(st, &r, "the recording service lost this recording").await;
            }
            continue;
        };
        match egress_status(&info) {
            "EGRESS_COMPLETE" | "EGRESS_LIMIT_REACHED" => {
                // claim it (several server instances may be watching)
                let claimed = sqlx::query("UPDATE huddle_recordings SET status = 'done' WHERE id = $1 AND status IN ('recording', 'stopping')")
                    .bind(&r.id)
                    .execute(&st.db)
                    .await?;
                if claimed.rows_affected() == 1 {
                    if let Err(e) = finish(st, rc, &r, &info).await {
                        tracing::error!("recording {}: {e:#}", r.id);
                        fail(st, &r, &format!("{e:#}")).await;
                    }
                }
            }
            "EGRESS_FAILED" | "EGRESS_ABORTED" => {
                let err = field(&info, "error", "error").as_str().unwrap_or("recording failed").to_string();
                fail(st, &r, &err).await;
            }
            "EGRESS_ACTIVE" => {
                // first time we see it writing: tell the huddle it's really recording now
                let n = sqlx::query("UPDATE huddle_recordings SET live_at = $2 WHERE id = $1 AND live_at IS NULL")
                    .bind(&r.id)
                    .bind(now_ms())
                    .execute(&st.db)
                    .await?;
                if n.rows_affected() == 1 {
                    st.hub.publish_change(&st.db, &Change::for_workspace(&r.workspace_id, HUDDLE_QUERIES)).await;
                }
            }
            _ => {}
        }
    }
    Ok(())
}

async fn fail(st: &AppState, r: &OpenRec, error: &str) {
    let error: String = error.chars().take(300).collect();
    let _ = sqlx::query("UPDATE huddle_recordings SET status = 'failed', error = $2, stopped_at = coalesce(stopped_at, $3) WHERE id = $1")
        .bind(&r.id)
        .bind(&error)
        .bind(now_ms())
        .execute(&st.db)
        .await;
    audit_at(&st.db, None, "huddles.recording_failed", json!({ "recordingId": r.id, "error": error }), Some(&r.workspace_id), None).await;
    st.hub.publish_change(&st.db, &Change::for_workspace(&r.workspace_id, HUDDLE_QUERIES)).await;
}

/// Is this a whole recording file? MP4: the top-level boxes start with
/// `ftyp`, include the `moov` index and add up to exactly the file length.
/// OGG: starts with a page and its last page carries the end-of-stream flag.
/// Reads only box headers / the file's tail, never the whole file.
fn media_complete_in<R: Read + Seek>(r: &mut R, len: u64, video: bool) -> std::io::Result<bool> {
    let read_at = |r: &mut R, at: u64, buf: &mut [u8]| -> std::io::Result<()> {
        r.seek(SeekFrom::Start(at))?;
        r.read_exact(buf)
    };
    if video {
        let mut h = [0u8; 16];
        if len < 8 {
            return Ok(false);
        }
        read_at(r, 0, &mut h[..8])?;
        if &h[4..8] != b"ftyp" {
            return Ok(false);
        }
        let (mut at, mut moov) = (0u64, false);
        while at + 8 <= len {
            read_at(r, at, &mut h[..8])?;
            let size32 = u32::from_be_bytes([h[0], h[1], h[2], h[3]]) as u64;
            let is_moov = &h[4..8] == b"moov";
            let size = match size32 {
                0 => len - at, // box runs to the end of the file
                1 if at + 16 <= len => {
                    read_at(r, at + 8, &mut h[8..16])?;
                    u64::from_be_bytes(h[8..16].try_into().unwrap())
                }
                1 => return Ok(false),
                n => n,
            };
            if size < 8 {
                return Ok(false);
            }
            moov |= is_moov;
            at = match at.checked_add(size) {
                Some(n) => n,
                None => return Ok(false),
            };
        }
        Ok(moov && at == len)
    } else {
        let mut magic = [0u8; 4];
        if len < 4 {
            return Ok(false);
        }
        read_at(r, 0, &mut magic)?;
        if &magic != b"OggS" {
            return Ok(false);
        }
        // the last page starts within the last 65 307 bytes (max Ogg page size)
        let tail_len = len.min(70_000);
        let mut tail = vec![0u8; tail_len as usize];
        read_at(r, len - tail_len, &mut tail)?;
        // last page header: "OggS", version, header_type (bit 2 = end of stream)
        Ok(tail.windows(4).rposition(|w| w == b"OggS").is_some_and(|i| tail.get(i + 5).is_some_and(|t| t & 0x04 != 0)))
    }
}

/// `media_complete_in` for a file on disk (false while it's missing).
async fn media_complete_file(path: &std::path::Path, video: bool) -> bool {
    let path = path.to_path_buf();
    tokio::task::spawn_blocking(move || {
        let mut f = std::fs::File::open(&path)?;
        let len = f.metadata()?.len();
        media_complete_in(&mut f, len, video)
    })
    .await
    .ok()
    .and_then(|r| r.ok())
    .unwrap_or(false)
}

#[cfg(test)]
fn media_complete(b: &[u8], video: bool) -> bool {
    media_complete_in(&mut std::io::Cursor::new(b), b.len() as u64, video).unwrap()
}

/// "1:02:03" / "3:07"
fn duration_label(ms: i64) -> String {
    let s = (ms / 1000).max(0);
    let (h, m, s) = (s / 3600, (s % 3600) / 60, s % 60);
    if h > 0 { format!("{h}:{m:02}:{s:02}") } else { format!("{m}:{s:02}") }
}

/// Move the finished file into storage and post it in the huddle's conversation.
/// The recording is streamed (moved, on one disk) into storage, never read
/// into memory: a two-hour video can be gigabytes.
async fn finish(st: &AppState, rc: &RecordingConfig, r: &OpenRec, info: &Value) -> anyhow::Result<()> {
    let result = field(info, "fileResults", "file_results").as_array().and_then(|f| f.first()).cloned().unwrap_or(Value::Null);
    let expected = format!("{}.{}", r.id, rc.ext());
    // only ever read the file we asked egress to write (never a path it reports)
    // Egress reports "complete" once it closed the file, but a bind-mounted
    // folder (Docker Desktop on Windows/macOS) or S3 can still show a partial
    // copy for a moment - an MP4 without its index (moov) doesn't play. Check
    // until the file is whole, for up to 30 s.
    // S3 output: copied to a temporary file here first (removed on drop).
    let s3_copy = match &rc.output {
        Output::S3 { .. } => Some(crate::files::TempUpload(st.cfg.storage.incoming_dir().join(format!("rec-{}", new_id())))),
        Output::Local { .. } => None,
    };
    let path = match (&rc.output, &s3_copy) {
        (_, Some(tmp)) => tmp.0.clone(),
        (Output::Local { local_dir, .. }, None) => local_dir.join(&expected),
        (Output::S3 { .. }, None) => unreachable!(),
    };
    let mut complete = false;
    for attempt in 0..30 {
        if attempt > 0 {
            tokio::time::sleep(std::time::Duration::from_secs(1)).await;
        }
        if s3_copy.is_some() {
            match st.cfg.storage.download_to(&format!("recordings/{expected}"), &path).await {
                Ok(true) => {}
                Ok(false) => continue,
                Err(e) if attempt < 29 => {
                    tracing::debug!("recording {}: {e:#}", r.id);
                    continue;
                }
                Err(e) => return Err(e),
            }
        } else if let Err(e) = tokio::fs::metadata(&path).await {
            if attempt == 29 {
                anyhow::bail!("read {}: {e}", path.display());
            }
            tracing::debug!("recording {}: {e}", r.id);
            continue;
        }
        if media_complete_file(&path, rc.video).await {
            complete = true;
            break;
        }
    }
    let size = tokio::fs::metadata(&path).await.map(|m| m.len()).unwrap_or(0);
    anyhow::ensure!(size > 0, "the recording is empty");
    anyhow::ensure!(complete, "the recording file is incomplete (not a whole {} file)", rc.ext());

    let user_id: String = sqlx::query_scalar("SELECT user_id FROM members WHERE id = $1").bind(&r.started_by).fetch_one(&st.db).await?;
    let duration_ns = int(&result["duration"]);
    let duration_ms = if duration_ns > 0 {
        duration_ns / 1_000_000
    } else {
        (r.stopped_at.unwrap_or_else(now_ms) - r.live_at.unwrap_or(r.started_at)).max(0)
    };
    let started = crate::compliance_fmt::iso(r.started_at);
    let name = format!("Huddle recording {}.{}", started.get(..16).unwrap_or(&started).replace('T', " ").replace(':', "-"), rc.ext());
    let file_id = new_id();
    // moves the egress file (local) / uploads and deletes the copy (S3)
    st.cfg.storage.put_file(&file_id, &path, None, true).await?;
    drop(s3_copy);

    let label = format!("Huddle recording ({})", duration_label(duration_ms));
    let body = json!({ "ops": [{ "insert": format!("{label}\n") }] }).to_string();
    let message_id = new_id();
    let mut tx = st.db.begin().await?;
    sqlx::query("INSERT INTO files (id, created_at, user_id, content_type, size_bytes, name) VALUES ($1,$2,$3,$4,$5,$6)")
        .bind(&file_id)
        .bind(now_ms())
        .bind(&user_id)
        .bind(rc.content_type())
        .bind(size as i64)
        .bind(&name)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "INSERT INTO messages (id, created_at, body, image, member_id, workspace_id, channel_id, conversation_id, text) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
    )
    .bind(&message_id)
    .bind(now_ms())
    .bind(&body)
    .bind(&file_id)
    .bind(&r.started_by)
    .bind(&r.workspace_id)
    .bind(&r.channel_id)
    .bind(&r.conversation_id)
    .bind(&label)
    .execute(&mut *tx)
    .await?;
    sqlx::query("UPDATE huddle_recordings SET file_id = $2, message_id = $3, stopped_at = coalesce(stopped_at, $4) WHERE id = $1")
        .bind(&r.id)
        .bind(&file_id)
        .bind(&message_id)
        .bind(now_ms())
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    audit_at(
        &st.db,
        Some(&user_id),
        "huddles.recording_saved",
        json!({ "recordingId": r.id, "fileId": file_id, "messageId": message_id, "bytes": size, "durationMs": duration_ms }),
        Some(&r.workspace_id),
        None,
    )
    .await;
    st.hub.publish(&st.db, &r.workspace_id, &[], None).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rc(video: bool, output: Output) -> RecordingConfig {
        RecordingConfig { output, video, max_ms: 1, api_url: "http://lk:7880".into(), template_url: None }
    }

    #[test]
    fn whole_files() {
        let mut mp4 = Vec::new();
        mp4.extend_from_slice(&[0, 0, 0, 16]);
        mp4.extend_from_slice(b"ftypisom\x00\x00\x00\x00");
        mp4.extend_from_slice(&[0, 0, 0, 12]);
        mp4.extend_from_slice(b"mdat\x01\x02\x03\x04");
        assert!(!media_complete(&mp4, true), "no moov yet");
        mp4.extend_from_slice(&[0, 0, 0, 8]);
        mp4.extend_from_slice(b"moov");
        assert!(media_complete(&mp4, true));
        assert!(!media_complete(&mp4[..mp4.len() - 3], true), "cut short");
        let mut ogg = b"OggS\x00\x02rest".to_vec();
        assert!(!media_complete(&ogg, false), "no end-of-stream page");
        ogg.extend_from_slice(b"OggS\x00\x04end");
        assert!(media_complete(&ogg, false));
    }

    #[test]
    fn start_requests() {
        let local = Output::Local { egress_dir: "/out".into(), local_dir: "./rec".into() };
        let r = start_request(&rc(false, local), "huddle-h1", "r1", "#general");
        assert_eq!(r["room_name"], "huddle-h1");
        assert_eq!(r["audio_only"], true);
        assert_eq!(r["file_outputs"][0]["file_type"], "OGG");
        assert_eq!(r["file_outputs"][0]["filepath"], "/out/r1.ogg");
        assert!(r.get("layout").is_none());
        let s3 = Output::S3 { endpoint: "http://s3:9000".into(), bucket: "b".into(), region: "us-east-1".into(), access_key: "a".into(), secret_key: "s".into() };
        let r = start_request(&rc(true, s3.clone()), "huddle-h1", "r1", "#general");
        assert_eq!(r["layout"], "grid");
        assert!(r.get("custom_base_url").is_none());
        let mut with_page = rc(true, s3);
        with_page.template_url = Some("http://host.docker.internal:4100/recording-template".into());
        let p = start_request(&with_page, "huddle-h1", "r1", "#kredit şöbəsi");
        assert_eq!(p["custom_base_url"], "http://host.docker.internal:4100/recording-template/%23kredit%20%C5%9F%C3%B6b%C9%99si");
        assert_eq!(r["file_outputs"][0]["file_type"], "MP4");
        assert_eq!(r["file_outputs"][0]["filepath"], "recordings/r1.mp4");
        assert_eq!(r["file_outputs"][0]["s3"]["force_path_style"], true);
    }

    #[test]
    fn egress_responses() {
        assert_eq!(egress_status(&json!({ "status": "EGRESS_COMPLETE" })), "EGRESS_COMPLETE");
        assert_eq!(egress_status(&json!({ "status": 4 })), "EGRESS_FAILED");
        assert_eq!(egress_status(&json!({})), "EGRESS_STARTING");
        assert_eq!(int(&json!("12000000000")), 12_000_000_000);
        assert_eq!(field(&json!({ "egress_id": "EG_1" }), "egressId", "egress_id"), "EG_1");
        assert_eq!(duration_label(3_725_000), "1:02:05");
        assert_eq!(duration_label(65_000), "1:05");
    }

    #[test]
    fn token_has_only_record_grant() {
        let t = egress_token("devkey", "secret-secret-secret-secret-secret").unwrap();
        let payload = t.split('.').nth(1).unwrap();
        let claims: Value = serde_json::from_slice(&data_encoding::BASE64URL_NOPAD.decode(payload.as_bytes()).unwrap()).unwrap();
        assert_eq!(claims["iss"], "devkey");
        assert_eq!(claims["video"], json!({ "roomRecord": true }));
    }
}
