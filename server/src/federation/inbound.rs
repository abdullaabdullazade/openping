//! Server-to-server endpoints: identity, invite redemption, signed events
//! and attachment fetches. Every request except .well-known is signed; events
//! and file fetches must be signed with the key pinned for the connection.

use axum::{
    body::Bytes,
    extract::{Path, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::{FromRow, PgPool, Postgres, Transaction};

use super::{clean_text, crypto, get, valid_id, Fed, CONNECT_PATH, EVENTS_PATH, H_CONN, H_FROM, H_NONCE, H_SIG, H_TS};
use crate::{
    auth::audit_at,
    util::{delta_text, new_id, now_ms},
    AppState,
};

const MAX_EVENT_BYTES: usize = 128 * 1024;
/// Remote timestamps are clamped into [now - this, now]: a remote can't pin a
/// message to the bottom of a channel or backdate it past retention.
const MAX_BACKDATE_MS: i64 = 30 * 24 * 3600 * 1000;

fn reply(status: StatusCode, v: Value) -> Response {
    (status, Json(v)).into_response()
}
fn not_found() -> Response {
    reply(StatusCode::NOT_FOUND, json!({ "error": "Not found" }))
}
fn unauthorized(why: &str) -> Response {
    reply(StatusCode::UNAUTHORIZED, json!({ "error": why }))
}

#[derive(FromRow, Clone)]
pub(super) struct RemoteRow {
    pub id: String,
    pub workspace_id: String,
    pub server_id: String,
    pub name: String,
    pub endpoint: String,
    pub public_key: String,
    pub state: String,
}

pub(super) async fn remote(db: &PgPool, id: &str) -> sqlx::Result<Option<RemoteRow>> {
    sqlx::query_as("SELECT id, workspace_id, server_id, name, endpoint, public_key, state FROM federation_remotes WHERE id = $1")
        .bind(id)
        .fetch_optional(db)
        .await
}

/// Nonces in Postgres: shared by every instance behind a load balancer.
struct PgNonces<'a>(&'a PgPool);

impl crypto::NonceStore for PgNonces<'_> {
    async fn insert_new(&self, server: &str, nonce: &str, now: i64) -> anyhow::Result<bool> {
        let r = sqlx::query("INSERT INTO federation_nonces (server_id, nonce, seen_at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING")
            .bind(server)
            .bind(nonce)
            .bind(now)
            .execute(self.0)
            .await?;
        Ok(r.rows_affected() == 1)
    }
}

struct SigHeaders {
    from: String,
    conn: String,
    ts: i64,
    nonce: String,
    sig: String,
}

fn sig_headers(h: &HeaderMap) -> Option<SigHeaders> {
    let s = |k: &str| h.get(k).and_then(|v| v.to_str().ok()).map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
    let out = SigHeaders { from: s(H_FROM)?, conn: s(H_CONN)?, ts: s(H_TS)?.parse().ok()?, nonce: s(H_NONCE)?, sig: s(H_SIG)? };
    (valid_id(&out.from) && valid_id(&out.conn)).then_some(out)
}

/// Check a request's signature against `public_key` (and burn its nonce).
async fn check(db: &PgPool, fed: &Fed, h: &SigHeaders, public_key: &str, method: &str, path: &str, body: Option<&Value>) -> Result<(), Response> {
    let hash = crypto::body_hash(body);
    let parts = crypto::SignedParts {
        method,
        path,
        from: &h.from,
        to: &fed.server_id,
        conn: &h.conn,
        ts: h.ts,
        nonce: &h.nonce,
        body_hash: &hash,
    };
    crypto::authenticate(&PgNonces(db), public_key, &parts, &h.sig, now_ms()).await.map_err(|e| {
        tracing::warn!(from = %h.from, conn = %h.conn, path, "federation request rejected: {e:?}");
        unauthorized(match e {
            crypto::Rejected::Stale => "Request expired (check the server clock)",
            crypto::Rejected::Replay => "Replayed request",
            _ => "Bad signature",
        })
    })
}

fn parse_json(body: &Bytes) -> Result<Value, Response> {
    if body.len() > MAX_EVENT_BYTES {
        return Err(reply(StatusCode::PAYLOAD_TOO_LARGE, json!({ "error": "Too large" })));
    }
    serde_json::from_slice(body).map_err(|_| reply(StatusCode::BAD_REQUEST, json!({ "error": "Invalid JSON" })))
}

// ---- identity ---------------------------------------------------------------------

pub async fn well_known() -> Response {
    match get() {
        Some(f) => Json(f.identity()).into_response(),
        None => not_found(),
    }
}

// ---- invite redemption -------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ServerInfo {
    id: String,
    name: String,
    public_key: String,
    endpoint: String,
}

#[derive(Deserialize)]
struct ConnectBody {
    conn: String,
    secret: String,
    server: ServerInfo,
}

/// The joining server redeems our invite. It signs the request with the key it
/// asks us to pin (proof of possession) and proves the one-time secret.
pub async fn connect(State(st): State<AppState>, headers: HeaderMap, body: Bytes) -> Response {
    let Some(fed) = get() else { return not_found() };
    let Some(h) = sig_headers(&headers) else { return unauthorized("Missing signature") };
    let v = match parse_json(&body) {
        Ok(v) => v,
        Err(r) => return r,
    };
    let Ok(b) = serde_json::from_value::<ConnectBody>(v.clone()) else {
        return reply(StatusCode::BAD_REQUEST, json!({ "error": "Invalid request" }));
    };
    if b.server.id != h.from || b.conn != h.conn || crypto::decode_public(&b.server.public_key).is_none() {
        return unauthorized("Bad signature");
    }
    // anyone can sign with a key of their own: only spend a nonce on requests
    // naming an open invite
    let open: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM federation_invites WHERE id = $1 AND used_at IS NULL AND expires_at > $2)")
        .bind(&b.conn)
        .bind(now_ms())
        .fetch_one(&st.db)
        .await
        .unwrap_or(false);
    if !open {
        return reply(StatusCode::FORBIDDEN, json!({ "error": "Invalid or expired invite" }));
    }
    if let Err(r) = check(&st.db, fed, &h, &b.server.public_key, "POST", CONNECT_PATH, Some(&v)).await {
        return r;
    }
    let endpoint = b.server.endpoint.trim().trim_end_matches('/').to_string();
    if b.server.id == fed.server_id || !super::url_allowed(&endpoint, fed.cfg.allow_http) {
        return reply(StatusCode::BAD_REQUEST, json!({ "error": "Invalid server" }));
    }
    match redeem(&st.db, &b, &endpoint).await {
        Ok(Some(ws)) => {
            let ws_name: String = sqlx::query_scalar("SELECT name FROM workspaces WHERE id = $1")
                .bind(&ws)
                .fetch_one(&st.db)
                .await
                .unwrap_or_default();
            audit_at(
                &st.db,
                None,
                "federation.connected",
                json!({ "remoteId": b.conn, "serverId": b.server.id, "name": b.server.name, "endpoint": endpoint, "via": "invite" }),
                Some(&ws),
                None,
            )
            .await;
            st.hub.publish(&st.db, &ws, &[], None).await;
            Json(json!({ "server": fed.identity(), "workspaceName": ws_name })).into_response()
        }
        // same answer for unknown, used, expired or wrong secret
        Ok(None) => reply(StatusCode::FORBIDDEN, json!({ "error": "Invalid or expired invite" })),
        Err(e) => {
            tracing::error!("federation connect failed: {e}");
            reply(StatusCode::INTERNAL_SERVER_ERROR, json!({ "error": "internal error" }))
        }
    }
}

/// Use up the invite and pin the joiner's key. Some(workspace) on success.
async fn redeem(db: &PgPool, b: &ConnectBody, endpoint: &str) -> sqlx::Result<Option<String>> {
    let mut tx = db.begin().await?;
    let inv: Option<(String, String, String, i64, Option<i64>)> = sqlx::query_as(
        "SELECT workspace_id, secret_hash, created_by, expires_at, used_at FROM federation_invites WHERE id = $1 FOR UPDATE",
    )
    .bind(&b.conn)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((ws, hash, by, expires, used)) = inv else { return Ok(None) };
    if used.is_some() || expires < now_ms() || !crypto::ct_eq(&crypto::sha256_hex(&b.secret), &hash) {
        return Ok(None);
    }
    sqlx::query("UPDATE federation_invites SET used_at = $2 WHERE id = $1").bind(&b.conn).bind(now_ms()).execute(&mut *tx).await?;
    sqlx::query(
        "INSERT INTO federation_remotes (id, workspace_id, server_id, name, endpoint, public_key, created_by, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
    )
    .bind(&b.conn)
    .bind(&ws)
    .bind(&b.server.id)
    .bind(clean_text(&b.server.name, 60, "Remote"))
    .bind(endpoint)
    .bind(&b.server.public_key)
    .bind(&by)
    .bind(now_ms())
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Some(ws))
}

// ---- events -------------------------------------------------------------------------

/// Why an event wasn't applied.
enum Refuse {
    /// share/connection no longer exists here: the sender should stop (410)
    Gone(&'static str),
    /// well-formed but not allowed / not applicable: acknowledged, not applied
    Ignored(&'static str),
    /// malformed (400)
    Bad(&'static str),
    /// temporary (sender retries)
    Retry(anyhow::Error),
}

impl From<sqlx::Error> for Refuse {
    fn from(e: sqlx::Error) -> Self {
        Refuse::Retry(e.into())
    }
}

type Applied = Result<(), Refuse>;

#[derive(FromRow)]
struct ShareRow {
    id: String,
    role: String,
    state: String,
    local_channel_id: Option<String>,
}

pub async fn events(State(st): State<AppState>, headers: HeaderMap, body: Bytes) -> Response {
    let Some(fed) = get() else { return not_found() };
    let Some(h) = sig_headers(&headers) else { return unauthorized("Missing signature") };
    let v = match parse_json(&body) {
        Ok(v) => v,
        Err(r) => return r,
    };
    let r = match remote(&st.db, &h.conn).await {
        Ok(Some(r)) if r.server_id == h.from => r,
        Ok(_) => return unauthorized("Unknown connection"),
        Err(e) => {
            tracing::error!("federation: {e}");
            return reply(StatusCode::SERVICE_UNAVAILABLE, json!({ "error": "try again" }));
        }
    };
    if let Err(resp) = check(&st.db, fed, &h, &r.public_key, "POST", EVENTS_PATH, Some(&v)).await {
        return resp;
    }
    let kind = v["kind"].as_str().unwrap_or_default().to_string();
    let event_id = v["eventId"].as_str().unwrap_or_default().to_string();
    if !valid_id(&event_id) || v["v"] != json!(1) {
        return reply(StatusCode::BAD_REQUEST, json!({ "error": "Invalid envelope" }));
    }
    if r.state != "active" {
        // already disconnected here: nothing more is accepted on it
        return if kind == "connection.close" { Json(json!({ "ok": true })).into_response() } else { reply(StatusCode::GONE, json!({ "error": "Disconnected" })) };
    }
    let seen: bool = match sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM federation_inbox WHERE remote_id = $1 AND event_id = $2)")
        .bind(&r.id)
        .bind(&event_id)
        .fetch_one(&st.db)
        .await
    {
        Ok(s) => s,
        Err(_) => return reply(StatusCode::SERVICE_UNAVAILABLE, json!({ "error": "try again" })),
    };
    if seen {
        return Json(json!({ "ok": true, "duplicate": true })).into_response();
    }
    let result = apply(&st, &r, &kind, &event_id, &v).await;
    let (status, out, outcome) = match &result {
        Ok(()) => (StatusCode::OK, json!({ "ok": true }), "applied".to_string()),
        Err(Refuse::Ignored(why)) => {
            // remember it, so a retry doesn't do the work again
            let _ = mark_seen(&st.db, &r.id, &event_id).await;
            (StatusCode::OK, json!({ "ok": true, "ignored": why }), format!("ignored: {why}"))
        }
        Err(Refuse::Gone(why)) => (StatusCode::GONE, json!({ "error": why }), format!("gone: {why}")),
        Err(Refuse::Bad(why)) => (StatusCode::BAD_REQUEST, json!({ "error": why }), format!("bad: {why}")),
        Err(Refuse::Retry(e)) => {
            tracing::error!(kind, "federation event failed: {e:#}");
            return reply(StatusCode::SERVICE_UNAVAILABLE, json!({ "error": "try again" }));
        }
    };
    audit_at(
        &st.db,
        None,
        &format!("federation.in.{kind}"),
        json!({ "remoteId": r.id, "remote": r.name, "eventId": event_id, "share": v["share"], "object": object_id(&v), "outcome": outcome }),
        Some(&r.workspace_id),
        None,
    )
    .await;
    st.hub.publish(&st.db, &r.workspace_id, &[], None).await;
    reply(status, out)
}

fn object_id(v: &Value) -> Value {
    let d = &v["data"];
    [&d["message"]["id"], &d["reaction"]["id"], &d["id"]].into_iter().find(|x| x.is_string()).cloned().unwrap_or(Value::Null)
}

async fn mark_seen<'e, E: sqlx::PgExecutor<'e>>(db: E, remote: &str, event: &str) -> sqlx::Result<()> {
    sqlx::query("INSERT INTO federation_inbox (remote_id, event_id, received_at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING")
        .bind(remote)
        .bind(event)
        .bind(now_ms())
        .execute(db)
        .await?;
    Ok(())
}

/// A transaction whose changes the outbox triggers won't send back to `remote`.
async fn tx_from(db: &PgPool, remote: &str) -> sqlx::Result<Transaction<'static, Postgres>> {
    let mut tx = db.begin().await?;
    sqlx::query("SELECT set_config('openping.fed_origin', $1, true)").bind(remote).execute(&mut *tx).await?;
    Ok(tx)
}

async fn apply(st: &AppState, r: &RemoteRow, kind: &str, event_id: &str, v: &Value) -> Applied {
    let data = &v["data"];
    match kind {
        "connection.close" => close_connection(st, r, event_id).await,
        "share.offer" => share_offer(st, r, event_id, v).await,
        "share.accept" | "share.end" => share_state(st, r, kind, event_id, v).await,
        "message.create" | "message.update" | "message.delete" | "reaction.add" | "reaction.remove" => {
            let share = active_share(&st.db, r, v).await?;
            let channel = share.local_channel_id.clone().ok_or(Refuse::Gone("Not shared"))?;
            match kind {
                "message.create" => message_create(st, r, &share, &channel, event_id, data).await,
                "message.update" | "message.delete" => message_change(st, r, &channel, kind, event_id, data).await,
                "reaction.add" => reaction_add(st, r, &share, &channel, event_id, data).await,
                _ => reaction_remove(st, r, event_id, data).await,
            }
        }
        _ => Err(Refuse::Ignored("unknown event kind")),
    }
}

async fn active_share(db: &PgPool, r: &RemoteRow, v: &Value) -> Result<ShareRow, Refuse> {
    let id = v["share"].as_str().filter(|s| valid_id(s)).ok_or(Refuse::Bad("share required"))?;
    let s: Option<ShareRow> = sqlx::query_as("SELECT id, role, state, local_channel_id FROM federation_shares WHERE id = $1 AND remote_id = $2")
        .bind(id)
        .bind(&r.id)
        .fetch_optional(db)
        .await?;
    // events for a channel not shared with this remote are refused
    match s {
        Some(s) if s.state == "active" && s.local_channel_id.is_some() => Ok(s),
        _ => Err(Refuse::Gone("Not shared")),
    }
}

async fn close_connection(st: &AppState, r: &RemoteRow, event_id: &str) -> Applied {
    let mut tx = st.db.begin().await?;
    super::admin::end_connection(&mut tx, &r.id, "disconnected by remote").await?;
    mark_seen(&mut *tx, &r.id, event_id).await?;
    tx.commit().await?;
    Ok(())
}

async fn share_offer(st: &AppState, r: &RemoteRow, event_id: &str, v: &Value) -> Applied {
    let id = v["share"].as_str().filter(|s| valid_id(s)).ok_or(Refuse::Bad("share required"))?;
    let name = clean_text(v["data"]["channelName"].as_str().unwrap_or(""), 80, "shared-channel");
    let mut tx = st.db.begin().await?;
    let existing: Option<String> = sqlx::query_scalar("SELECT remote_id FROM federation_shares WHERE id = $1").bind(id).fetch_optional(&mut *tx).await?;
    if let Some(owner) = existing {
        return if owner == r.id { Err(Refuse::Ignored("already offered")) } else { Err(Refuse::Ignored("share id conflict")) };
    }
    sqlx::query(
        "INSERT INTO federation_shares (id, remote_id, workspace_id, role, state, remote_channel_name, created_at)
         VALUES ($1,$2,$3,'subscriber','offered',$4,$5)",
    )
    .bind(id)
    .bind(&r.id)
    .bind(&r.workspace_id)
    .bind(&name)
    .bind(now_ms())
    .execute(&mut *tx)
    .await?;
    mark_seen(&mut *tx, &r.id, event_id).await?;
    tx.commit().await?;
    Ok(())
}

async fn share_state(st: &AppState, r: &RemoteRow, kind: &str, event_id: &str, v: &Value) -> Applied {
    let id = v["share"].as_str().filter(|s| valid_id(s)).ok_or(Refuse::Bad("share required"))?;
    let mut tx = st.db.begin().await?;
    let s: Option<ShareRow> =
        sqlx::query_as("SELECT id, role, state, local_channel_id FROM federation_shares WHERE id = $1 AND remote_id = $2 FOR UPDATE")
            .bind(id)
            .bind(&r.id)
            .fetch_optional(&mut *tx)
            .await?;
    let Some(s) = s else { return Err(Refuse::Gone("Unknown share")) };
    if kind == "share.accept" {
        // only our own offer can be accepted, once
        if s.role != "origin" || s.state == "ended" {
            return Err(Refuse::Gone("Share not offered"));
        }
        if s.state == "active" {
            return Err(Refuse::Ignored("already active"));
        }
        if s.local_channel_id.is_none() {
            return Err(Refuse::Gone("Channel deleted"));
        }
        sqlx::query("UPDATE federation_shares SET state = 'active' WHERE id = $1").bind(&s.id).execute(&mut *tx).await?;
    } else {
        if s.state == "ended" {
            return Err(Refuse::Ignored("already ended"));
        }
        super::admin::end_share(&mut tx, &s.id, "ended by remote").await?;
    }
    mark_seen(&mut *tx, &r.id, event_id).await?;
    tx.commit().await?;
    Ok(())
}

// ---- messages ------------------------------------------------------------------------

#[derive(Deserialize)]
struct Author {
    id: String,
    name: String,
    origin: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileRef {
    id: String,
    name: String,
    size: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InMessage {
    id: String,
    created_at: i64,
    body: String,
    parent_id: Option<String>,
    broadcast_of: Option<String>,
    author: Author,
    file: Option<FileRef>,
}

/// Same rules as local messages: a Quill delta `{ "ops": [...] }`, max 40 KB.
fn valid_body(body: &str) -> bool {
    body.len() <= 40_000 && serde_json::from_str::<Value>(body).is_ok_and(|v| v["ops"].is_array())
}

/// The local stand-in for a remote person: a guest that can't sign in, named
/// "name@origin", in the shared channel. Returns (user id, member id).
async fn remote_member(db: &PgPool, r: &RemoteRow, channel: &str, a: &Author) -> Result<(String, String), Refuse> {
    if !valid_id(&a.id) {
        return Err(Refuse::Bad("invalid author"));
    }
    let display = clean_text(&a.name, 80, "Unknown");
    let origin = clean_text(&a.origin, 60, &r.name);
    let full = format!("{display}@{origin}");
    let mut tx = db.begin().await?;
    let existing: Option<(String, String, String)> = sqlx::query_as(
        "SELECT user_id, display_name, origin_name FROM federation_users WHERE remote_id = $1 AND remote_user_id = $2",
    )
    .bind(&r.id)
    .bind(&a.id)
    .fetch_optional(&mut *tx)
    .await?;
    let uid = match existing {
        Some((uid, d, o)) => {
            if d != display || o != origin {
                sqlx::query("UPDATE federation_users SET display_name = $2, origin_name = $3 WHERE user_id = $1")
                    .bind(&uid).bind(&display).bind(&origin).execute(&mut *tx).await?;
                sqlx::query("UPDATE users SET name = $2 WHERE id = $1").bind(&uid).bind(&full).execute(&mut *tx).await?;
            }
            uid
        }
        None => {
            let uid = new_id();
            // no usable password hash, a reserved SSO subject (so SSO can't link
            // to it by email) and an address under the reserved .invalid TLD
            sqlx::query(
                "INSERT INTO users (id, created_at, name, email, password_hash, oidc_sub) VALUES ($1,$2,$3,$4,'!federation',$5)",
            )
            .bind(&uid)
            .bind(now_ms())
            .bind(&full)
            .bind(format!("{uid}@remote.federation.invalid"))
            .bind(format!("federation:{uid}"))
            .execute(&mut *tx)
            .await?;
            sqlx::query(
                "INSERT INTO federation_users (user_id, remote_id, remote_user_id, display_name, origin_name) VALUES ($1,$2,$3,$4,$5)",
            )
            .bind(&uid).bind(&r.id).bind(&a.id).bind(&display).bind(&origin)
            .execute(&mut *tx)
            .await?;
            uid
        }
    };
    let member: Option<String> = sqlx::query_scalar("SELECT id FROM members WHERE user_id = $1 AND workspace_id = $2")
        .bind(&uid)
        .bind(&r.workspace_id)
        .fetch_optional(&mut *tx)
        .await?;
    let member = match member {
        Some(m) => m,
        None => {
            let m = new_id();
            // guests only see the channels they're in, and can't create anything
            sqlx::query("INSERT INTO members (id, created_at, user_id, workspace_id, role) VALUES ($1,$2,$3,$4,'guest')")
                .bind(&m).bind(now_ms()).bind(&uid).bind(&r.workspace_id)
                .execute(&mut *tx)
                .await?;
            m
        }
    };
    sqlx::query("INSERT INTO channel_members (channel_id, member_id, joined_at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING")
        .bind(channel).bind(&member).bind(now_ms())
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok((uid, member))
}

async fn message_create(st: &AppState, r: &RemoteRow, share: &ShareRow, channel: &str, event_id: &str, data: &Value) -> Applied {
    let m: InMessage = serde_json::from_value(data["message"].clone()).map_err(|_| Refuse::Bad("invalid message"))?;
    if !valid_id(&m.id) || !valid_body(&m.body) {
        return Err(Refuse::Bad("invalid message"));
    }
    let known: Option<String> = sqlx::query_scalar("SELECT remote_id FROM federation_objects WHERE object_id = $1").bind(&m.id).fetch_optional(&st.db).await?;
    if known.is_some() || sqlx::query_scalar::<_, bool>("SELECT EXISTS (SELECT 1 FROM messages WHERE id = $1)").bind(&m.id).fetch_one(&st.db).await? {
        return Err(Refuse::Ignored(if known.as_deref() == Some(r.id.as_str()) { "already applied" } else { "id conflict" }));
    }
    // thread replies need their root here, in the same channel (no history
    // from before the channel was shared)
    if let Some(p) = &m.parent_id {
        let ok: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM messages WHERE id = $1 AND channel_id = $2 AND parent_message_id IS NULL)")
            .bind(p).bind(channel).fetch_one(&st.db).await?;
        if !ok {
            return Err(Refuse::Ignored("unknown thread"));
        }
    }
    let broadcast_of = match &m.broadcast_of {
        Some(b) => sqlx::query_scalar::<_, String>("SELECT id FROM messages WHERE id = $1 AND channel_id = $2").bind(b).bind(channel).fetch_optional(&st.db).await?,
        None => None,
    };
    let (uid, member) = remote_member(&st.db, r, channel, &m.author).await?;
    let file = match &m.file {
        Some(f) => fetch_file(st, r, &uid, f).await?,
        None => None,
    };
    let now = now_ms();
    let created = m.created_at.clamp(now - MAX_BACKDATE_MS, now);
    let mut tx = tx_from(&st.db, &r.id).await?;
    sqlx::query(
        "INSERT INTO messages (id, created_at, body, image, member_id, workspace_id, channel_id, parent_message_id, text, broadcast_of)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
    )
    .bind(&m.id).bind(created).bind(&m.body).bind(&file).bind(&member).bind(&r.workspace_id)
    .bind(channel).bind(&m.parent_id).bind(delta_text(&m.body)).bind(&broadcast_of)
    .execute(&mut *tx)
    .await?;
    sqlx::query("INSERT INTO federation_objects (object_id, kind, remote_id, share_id) VALUES ($1,'message',$2,$3)")
        .bind(&m.id).bind(&r.id).bind(&share.id)
        .execute(&mut *tx)
        .await?;
    mark_seen(&mut *tx, &r.id, event_id).await?;
    tx.commit().await?;
    Ok(())
}

/// Fetch an attachment from the remote, then the same checks as an upload:
/// allow-listed type matching its bytes, and the antivirus scan. A refused
/// file is dropped (the message still arrives); a scanner outage with
/// CLAMAV_REQUIRED=true makes the sender retry later.
async fn fetch_file(st: &AppState, r: &RemoteRow, uid: &str, f: &FileRef) -> Result<Option<String>, Refuse> {
    let fed = get().ok_or(Refuse::Gone("Federation off"))?;
    let max = crate::files::MAX_UPLOAD_BYTES;
    if !valid_id(&f.id) || f.size < 0 || f.size as usize > max {
        return Ok(None);
    }
    let path = format!("/api/federation/files/{}", f.id);
    let bytes = fed
        .get_file(&r.endpoint, &path, &r.server_id, &r.id, max)
        .await
        .map_err(|e| Refuse::Retry(e.context("attachment fetch")))?;
    let Some(bytes) = bytes.filter(|b| !b.is_empty()) else { return Ok(None) };
    let name = crate::files::clean_name(&f.name);
    let Some(ct) = crate::files::classify(&name, &bytes) else {
        audit_at(&st.db, None, "federation.file_refused", json!({ "remoteId": r.id, "fileId": f.id, "name": name, "reason": "type" }), Some(&r.workspace_id), None).await;
        return Ok(None);
    };
    if let Some(av) = &st.cfg.av {
        match av.scan_bytes(&bytes).await {
            Ok(crate::av::Verdict::Clean) => {}
            Ok(crate::av::Verdict::Infected(sig)) => {
                audit_at(&st.db, None, "federation.file_blocked", json!({ "remoteId": r.id, "fileId": f.id, "name": name, "signature": sig }), Some(&r.workspace_id), None).await;
                return Ok(None);
            }
            Err(e) => {
                tracing::error!("antivirus scan of a federated file failed: {e:#}");
                if av.required {
                    return Err(Refuse::Retry(anyhow::anyhow!("antivirus unavailable")));
                }
            }
        }
    }
    let id = new_id();
    st.cfg.storage.put(&id, &bytes).await.map_err(Refuse::Retry)?;
    sqlx::query("INSERT INTO files (id, created_at, user_id, content_type, size_bytes, name) VALUES ($1,$2,$3,$4,$5,$6)")
        .bind(&id).bind(now_ms()).bind(uid).bind(ct).bind(bytes.len() as i64).bind(&name)
        .execute(&st.db)
        .await?;
    Ok(Some(id))
}

/// Edits and deletes: only for messages that came from this remote, in the
/// channel shared with it. The old text is kept (message_edits), as for
/// local edits.
async fn message_change(st: &AppState, r: &RemoteRow, channel: &str, kind: &str, event_id: &str, data: &Value) -> Applied {
    let id = if kind == "message.update" { data["message"]["id"].as_str() } else { data["id"].as_str() };
    let id = id.filter(|s| valid_id(s)).ok_or(Refuse::Bad("id required"))?;
    let row: Option<(String, String, String, Option<String>)> = sqlx::query_as(
        "SELECT m.body, mm.user_id, m.workspace_id, o.remote_id FROM messages m
           JOIN members mm ON mm.id = m.member_id
           LEFT JOIN federation_objects o ON o.object_id = m.id AND o.kind = 'message'
          WHERE m.id = $1 AND m.channel_id = $2",
    )
    .bind(id)
    .bind(channel)
    .fetch_optional(&st.db)
    .await?;
    let Some((old, author_uid, ws, origin)) = row else { return Err(Refuse::Ignored("unknown message")) };
    if origin.as_deref() != Some(r.id.as_str()) {
        // a remote can't edit or delete what was written here (or elsewhere)
        return Err(Refuse::Ignored("not the origin"));
    }
    let mut tx = tx_from(&st.db, &r.id).await?;
    if kind == "message.update" {
        let body = data["message"]["body"].as_str().filter(|b| valid_body(b)).ok_or(Refuse::Bad("invalid body"))?;
        if body == old {
            return Err(Refuse::Ignored("unchanged"));
        }
        sqlx::query("INSERT INTO message_edits (message_id, old_body, edited_at, edited_by, workspace_id) VALUES ($1,$2,$3,$4,$5)")
            .bind(id).bind(&old).bind(now_ms()).bind(&author_uid).bind(&ws)
            .execute(&mut *tx).await?;
        sqlx::query("UPDATE messages SET body = $2, updated_at = $3, text = $4 WHERE id = $1")
            .bind(id).bind(body).bind(now_ms()).bind(delta_text(body))
            .execute(&mut *tx).await?;
    } else {
        sqlx::query("INSERT INTO message_edits (message_id, old_body, edited_at, edited_by, workspace_id) VALUES ($1,$2,$3,$4,$5)")
            .bind(id).bind(&old).bind(now_ms()).bind(&author_uid).bind(&ws)
            .execute(&mut *tx).await?;
        sqlx::query("DELETE FROM messages WHERE id = $1").bind(id).execute(&mut *tx).await?;
        sqlx::query("DELETE FROM federation_objects WHERE object_id = $1").bind(id).execute(&mut *tx).await?;
    }
    mark_seen(&mut *tx, &r.id, event_id).await?;
    tx.commit().await?;
    Ok(())
}

/// A native emoji (short), or a custom one written ":name:" (same rule as local).
fn valid_reaction(v: &str) -> bool {
    let custom = v.len() <= 42
        && v.len() > 2
        && v.starts_with(':')
        && v.ends_with(':')
        && v[1..v.len() - 1].chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-');
    !v.is_empty() && (custom || v.chars().count() <= 16) && !v.chars().any(char::is_control)
}

async fn reaction_add(st: &AppState, r: &RemoteRow, share: &ShareRow, channel: &str, event_id: &str, data: &Value) -> Applied {
    let x = &data["reaction"];
    let (Some(id), Some(msg), Some(value)) = (x["id"].as_str(), x["messageId"].as_str(), x["value"].as_str()) else {
        return Err(Refuse::Bad("invalid reaction"));
    };
    if !valid_id(id) || !valid_id(msg) || !valid_reaction(value) {
        return Err(Refuse::Bad("invalid reaction"));
    }
    let author: Author = serde_json::from_value(x["author"].clone()).map_err(|_| Refuse::Bad("invalid author"))?;
    let here: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM messages WHERE id = $1 AND channel_id = $2)")
        .bind(msg).bind(channel).fetch_one(&st.db).await?;
    if !here {
        return Err(Refuse::Ignored("unknown message"));
    }
    if sqlx::query_scalar::<_, bool>("SELECT EXISTS (SELECT 1 FROM reactions WHERE id = $1)").bind(id).fetch_one(&st.db).await? {
        return Err(Refuse::Ignored("already applied"));
    }
    let (_, member) = remote_member(&st.db, r, channel, &author).await?;
    let mut tx = tx_from(&st.db, &r.id).await?;
    let added = sqlx::query(
        "INSERT INTO reactions (id, created_at, workspace_id, message_id, member_id, value) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING",
    )
    .bind(id).bind(now_ms()).bind(&r.workspace_id).bind(msg).bind(&member).bind(value)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    if added == 1 {
        sqlx::query("INSERT INTO federation_objects (object_id, kind, remote_id, share_id) VALUES ($1,'reaction',$2,$3) ON CONFLICT DO NOTHING")
            .bind(id).bind(&r.id).bind(&share.id)
            .execute(&mut *tx)
            .await?;
    }
    mark_seen(&mut *tx, &r.id, event_id).await?;
    tx.commit().await?;
    Ok(())
}

async fn reaction_remove(st: &AppState, r: &RemoteRow, event_id: &str, data: &Value) -> Applied {
    let id = data["id"].as_str().filter(|s| valid_id(s)).ok_or(Refuse::Bad("id required"))?;
    let origin: Option<String> = sqlx::query_scalar("SELECT remote_id FROM federation_objects WHERE object_id = $1 AND kind = 'reaction'")
        .bind(id).fetch_optional(&st.db).await?;
    if origin.as_deref() != Some(r.id.as_str()) {
        return Err(Refuse::Ignored("not the origin"));
    }
    let mut tx = tx_from(&st.db, &r.id).await?;
    sqlx::query("DELETE FROM reactions WHERE id = $1").bind(id).execute(&mut *tx).await?;
    sqlx::query("DELETE FROM federation_objects WHERE object_id = $1").bind(id).execute(&mut *tx).await?;
    mark_seen(&mut *tx, &r.id, event_id).await?;
    tx.commit().await?;
    Ok(())
}

// ---- attachments ------------------------------------------------------------------------

/// A remote fetches an attachment of a message in a channel shared with it.
pub async fn file(State(st): State<AppState>, Path(id): Path<String>, headers: HeaderMap) -> Response {
    let Some(fed) = get() else { return not_found() };
    if !valid_id(&id) {
        return not_found();
    }
    let Some(h) = sig_headers(&headers) else { return unauthorized("Missing signature") };
    let r = match remote(&st.db, &h.conn).await {
        Ok(Some(r)) if r.server_id == h.from && r.state == "active" => r,
        _ => return unauthorized("Unknown connection"),
    };
    let path = format!("/api/federation/files/{id}");
    if let Err(resp) = check(&st.db, fed, &h, &r.public_key, "GET", &path, None).await {
        return resp;
    }
    let row: Option<(String, String)> = match sqlx::query_as(
        "SELECT f.content_type, f.name FROM files f
          WHERE f.id = $1 AND EXISTS (
            SELECT 1 FROM messages m
              JOIN federation_shares s ON s.local_channel_id = m.channel_id AND s.remote_id = $2 AND s.state = 'active'
             WHERE m.image = f.id)",
    )
    .bind(&id)
    .bind(&r.id)
    .fetch_optional(&st.db)
    .await
    {
        Ok(r) => r,
        Err(_) => return reply(StatusCode::SERVICE_UNAVAILABLE, json!({ "error": "try again" })),
    };
    let Some((ct, name)) = row else { return not_found() };
    // streamed (a recording can be gigabytes); the remote caps what it reads
    let obj = match st.cfg.storage.open(&id, None).await {
        Ok(Some(o)) => o,
        Ok(None) => return not_found(),
        Err(_) => return reply(StatusCode::SERVICE_UNAVAILABLE, json!({ "error": "try again" })),
    };
    audit_at(&st.db, None, "federation.file_served", json!({ "remoteId": r.id, "fileId": id, "name": name }), Some(&r.workspace_id), None).await;
    let mut out = HeaderMap::new();
    if let Ok(v) = ct.parse() {
        out.insert(header::CONTENT_TYPE, v);
    }
    out.insert(header::X_CONTENT_TYPE_OPTIONS, "nosniff".parse().unwrap());
    out.insert(header::CONTENT_LENGTH, obj.total.into());
    (StatusCode::OK, out, axum::body::Body::from_stream(obj.body)).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bodies_and_reactions() {
        assert!(valid_body(r#"{"ops":[{"insert":"hi\n"}]}"#));
        assert!(!valid_body(r#"{"text":"hi"}"#));
        assert!(!valid_body("not json"));
        assert!(valid_reaction("👍"));
        assert!(valid_reaction(":party_parrot:"));
        assert!(!valid_reaction(""));
        assert!(!valid_reaction(":Not A Valid Emoji Name:"));
        assert!(!valid_reaction("a\u{0000}"));
    }
}
