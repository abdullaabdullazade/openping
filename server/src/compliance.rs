//! Compliance export jobs (like Mattermost's compliance export): a ZIP per
//! run in Actiance XML, Global Relay EML or CSV, with edit/deletion history
//! and the attachments. Runs daily for the previous UTC day (one instance at
//! a time, via a Postgres advisory lock on a dedicated connection) and on
//! demand from the admin console. Every run and download is audited.
//!
//! Env:
//!   COMPLIANCE_EXPORT_FORMAT  actiance | globalrelay | csv — turns the daily job on
//!   COMPLIANCE_EXPORT_TIME    HH:MM (UTC) the daily job runs, default 01:00
//!   COMPLIANCE_EXPORT_DIR     write archives to this folder; unset = file storage (local/S3)

use std::{
    collections::HashMap,
    io::Write,
    path::PathBuf,
    sync::OnceLock,
};

use axum::{
    body::{Body, Bytes},
    extract::{Path, State},
    http::header,
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::{Connection, FromRow};

use crate::{
    auth::{audit_at, AuthUser, ClientIp},
    compliance_fmt::{self as fmt, Channel, ChannelKind, Export, FileRef, Format, Post, PostKind, User},
    error::{ApiError, ApiResult},
    util::{delta_text, new_id, now_ms},
    AppState,
};

const DAY_MS: i64 = 86_400_000;
/// Advisory lock id for the daily job ("OSCE" in ASCII).
const LOCK_KEY: i64 = 0x4F53_4345;
/// On-demand ranges are capped so one click can't export years at once.
const MAX_RANGE_DAYS: i64 = 366;

pub struct ComplianceConfig {
    /// format of the daily export; None = no daily job
    pub scheduled: Option<Format>,
    /// minutes after 00:00 UTC
    pub at_minute: i64,
    pub dir: Option<PathBuf>,
}

/// "HH:MM" -> minutes after midnight.
fn parse_hhmm(s: &str) -> Option<i64> {
    let (h, m) = s.trim().split_once(':')?;
    let (h, m): (i64, i64) = (h.parse().ok()?, m.parse().ok()?);
    ((0..24).contains(&h) && (0..60).contains(&m)).then_some(h * 60 + m)
}

pub fn config() -> &'static ComplianceConfig {
    static C: OnceLock<ComplianceConfig> = OnceLock::new();
    C.get_or_init(|| {
        let get = |k: &str| std::env::var(k).ok().filter(|v| !v.trim().is_empty());
        let scheduled = get("COMPLIANCE_EXPORT_FORMAT").and_then(|f| {
            let p = Format::parse(&f);
            if p.is_none() {
                tracing::error!("COMPLIANCE_EXPORT_FORMAT={f} is not actiance, globalrelay or csv - daily export off");
            }
            p
        });
        let at_minute = get("COMPLIANCE_EXPORT_TIME")
            .map(|t| parse_hhmm(&t).unwrap_or_else(|| {
                tracing::error!("COMPLIANCE_EXPORT_TIME={t} is not HH:MM - using 01:00");
                60
            }))
            .unwrap_or(60);
        ComplianceConfig { scheduled, at_minute, dir: get("COMPLIANCE_EXPORT_DIR").map(PathBuf::from) }
    })
}

// ---- dataset --------------------------------------------------------------------------

#[derive(FromRow)]
struct MsgRow {
    id: String,
    created_at: i64,
    updated_at: Option<i64>,
    channel_id: Option<String>,
    conversation_id: Option<String>,
    parent_message_id: Option<String>,
    member_id: String,
    app_name: Option<String>,
    body: String,
    file_id: Option<String>,
    file_name: Option<String>,
    content_type: Option<String>,
    size_bytes: Option<i64>,
}

#[derive(FromRow)]
struct EditRow {
    message_id: String,
    old_body: String,
    edited_at: i64,
    edited_by: String,
    channel_id: Option<String>,
    conversation_id: Option<String>,
    parent_message_id: Option<String>,
    author_member_id: Option<String>,
    created_at: Option<i64>,
    deleted: bool,
}

/// Where history rows go when the message was deleted before its location
/// was recorded (rows older than migration 0035).
const UNKNOWN_CHANNEL: &str = "unknown";

/// Everything in `[from, to)` for one workspace.
pub async fn load(db: &sqlx::PgPool, export_id: &str, ws: &str, from: i64, to: i64) -> anyhow::Result<Export> {
    let ws_name: String = sqlx::query_scalar("SELECT name FROM workspaces WHERE id = $1").bind(ws).fetch_one(db).await?;

    // people, by member id and by user id (edits record the user)
    let people: Vec<(String, String, String, Option<String>)> = sqlx::query_as(
        "SELECT m.id, u.id, u.email, u.name FROM members m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = $1",
    )
    .bind(ws)
    .fetch_all(db)
    .await?;
    let mut by_member: HashMap<String, User> = HashMap::new();
    let mut by_user: HashMap<String, User> = HashMap::new();
    for (mid, uid, email, name) in people {
        let u = User { id: uid.clone(), email, name: name.unwrap_or_default() };
        by_user.insert(uid, u.clone());
        by_member.insert(mid, u);
    }
    let member = |id: &str| by_member.get(id).cloned().unwrap_or_else(|| User { id: id.into(), email: format!("{id}@unknown"), name: String::new() });

    // channels and DMs, with who is in them
    let mut channels: Vec<Channel> = Vec::new();
    let mut members: HashMap<String, Vec<(User, i64)>> = HashMap::new();
    let chans: Vec<(String, String, bool)> = sqlx::query_as("SELECT id, name, is_private FROM channels WHERE workspace_id = $1")
        .bind(ws)
        .fetch_all(db)
        .await?;
    for (id, name, private) in chans {
        channels.push(Channel { id, name, kind: if private { ChannelKind::Private } else { ChannelKind::Public } });
    }
    let cm: Vec<(String, String, i64)> = sqlx::query_as(
        "SELECT cm.channel_id, cm.member_id, cm.joined_at FROM channel_members cm JOIN channels c ON c.id = cm.channel_id WHERE c.workspace_id = $1",
    )
    .bind(ws)
    .fetch_all(db)
    .await?;
    for (ch, mid, at) in cm {
        members.entry(ch).or_default().push((member(&mid), at));
    }
    let convs: Vec<(String, String, String, i64)> =
        sqlx::query_as("SELECT id, member_one_id, member_two_id, created_at FROM conversations WHERE workspace_id = $1")
            .bind(ws)
            .fetch_all(db)
            .await?;
    for (id, a, b, at) in convs {
        let (ua, ub) = (member(&a), member(&b));
        let label = |u: &User| if u.name.is_empty() { u.email.clone() } else { u.name.clone() };
        channels.push(Channel { id: id.clone(), name: format!("{}, {}", label(&ua), label(&ub)), kind: ChannelKind::Direct });
        members.insert(id, vec![(ua, at), (ub, at)]);
    }

    let msgs: Vec<MsgRow> = sqlx::query_as(
        r#"SELECT m.id, m.created_at, m.updated_at,
                  coalesce(m.channel_id, p.channel_id) AS channel_id,
                  coalesce(m.conversation_id, p.conversation_id) AS conversation_id,
                  m.parent_message_id, m.member_id, m.app_name, m.body,
                  f.id AS file_id, f.name AS file_name, f.content_type, f.size_bytes
             FROM messages m
             LEFT JOIN messages p ON p.id = m.parent_message_id
             LEFT JOIN files f ON f.id = m.image
            WHERE m.workspace_id = $1 AND m.created_at >= $2 AND m.created_at < $3
            ORDER BY m.created_at, m.id"#,
    )
    .bind(ws)
    .bind(from)
    .bind(to)
    .fetch_all(db)
    .await?;

    // message_edits keeps the text before every change; a deleted message's
    // last history row is its final text
    let edits: Vec<EditRow> = sqlx::query_as(
        r#"SELECT e.message_id, e.old_body, e.edited_at, e.edited_by, e.channel_id, e.conversation_id,
                  e.parent_message_id, e.author_member_id, x.created_at,
                  (x.id IS NULL AND e.id = (SELECT max(z.id) FROM message_edits z WHERE z.message_id = e.message_id)) AS deleted
             FROM message_edits e LEFT JOIN messages x ON x.id = e.message_id
            WHERE e.workspace_id = $1 AND e.edited_at >= $2 AND e.edited_at < $3
            ORDER BY e.edited_at, e.id"#,
    )
    .bind(ws)
    .bind(from)
    .bind(to)
    .fetch_all(db)
    .await?;

    let mut posts: Vec<Post> = Vec::with_capacity(msgs.len() + edits.len());
    for m in msgs {
        let Some(channel_id) = m.channel_id.or(m.conversation_id) else { continue };
        posts.push(Post {
            id: m.id,
            at: m.created_at,
            created_at: m.created_at,
            updated_at: m.updated_at,
            channel_id,
            thread_root: m.parent_message_id,
            author: member(&m.member_id),
            by: None,
            app_name: m.app_name,
            text: delta_text(&m.body),
            file: m.file_id.map(|id| FileRef {
                id,
                name: m.file_name.unwrap_or_default(),
                content_type: m.content_type.unwrap_or_default(),
                size: m.size_bytes.unwrap_or(0),
            }),
            kind: PostKind::Message { edited: m.updated_at.is_some() },
        });
    }
    let mut unknown = false;
    for e in edits {
        let editor = by_user.get(&e.edited_by).cloned().unwrap_or_else(|| User { id: e.edited_by.clone(), ..Default::default() });
        let channel_id = e.channel_id.or(e.conversation_id).unwrap_or_else(|| {
            unknown = true;
            UNKNOWN_CHANNEL.to_string()
        });
        posts.push(Post {
            id: e.message_id,
            at: e.edited_at,
            created_at: e.created_at.unwrap_or(e.edited_at),
            updated_at: None,
            channel_id,
            thread_root: e.parent_message_id,
            author: e.author_member_id.as_deref().map(member).unwrap_or_else(|| editor.clone()),
            by: Some(editor),
            app_name: None,
            text: delta_text(&e.old_body),
            file: None,
            kind: if e.deleted { PostKind::Deleted } else { PostKind::PreviousVersion },
        });
    }
    if unknown {
        channels.push(Channel { id: UNKNOWN_CHANNEL.into(), name: "location not recorded".into(), kind: ChannelKind::Private });
    }
    posts.sort_by(|a, b| (a.at, &a.id).cmp(&(b.at, &b.id)));
    Ok(Export {
        id: export_id.into(),
        workspace_id: ws.into(),
        workspace_name: ws_name,
        from,
        to,
        generated_at: now_ms(),
        channels,
        posts,
        members,
    })
}

// ---- archive ---------------------------------------------------------------------------

struct Built {
    path: PathBuf,
    size: u64,
    sha256: String,
    stats: fmt::Stats,
}

/// Write the ZIP to `path` (a file, never memory) on a blocking thread.
/// Actiance / CSV attachments are streamed from file storage straight into
/// their entries; Global Relay embeds them in an EML, so one is read at a time.
async fn build_zip(st: &AppState, x: Export, format: Format, path: PathBuf) -> anyhow::Result<Built> {
    let storage = st.cfg.storage.clone();
    let rt = tokio::runtime::Handle::current();
    tokio::task::spawn_blocking(move || -> anyhow::Result<Built> {
        let file = std::fs::File::create(&path)?;
        let zw = std::cell::RefCell::new(zip::ZipWriter::new(std::io::BufWriter::new(file)));
        let mut attach = |f: &FileRef, entry: &str| -> anyhow::Result<bool> {
            let obj = match rt.block_on(storage.open(&f.id, None)) {
                Ok(Some(o)) => o,
                Ok(None) => return Ok(false),
                Err(e) => {
                    tracing::error!("compliance export: attachment {} unreadable: {e:#}", f.id);
                    return Ok(false);
                }
            };
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated)
                .large_file(obj.total >= u32::MAX as u64);
            let mut zw = zw.borrow_mut();
            zw.start_file(entry, opts)?;
            let mut body = obj.body;
            // a read error half way fails the export (no silently cut entry)
            while let Some(chunk) = rt.block_on(futures::StreamExt::next(&mut body)) {
                zw.write_all(&chunk?)?;
            }
            Ok(true)
        };
        let mut fetch = |f: &FileRef| -> Option<Vec<u8>> {
            match rt.block_on(storage.get(&f.id)) {
                Ok(b) => b,
                Err(e) => {
                    tracing::error!("compliance export: attachment {} unreadable: {e:#}", f.id);
                    None
                }
            }
        };
        let mut sink = |name: &str, data: &[u8]| -> anyhow::Result<()> {
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated)
                .large_file(data.len() as u64 >= u32::MAX as u64);
            let mut zw = zw.borrow_mut();
            zw.start_file(name, opts)?;
            zw.write_all(data)?;
            Ok(())
        };
        let stats = fmt::write_all(&x, format, &mut fetch, &mut attach, &mut sink)?;
        let mut w = zw.into_inner().finish()?;
        w.flush()?;
        drop(w);
        // checksum for chain of custody (stored and audited)
        let mut h = Sha256::new();
        let mut f = std::fs::File::open(&path)?;
        let size = std::io::copy(&mut f, &mut h)?;
        let sha256 = h.finalize().iter().map(|b| format!("{b:02x}")).collect();
        Ok(Built { path, size, sha256, stats })
    })
    .await?
}

fn archive_name(ws: &str, format: Format, from: i64, to: i64, id: &str) -> String {
    format!("openping-{ws}-{}-{}_{}-{id}.zip", format.as_str(), fmt::day_of(from), fmt::day_of(to - 1))
}

/// Run one export row to completion: build, store, record, audit, notify.
pub async fn run(st: AppState, id: String, ws: String, format: Format, from: i64, to: i64, by: Option<String>) {
    let result = run_inner(&st, &id, &ws, format, from, to).await;
    let (status, details) = match &result {
        Ok((key, b)) => {
            let _ = sqlx::query(
                "UPDATE compliance_exports SET status = 'done', finished_at = $2, file_key = $3, size_bytes = $4,
                        message_count = $5, file_count = $6, sha256 = $7 WHERE id = $1",
            )
            .bind(&id)
            .bind(now_ms())
            .bind(key)
            .bind(b.size as i64)
            .bind(b.stats.messages as i32)
            .bind(b.stats.files as i32)
            .bind(&b.sha256)
            .execute(&st.db)
            .await;
            (
                "done",
                json!({ "exportId": id, "format": format.as_str(), "from": fmt::iso(from), "to": fmt::iso(to),
                        "messages": b.stats.messages, "attachments": b.stats.files, "missingAttachments": b.stats.missing_files,
                        "bytes": b.size, "sha256": b.sha256, "scheduled": by.is_none() }),
            )
        }
        Err(e) => {
            tracing::error!("compliance export {id} failed: {e:#}");
            let msg: String = format!("{e:#}").chars().take(500).collect();
            let _ = sqlx::query("UPDATE compliance_exports SET status = 'failed', finished_at = $2, error = $3 WHERE id = $1")
                .bind(&id)
                .bind(now_ms())
                .bind(&msg)
                .execute(&st.db)
                .await;
            ("failed", json!({ "exportId": id, "format": format.as_str(), "error": msg, "scheduled": by.is_none() }))
        }
    };
    audit_at(&st.db, by.as_deref(), &format!("compliance.export_{status}"), details, Some(&ws), None).await;
    st.hub.publish(&st.db, &ws, &[], None).await;
}

async fn run_inner(st: &AppState, id: &str, ws: &str, format: Format, from: i64, to: i64) -> anyhow::Result<(String, Built)> {
    let x = load(&st.db, id, ws, from, to).await?;
    let cfg = config();
    let tmp_dir = cfg.dir.clone().unwrap_or_else(std::env::temp_dir);
    tokio::fs::create_dir_all(&tmp_dir).await?;
    let tmp = tmp_dir.join(format!(".{id}.zip.part"));
    let built = match build_zip(st, x, format, tmp.clone()).await {
        Ok(b) => b,
        Err(e) => {
            let _ = tokio::fs::remove_file(&tmp).await;
            return Err(e);
        }
    };
    match &cfg.dir {
        Some(dir) => {
            let name = archive_name(ws, format, from, to, id);
            tokio::fs::rename(&built.path, dir.join(&name)).await?;
            Ok((name, built))
        }
        None => {
            // object keys are [A-Za-z0-9_] like upload ids
            let key = format!("compliance_{id}");
            // streamed from the temporary file (the archive can be gigabytes)
            let stored = st.cfg.storage.put_file(&key, &built.path, Some(&built.sha256), true).await;
            let _ = tokio::fs::remove_file(&built.path).await;
            stored?;
            Ok((key, built))
        }
    }
}

/// Insert a running export row; None when the daily export already exists.
async fn create_row(db: &sqlx::PgPool, ws: &str, format: Format, trigger: &str, from: i64, to: i64, by: Option<&str>) -> anyhow::Result<Option<String>> {
    let id = new_id();
    let r = sqlx::query(
        "INSERT INTO compliance_exports (id, workspace_id, format, trigger, range_from, range_to, created_by, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING",
    )
    .bind(&id)
    .bind(ws)
    .bind(format.as_str())
    .bind(trigger)
    .bind(from)
    .bind(to)
    .bind(by)
    .bind(now_ms())
    .execute(db)
    .await?;
    Ok((r.rows_affected() == 1).then_some(id))
}

// ---- daily job ------------------------------------------------------------------------

/// Starts the daily job (when COMPLIANCE_EXPORT_FORMAT is set) and cleans up
/// runs a crash left behind.
pub fn spawn(st: AppState) {
    let cfg = config();
    match (cfg.scheduled, &cfg.dir) {
        (Some(f), dir) => tracing::info!(
            "daily compliance export ({}) at {:02}:{:02} UTC to {}",
            f.as_str(),
            cfg.at_minute / 60,
            cfg.at_minute % 60,
            dir.as_ref().map(|d| d.display().to_string()).unwrap_or_else(|| st.cfg.storage.describe())
        ),
        (None, _) => tracing::info!("COMPLIANCE_EXPORT_FORMAT not set - no daily compliance export (admins can still run one)"),
    }
    tokio::spawn(async move {
        // a run can't take 6 hours; older "running" rows died with their server
        let _ = sqlx::query("UPDATE compliance_exports SET status = 'failed', error = 'interrupted', finished_at = $1 WHERE status = 'running' AND created_at < $2")
            .bind(now_ms())
            .bind(now_ms() - 6 * 3600 * 1000)
            .execute(&st.db)
            .await;
        loop {
            if let Err(e) = daily_tick(&st).await {
                tracing::error!("compliance export job: {e:#}");
            }
            tokio::time::sleep(std::time::Duration::from_secs(60)).await;
        }
    });
}

/// The day the daily job should have exported by `now`, if it's past the run time.
fn due_day(now: i64, at_minute: i64) -> Option<(i64, i64)> {
    let today = now - now.rem_euclid(DAY_MS);
    (now - today >= at_minute * 60_000).then_some((today - DAY_MS, today))
}

async fn daily_tick(st: &AppState) -> anyhow::Result<()> {
    let cfg = config();
    let Some(format) = cfg.scheduled else { return Ok(()) };
    let Some((from, to)) = due_day(now_ms(), cfg.at_minute) else { return Ok(()) };
    // workspaces without that day's export (a failed one is retried after an hour)
    let pending: Vec<String> = sqlx::query_scalar(
        "SELECT w.id FROM workspaces w WHERE NOT EXISTS (
            SELECT 1 FROM compliance_exports e WHERE e.workspace_id = w.id AND e.trigger = 'scheduled'
               AND e.format = $1 AND e.range_from = $2 AND (e.status <> 'failed' OR e.created_at > $3))",
    )
    .bind(format.as_str())
    .bind(from)
    .bind(now_ms() - 3600 * 1000)
    .fetch_all(&st.db)
    .await?;
    if pending.is_empty() {
        return Ok(());
    }
    // one instance at a time: a session lock on our own connection (not a pooled
    // one, so the lock can never outlive this run on a reused connection)
    // (DATABASE_DIRECT_URL: a pooler in transaction mode can't hold a session lock)
    let mut conn = sqlx::PgConnection::connect_with(&crate::db::direct_options(&st.db)).await?;
    let locked: bool = sqlx::query_scalar("SELECT pg_try_advisory_lock($1)").bind(LOCK_KEY).fetch_one(&mut conn).await?;
    if !locked {
        return Ok(());
    }
    for ws in pending {
        if let Some(id) = create_row(&st.db, &ws, format, "scheduled", from, to, None).await? {
            run(st.clone(), id, ws, format, from, to, None).await;
        }
    }
    let _ = sqlx::query("SELECT pg_advisory_unlock($1)").bind(LOCK_KEY).execute(&mut conn).await;
    let _ = conn.close().await;
    Ok(())
}

// ---- admin RPC + download ------------------------------------------------------------

/// `compliance.list` / `compliance.run`; the caller (rpc.rs) has checked that
/// `uid` is an admin of `workspaceId`.
pub async fn rpc(st: &AppState, uid: &str, name: &str, a: Value) -> ApiResult<Value> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct A {
        workspace_id: String,
        format: Option<String>,
        from: Option<i64>,
        to: Option<i64>,
    }
    let a: A = serde_json::from_value(a)?;
    match name {
        "compliance.list" => {
            #[derive(FromRow)]
            struct ExportRow {
                id: String,
                format: String,
                trigger: String,
                range_from: i64,
                range_to: i64,
                status: String,
                created_by: Option<String>,
                created_at: i64,
                finished_at: Option<i64>,
                size_bytes: Option<i64>,
                message_count: Option<i32>,
                file_count: Option<i32>,
                sha256: Option<String>,
                error: Option<String>,
                by_name: Option<String>,
            }
            let rows: Vec<ExportRow> = sqlx::query_as(
                "SELECT e.id, e.format, e.trigger, e.range_from, e.range_to, e.status, e.created_by, e.created_at, e.finished_at,
                        e.size_bytes, e.message_count, e.file_count, e.sha256, e.error, u.name AS by_name
                   FROM compliance_exports e LEFT JOIN users u ON u.id = e.created_by
                  WHERE e.workspace_id = $1 ORDER BY e.created_at DESC LIMIT 100",
            )
            .bind(&a.workspace_id)
            .fetch_all(&st.db)
            .await?;
            let cfg = config();
            Ok(json!({
                "items": rows.into_iter().map(|r| json!({
                    "id": r.id, "format": r.format, "trigger": r.trigger, "from": r.range_from, "to": r.range_to,
                    "status": r.status, "createdBy": r.created_by, "createdByName": r.by_name, "createdAt": r.created_at,
                    "finishedAt": r.finished_at, "sizeBytes": r.size_bytes, "messageCount": r.message_count,
                    "fileCount": r.file_count, "sha256": r.sha256, "error": r.error,
                })).collect::<Vec<_>>(),
                "schedule": cfg.scheduled.map(|f| json!({
                    "format": f.as_str(), "timeUtc": format!("{:02}:{:02}", cfg.at_minute / 60, cfg.at_minute % 60),
                })),
                "destination": if cfg.dir.is_some() { "folder" } else { "storage" },
            }))
        }
        "compliance.run" => {
            let format = a.format.as_deref().and_then(Format::parse).ok_or_else(|| ApiError::BadRequest("Pick a format: actiance, globalrelay or csv".into()))?;
            let (Some(from), Some(to)) = (a.from, a.to) else { return Err(ApiError::BadRequest("from and to are required".into())) };
            if from < 0 || to <= from {
                return Err(ApiError::BadRequest("The end of the range must be after its start".into()));
            }
            if to - from > MAX_RANGE_DAYS * DAY_MS {
                return Err(ApiError::BadRequest(format!("Export at most {MAX_RANGE_DAYS} days at a time")));
            }
            let busy: i64 = sqlx::query_scalar("SELECT count(*) FROM compliance_exports WHERE workspace_id = $1 AND status = 'running'")
                .bind(&a.workspace_id)
                .fetch_one(&st.db)
                .await?;
            if busy >= 3 {
                return Err(ApiError::BadRequest("Wait for the running exports to finish".into()));
            }
            let id = create_row(&st.db, &a.workspace_id, format, "manual", from, to, Some(uid))
                .await
                .map_err(ApiError::Internal)?
                .ok_or_else(|| ApiError::BadRequest("Couldn't start the export".into()))?;
            tokio::spawn(run(st.clone(), id.clone(), a.workspace_id, format, from, to, Some(uid.to_string())));
            Ok(json!(id))
        }
        _ => Err(ApiError::NotFound(format!("Unknown function {name}"))),
    }
}

/// GET /api/admin/compliance/{id}: the archive, to workspace admins only.
pub async fn download(
    State(st): State<AppState>,
    AuthUser(uid): AuthUser,
    ClientIp(ip): ClientIp,
    Path(id): Path<String>,
) -> ApiResult<Response> {
    let row: Option<(String, String, Option<String>, String, i64, i64)> = sqlx::query_as(
        "SELECT workspace_id, status, file_key, format, range_from, range_to FROM compliance_exports WHERE id = $1",
    )
    .bind(&id)
    .fetch_optional(&st.db)
    .await?;
    let Some((ws, status, key, format, from, to)) = row else { return Err(ApiError::NotFound("Not found".into())) };
    // same gates as the RPC layer: 2FA requirement and the workspace IP allowlist
    let ip_ok = ip.clone().filter(|x| x.parse::<std::net::IpAddr>().is_ok());
    let role: Option<String> = sqlx::query_scalar(
        "SELECT m.role FROM members m JOIN workspaces w ON w.id = m.workspace_id JOIN users u ON u.id = m.user_id
          WHERE m.workspace_id = $1 AND m.user_id = $2
            AND (NOT w.require_mfa OR u.totp_secret IS NOT NULL OR ($4 AND u.oidc_sub IS NOT NULL))
            AND ($3::inet IS NULL OR cardinality(w.ip_allowlist) = 0 OR $3::inet <<= ANY(w.ip_allowlist))",
    )
    .bind(&ws)
    .bind(&uid)
    .bind(&ip_ok)
    .bind(crate::oidc::idp_mfa_counts(&st))
    .fetch_optional(&st.db)
    .await?;
    if role.as_deref() != Some("admin") {
        // same answer as a missing export: don't confirm ids to non-admins
        return Err(ApiError::NotFound("Not found".into()));
    }
    let Some(key) = key.filter(|_| status == "done") else { return Err(ApiError::BadRequest("This export isn't ready".into())) };
    let format = Format::parse(&format).unwrap_or(Format::Csv);
    // where it was written: "compliance_<id>" = file storage, otherwise a file in the export folder
    let body = match &config().dir {
        _ if key.starts_with("compliance_") => {
            let obj = st.cfg.storage.open(&key, None).await.map_err(ApiError::Internal)?.ok_or_else(|| ApiError::NotFound("The archive is no longer in storage".into()))?;
            Body::from_stream(obj.body)
        }
        // file names are ours (archive_name), but never follow a path out of the folder
        Some(dir) if !key.contains(['/', '\\']) && !key.starts_with('.') => {
            let file = tokio::fs::File::open(dir.join(&key)).await.map_err(|_| ApiError::NotFound("The archive is no longer in the export folder".into()))?;
            Body::from_stream(chunks(file))
        }
        _ => return Err(ApiError::NotFound("The archive is no longer in the export folder".into())),
    };
    audit_at(&st.db, Some(&uid), "compliance.download", json!({ "exportId": id }), Some(&ws), ip.as_deref()).await;
    Ok((
        [
            (header::CONTENT_TYPE, "application/zip".to_string()),
            (header::CONTENT_DISPOSITION, format!("attachment; filename=\"{}\"", archive_name(&ws, format, from, to, &id))),
            (header::CACHE_CONTROL, "no-store".to_string()),
        ],
        body,
    )
        .into_response())
}

/// Stream a file in 64 KiB chunks (archives can be larger than memory).
fn chunks(file: tokio::fs::File) -> impl futures::Stream<Item = std::io::Result<Bytes>> {
    futures::stream::unfold(Some(file), |state| async move {
        use tokio::io::AsyncReadExt;
        let mut file = state?;
        let mut buf = vec![0u8; 64 * 1024];
        match file.read(&mut buf).await {
            Ok(0) => None,
            Ok(n) => {
                buf.truncate(n);
                Some((Ok(Bytes::from(buf)), Some(file)))
            }
            Err(e) => Some((Err(e), None)),
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn schedule_times() {
        assert_eq!(parse_hhmm("01:00"), Some(60));
        assert_eq!(parse_hhmm("23:59"), Some(1439));
        assert_eq!(parse_hhmm("24:00"), None);
        assert_eq!(parse_hhmm("1h"), None);
        let day = 20_000 * DAY_MS;
        // before the run time: nothing due; after: yesterday
        assert_eq!(due_day(day + 30 * 60_000, 60), None);
        assert_eq!(due_day(day + 61 * 60_000, 60), Some((day - DAY_MS, day)));
    }

    #[test]
    fn archive_names_have_no_paths() {
        let n = archive_name("ws_main", Format::GlobalRelay, 0, DAY_MS, "abc");
        assert_eq!(n, "openping-ws_main-globalrelay-1970-01-01_1970-01-01-abc.zip");
        assert!(!n.contains('/'));
    }
}
