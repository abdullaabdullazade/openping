//! Admin RPCs (federation.*): invites, connections, shared channels; plus the
//! two member-facing queries behind the "shared with X" and "remote" badges.
//! rpc.rs has already checked that the caller is a member of `ws`.

use data_encoding::BASE64URL_NOPAD;
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::{PgPool, Postgres, Transaction};

use super::{classification_blocked, crypto, enqueue, get, inbound, url_allowed, valid_id, CONNECT_PATH};
use crate::{
    auth::audit_at,
    error::{forbidden, ApiError, ApiResult},
    util::{new_id, now_ms},
    AppState,
};

const INVITE_TTL_MS: i64 = 24 * 3600 * 1000;
const TOKEN_PREFIX: &str = "osfed1.";

fn bad(msg: impl Into<String>) -> ApiError {
    ApiError::BadRequest(msg.into())
}

fn args<T: serde::de::DeserializeOwned>(v: Value) -> ApiResult<T> {
    Ok(serde_json::from_value(v)?)
}

/// Who is calling (already a member of the workspace).
pub struct Caller<'a> {
    pub member_id: &'a str,
    pub role: &'a str,
    /// holds the manage_federation permission (rpc.rs resolves it via perms.rs)
    pub can_manage: bool,
    pub uid: Option<&'a str>,
    pub ip: Option<&'a str>,
}

/// Is this member a remote person's local stand-in? (They can't be DMed.)
pub async fn is_remote_member(db: &PgPool, member_id: &str) -> ApiResult<bool> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM members m JOIN federation_users f ON f.user_id = m.user_id WHERE m.id = $1)",
    )
    .bind(member_id)
    .fetch_one(db)
    .await?)
}

pub async fn rpc(st: &AppState, me: Caller<'_>, name: &str, a: Value, ws: &str) -> ApiResult<Value> {
    // member-facing, answered even with federation off (empty)
    match name {
        "federation.status" => {
            let fed = get();
            return Ok(json!({
                "enabled": fed.is_some(),
                "server": fed.filter(|_| me.can_manage).map(|f| f.identity()),
                "allowOverride": fed.is_some_and(|f| f.cfg.allow_override),
            }));
        }
        "federation.channelShares" => return channel_shares(st, &me, a, ws).await,
        "federation.remoteMembers" => return remote_members(&st.db, ws).await,
        _ => {}
    }
    if !me.can_manage {
        return Err(forbidden());
    }
    let Some(fed) = get() else {
        return Err(bad("Federation is turned off on this server (FEDERATION_ENABLED)"));
    };
    let audit = |action: &'static str, details: Value| audit_at(&st.db, me.uid, action, details, Some(ws), me.ip);
    let out = match name {
        "federation.remotes" => return remotes(&st.db, ws).await,
        "federation.shares" => return shares(&st.db, ws).await,
        "federation.createInvite" => {
            let id = new_id();
            let secret = crypto::new_nonce() + &crypto::new_nonce();
            let expires = now_ms() + INVITE_TTL_MS;
            sqlx::query("INSERT INTO federation_invites (id, workspace_id, secret_hash, created_by, created_at, expires_at) VALUES ($1,$2,$3,$4,$5,$6)")
                .bind(&id).bind(ws).bind(crypto::sha256_hex(&secret)).bind(me.member_id).bind(now_ms()).bind(expires)
                .execute(&st.db).await?;
            let token = json!({
                "url": fed.cfg.public_url, "server": fed.server_id, "key": fed.public_key(),
                "name": fed.cfg.name, "conn": id, "secret": secret,
            });
            audit("federation.invite_created", json!({ "inviteId": id, "expiresAt": expires })).await;
            // shown once; only the secret's hash is stored
            json!({ "token": format!("{TOKEN_PREFIX}{}", BASE64URL_NOPAD.encode(crypto::canonical(&token).as_bytes())), "expiresAt": expires })
        }
        "federation.acceptInvite" => {
            #[derive(Deserialize)]
            struct A { token: String }
            let a: A = args(a)?;
            let remote = accept_invite(st, &me, ws, &a.token).await?;
            audit("federation.connected", json!({ "remoteId": remote.0, "serverId": remote.1, "name": remote.2, "via": "token" })).await;
            json!({ "remoteId": remote.0, "name": remote.2 })
        }
        "federation.disconnect" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { remote_id: String }
            let a: A = args(a)?;
            let r = inbound::remote(&st.db, &a.remote_id).await?.filter(|r| r.workspace_id == ws).ok_or_else(|| ApiError::NotFound("Not found".into()))?;
            if r.state != "active" {
                return Err(bad("Already disconnected"));
            }
            let mut tx = st.db.begin().await?;
            end_connection(&mut tx, &r.id, "disconnected by admin").await?;
            tx.commit().await?;
            audit("federation.disconnected", json!({ "remoteId": r.id, "name": r.name })).await;
            // tell them (best effort: our side is closed either way)
            tokio::spawn(async move {
                let env = json!({ "v": 1, "eventId": new_id(), "kind": "connection.close", "sentAt": now_ms(), "data": {} });
                if let Some(f) = get() {
                    if let Err(e) = f.post(&r.endpoint, super::EVENTS_PATH, &r.server_id, &r.id, &env).await {
                        tracing::warn!("federation: couldn't notify {} of the disconnect: {e}", r.name);
                    }
                }
            });
            json!({ "ok": true })
        }
        "federation.shareChannel" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { channel_id: String, remote_id: String, override_reason: Option<String> }
            let a: A = args(a)?;
            let id = share_channel(st, &me, ws, &a.channel_id, &a.remote_id, a.override_reason.as_deref()).await?;
            audit("federation.share_offered", json!({ "shareId": id, "channelId": a.channel_id, "remoteId": a.remote_id, "override": a.override_reason })).await;
            json!({ "shareId": id })
        }
        "federation.acceptShare" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { share_id: String, channel_id: Option<String>, channel_name: Option<String>, override_reason: Option<String> }
            let a: A = args(a)?;
            let ch = accept_share(st, &me, ws, &a.share_id, a.channel_id.as_deref(), a.channel_name.as_deref(), a.override_reason.as_deref()).await?;
            audit("federation.share_accepted", json!({ "shareId": a.share_id, "channelId": ch, "override": a.override_reason })).await;
            json!({ "channelId": ch })
        }
        "federation.unshare" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { share_id: String }
            let a: A = args(a)?;
            let mut tx = st.db.begin().await?;
            let s: Option<(String, String)> = sqlx::query_as(
                "SELECT remote_id, state FROM federation_shares WHERE id = $1 AND workspace_id = $2 FOR UPDATE",
            ).bind(&a.share_id).bind(ws).fetch_optional(&mut *tx).await?;
            let Some((remote_id, state)) = s else { return Err(ApiError::NotFound("Not found".into())) };
            if state == "ended" {
                return Err(bad("Already stopped"));
            }
            end_share(&mut tx, &a.share_id, "stopped by admin").await?;
            enqueue(&mut *tx, &remote_id, Some(&a.share_id), "share.end", json!({ "reason": "stopped by admin" })).await?;
            tx.commit().await?;
            audit("federation.unshared", json!({ "shareId": a.share_id, "remoteId": remote_id })).await;
            json!({ "ok": true })
        }
        _ => return Err(ApiError::NotFound(format!("Unknown function {name}"))),
    };
    st.hub.publish(&st.db, ws, &[], None).await;
    Ok(out)
}

/// End a share: no more events either way; pending ones are dropped.
pub(super) async fn end_share(tx: &mut Transaction<'_, Postgres>, share: &str, reason: &str) -> sqlx::Result<()> {
    sqlx::query("UPDATE federation_shares SET state = 'ended', ended_at = $2, end_reason = $3 WHERE id = $1 AND state <> 'ended'")
        .bind(share).bind(now_ms()).bind(reason)
        .execute(&mut **tx).await?;
    sqlx::query("DELETE FROM federation_outbox WHERE share_id = $1").bind(share).execute(&mut **tx).await?;
    Ok(())
}

/// Close a connection: its shares end and nothing more is sent or accepted.
pub(super) async fn end_connection(tx: &mut Transaction<'_, Postgres>, remote: &str, reason: &str) -> sqlx::Result<()> {
    sqlx::query("UPDATE federation_remotes SET state = 'disconnected', disconnected_at = $2 WHERE id = $1 AND state = 'active'")
        .bind(remote).bind(now_ms())
        .execute(&mut **tx).await?;
    sqlx::query("UPDATE federation_shares SET state = 'ended', ended_at = $2, end_reason = $3 WHERE remote_id = $1 AND state <> 'ended'")
        .bind(remote).bind(now_ms()).bind(reason)
        .execute(&mut **tx).await?;
    sqlx::query("DELETE FROM federation_outbox WHERE remote_id = $1").bind(remote).execute(&mut **tx).await?;
    Ok(())
}

#[derive(Deserialize)]
struct Token {
    url: String,
    server: String,
    key: String,
    conn: String,
    secret: String,
}

fn decode_token(raw: &str) -> Option<Token> {
    let b = raw.trim().strip_prefix(TOKEN_PREFIX)?;
    let bytes = BASE64URL_NOPAD.decode(b.as_bytes()).ok()?;
    serde_json::from_slice(&bytes).ok()
}

/// Redeem another server's invite: prove the secret to it over a request
/// signed with our key, and pin the key the token carries.
async fn accept_invite(st: &AppState, me: &Caller<'_>, ws: &str, raw: &str) -> ApiResult<(String, String, String)> {
    let fed = get().ok_or_else(|| bad("Federation is off"))?;
    let t = decode_token(raw).ok_or_else(|| bad("That isn't a valid invite token"))?;
    let url = t.url.trim().trim_end_matches('/').to_string();
    if !valid_id(&t.server) || !valid_id(&t.conn) || crypto::decode_public(&t.key).is_none() || t.secret.len() < 32 {
        return Err(bad("That isn't a valid invite token"));
    }
    if !url_allowed(&url, fed.cfg.allow_http) {
        return Err(bad("The invite points to an address that isn't allowed (https only)"));
    }
    if t.server == fed.server_id {
        return Err(bad("That invite is from this server"));
    }
    let dup: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM federation_remotes WHERE id = $1 OR (workspace_id = $2 AND server_id = $3 AND state = 'active'))")
        .bind(&t.conn).bind(ws).bind(&t.server).fetch_one(&st.db).await?;
    if dup {
        return Err(bad("Already connected to that server"));
    }
    let body = json!({ "conn": t.conn, "secret": t.secret, "server": fed.identity() });
    let (status, reply) = fed.post(&url, CONNECT_PATH, &t.server, &t.conn, &body).await.map_err(|e| {
        tracing::warn!("federation connect to {url} failed: {e:#}");
        bad("Couldn't reach the other server")
    })?;
    if !status.is_success() {
        let msg = reply["error"].as_str().unwrap_or("refused").to_string();
        return Err(bad(format!("The other server refused: {msg}")));
    }
    let s = &reply["server"];
    // the server we reached must be the one the token names, with the same key
    if s["id"].as_str() != Some(t.server.as_str()) || s["publicKey"].as_str() != Some(t.key.as_str()) {
        return Err(bad("The other server's identity doesn't match the invite"));
    }
    let name = super::clean_text(s["name"].as_str().unwrap_or(""), 60, "Remote");
    sqlx::query(
        "INSERT INTO federation_remotes (id, workspace_id, server_id, name, endpoint, public_key, created_by, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
    )
    .bind(&t.conn).bind(ws).bind(&t.server).bind(&name).bind(&url).bind(&t.key).bind(me.member_id).bind(now_ms())
    .execute(&st.db).await?;
    Ok((t.conn, t.server, name))
}

/// Classification name of a channel, if it has one.
async fn classification(db: &PgPool, channel: &str) -> ApiResult<Option<String>> {
    Ok(sqlx::query_scalar("SELECT c.name FROM channels ch JOIN classifications c ON c.id = ch.classification_id WHERE ch.id = $1")
        .bind(channel).fetch_optional(db).await?)
}

/// Local policy: a channel whose classification may not leave the org can't
/// be shared, unless overrides are enabled and an admin gives a reason.
/// Returns the override reason to record.
async fn check_classification(db: &PgPool, channel: &str, reason: Option<&str>) -> ApiResult<Option<String>> {
    let fed = get().ok_or_else(|| bad("Federation is off"))?;
    let Some(label) = classification(db, channel).await? else { return Ok(None) };
    if !classification_blocked(&fed.cfg.blocked, &label) {
        return Ok(None);
    }
    if !fed.cfg.allow_override {
        return Err(bad(format!("Channels classified \"{label}\" can't be shared with other organizations")));
    }
    match reason.map(str::trim).filter(|r| r.chars().count() >= 10) {
        Some(r) => Ok(Some(super::clean_text(r, 500, ""))),
        None => Err(bad(format!("This channel is classified \"{label}\". Give a reason (10+ characters) to share it anyway"))),
    }
}

async fn share_channel(st: &AppState, me: &Caller<'_>, ws: &str, channel: &str, remote_id: &str, reason: Option<&str>) -> ApiResult<String> {
    let r = inbound::remote(&st.db, remote_id).await?.filter(|r| r.workspace_id == ws && r.state == "active")
        .ok_or_else(|| bad("Pick a connected organization"))?;
    let ch: Option<(String, String, String, Option<i64>)> = sqlx::query_as(
        "SELECT name, topic, description, archived_at FROM channels WHERE id = $1 AND workspace_id = $2",
    ).bind(channel).bind(ws).fetch_optional(&st.db).await?;
    let Some((name, topic, description, archived)) = ch else { return Err(ApiError::NotFound("Channel not found".into())) };
    if archived.is_some() {
        return Err(bad("Archived channels can't be shared"));
    }
    let received: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM federation_shares WHERE local_channel_id = $1 AND role = 'subscriber' AND state = 'active')",
    ).bind(channel).fetch_one(&st.db).await?;
    if received {
        return Err(bad("This channel is shared from another organization and can't be shared further"));
    }
    let override_reason = check_classification(&st.db, channel, reason).await?;
    if override_reason.is_some() {
        audit_at(&st.db, me.uid, "federation.classification_override", json!({ "channelId": channel, "remoteId": r.id, "reason": override_reason }), Some(ws), me.ip).await;
    }
    let id = new_id();
    let mut tx = st.db.begin().await?;
    let inserted = sqlx::query(
        "INSERT INTO federation_shares (id, remote_id, workspace_id, role, state, local_channel_id, remote_channel_name, override_reason, created_by, created_at)
         VALUES ($1,$2,$3,'origin','pending',$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING",
    )
    .bind(&id).bind(&r.id).bind(ws).bind(channel).bind(&name).bind(&override_reason).bind(me.member_id).bind(now_ms())
    .execute(&mut *tx).await?.rows_affected();
    if inserted == 0 {
        return Err(bad("This channel is already shared with that organization"));
    }
    enqueue(&mut *tx, &r.id, Some(&id), "share.offer", json!({ "channelName": name, "topic": topic, "description": description })).await?;
    tx.commit().await?;
    Ok(id)
}

/// Slack-style channel name (same rules as channels.create).
fn channel_name(raw: &str) -> ApiResult<String> {
    let name = raw.trim().trim_start_matches('#').split_whitespace().collect::<Vec<_>>().join("-").to_lowercase();
    if name.is_empty() || name.chars().count() > 80 || !name.chars().all(|c| c.is_alphanumeric() || c == '-' || c == '_') {
        return Err(bad("Channel names must be 1-80 letters, numbers, hyphens or underscores"));
    }
    Ok(name)
}

#[allow(clippy::too_many_arguments)]
async fn accept_share(
    st: &AppState,
    me: &Caller<'_>,
    ws: &str,
    share: &str,
    channel: Option<&str>,
    new_name: Option<&str>,
    reason: Option<&str>,
) -> ApiResult<String> {
    let s: Option<(String, String, String)> = sqlx::query_as(
        "SELECT remote_id, state, remote_channel_name FROM federation_shares WHERE id = $1 AND workspace_id = $2 AND role = 'subscriber'",
    ).bind(share).bind(ws).fetch_optional(&st.db).await?;
    let Some((remote_id, state, remote_name)) = s else { return Err(ApiError::NotFound("Not found".into())) };
    if state != "offered" {
        return Err(bad("This invitation is no longer open"));
    }
    let now = now_ms();
    let mut tx = st.db.begin().await?;
    let channel_id = match channel {
        Some(ch) => {
            let ok: Option<Option<i64>> = sqlx::query_scalar("SELECT archived_at FROM channels WHERE id = $1 AND workspace_id = $2")
                .bind(ch).bind(ws).fetch_optional(&mut *tx).await?;
            match ok {
                Some(None) => {}
                Some(Some(_)) => return Err(bad("Archived channels can't be used")),
                None => return Err(ApiError::NotFound("Channel not found".into())),
            }
            // one federation link per channel keeps the topology a simple star
            let busy: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM federation_shares WHERE local_channel_id = $1 AND state IN ('pending', 'active'))")
                .bind(ch).fetch_one(&mut *tx).await?;
            if busy {
                return Err(bad("That channel is already shared"));
            }
            ch.to_string()
        }
        None => {
            let name = channel_name(new_name.unwrap_or(&remote_name))?;
            let taken: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM channels WHERE workspace_id = $1 AND name = $2)")
                .bind(ws).bind(&name).fetch_one(&mut *tx).await?;
            if taken {
                return Err(bad("That name is already taken by a channel"));
            }
            let id = new_id();
            sqlx::query("INSERT INTO channels (id, created_at, name, workspace_id, description, created_by, classification_id)
                         VALUES ($1,$2,$3,$4,$5,$6,(SELECT default_classification_id FROM workspaces WHERE id = $4))")
                .bind(&id).bind(now).bind(&name).bind(ws).bind(format!("Shared channel ({remote_name})")).bind(me.member_id)
                .execute(&mut *tx).await?;
            sqlx::query("INSERT INTO channel_members (channel_id, member_id, joined_at) VALUES ($1,$2,$3)")
                .bind(&id).bind(me.member_id).bind(now)
                .execute(&mut *tx).await?;
            id
        }
    };
    // our local policy applies to what we'd send back, too (checked inside the
    // transaction so a new channel's default classification counts)
    let label: Option<String> = sqlx::query_scalar("SELECT c.name FROM channels ch JOIN classifications c ON c.id = ch.classification_id WHERE ch.id = $1")
        .bind(&channel_id).fetch_optional(&mut *tx).await?;
    let fed = get().ok_or_else(|| bad("Federation is off"))?;
    let mut override_reason = None;
    if let Some(label) = label.filter(|l| classification_blocked(&fed.cfg.blocked, l)) {
        if !fed.cfg.allow_override {
            return Err(bad(format!("Channels classified \"{label}\" can't be shared with other organizations")));
        }
        override_reason = Some(
            reason.map(str::trim).filter(|r| r.chars().count() >= 10).map(|r| super::clean_text(r, 500, ""))
                .ok_or_else(|| bad(format!("This channel is classified \"{label}\". Give a reason (10+ characters) to share it anyway")))?,
        );
    }
    sqlx::query("UPDATE federation_shares SET state = 'active', local_channel_id = $2, override_reason = $3, created_by = $4 WHERE id = $1")
        .bind(share).bind(&channel_id).bind(&override_reason).bind(me.member_id)
        .execute(&mut *tx).await?;
    enqueue(&mut *tx, &remote_id, Some(share), "share.accept", json!({})).await?;
    tx.commit().await?;
    if override_reason.is_some() {
        audit_at(&st.db, me.uid, "federation.classification_override", json!({ "channelId": channel_id, "shareId": share, "reason": override_reason }), Some(ws), me.ip).await;
    }
    Ok(channel_id)
}

async fn remotes(db: &PgPool, ws: &str) -> ApiResult<Value> {
    type Row = (String, String, String, String, String, i64, Option<i64>, i64, Option<i64>, Option<String>);
    let rows: Vec<Row> = sqlx::query_as(
        "SELECT r.id, r.server_id, r.name, r.endpoint, r.state, r.created_at, r.disconnected_at,
                (SELECT count(*) FROM federation_outbox o WHERE o.remote_id = r.id),
                (SELECT min(o.created_at) FROM federation_outbox o WHERE o.remote_id = r.id),
                (SELECT o.last_error FROM federation_outbox o WHERE o.remote_id = r.id AND o.last_error IS NOT NULL ORDER BY o.id LIMIT 1)
           FROM federation_remotes r WHERE r.workspace_id = $1 ORDER BY r.state, r.created_at DESC",
    ).bind(ws).fetch_all(db).await?;
    Ok(json!(rows.into_iter().map(|(id, server, name, endpoint, state, created, disc, pending, oldest, err)| json!({
        "id": id, "serverId": server, "name": name, "endpoint": endpoint, "state": state, "createdAt": created,
        "disconnectedAt": disc, "pending": pending, "oldestPendingAt": oldest, "lastError": err,
    })).collect::<Vec<_>>()))
}

async fn shares(db: &PgPool, ws: &str) -> ApiResult<Value> {
    type Row = (String, String, String, String, String, Option<String>, Option<String>, String, Option<String>, i64, Option<String>, i64, Option<String>);
    let rows: Vec<Row> = sqlx::query_as(
        "SELECT s.id, s.remote_id, r.name, s.role, s.state, s.local_channel_id, ch.name, s.remote_channel_name, s.override_reason,
                s.created_at, s.end_reason,
                (SELECT count(*) FROM federation_outbox o WHERE o.share_id = s.id),
                (SELECT o.last_error FROM federation_outbox o WHERE o.share_id = s.id AND o.last_error IS NOT NULL ORDER BY o.id LIMIT 1)
           FROM federation_shares s JOIN federation_remotes r ON r.id = s.remote_id
           LEFT JOIN channels ch ON ch.id = s.local_channel_id
          WHERE s.workspace_id = $1 ORDER BY (s.state = 'ended'), s.created_at DESC LIMIT 500",
    ).bind(ws).fetch_all(db).await?;
    Ok(json!(rows.into_iter().map(|(id, rid, rname, role, state, ch, chname, rch, ov, created, end, pending, err)| json!({
        "id": id, "remoteId": rid, "remoteName": rname, "role": role, "state": state, "channelId": ch, "channelName": chname,
        "remoteChannelName": rch, "overrideReason": ov, "createdAt": created, "endReason": end, "pending": pending, "lastError": err,
    })).collect::<Vec<_>>()))
}

/// "Shared with X" for a channel the caller can see.
async fn channel_shares(st: &AppState, me: &Caller<'_>, a: Value, ws: &str) -> ApiResult<Value> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct A { channel_id: String }
    let a: A = args(a)?;
    let visible: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM channels ch WHERE ch.id = $1 AND ch.workspace_id = $2 AND
            ((NOT ch.is_private AND $4 <> 'guest') OR EXISTS (SELECT 1 FROM channel_members x WHERE x.channel_id = ch.id AND x.member_id = $3)))",
    ).bind(&a.channel_id).bind(ws).bind(me.member_id).bind(me.role).fetch_one(&st.db).await?;
    if !visible {
        return Ok(json!([]));
    }
    let rows: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT r.name, s.role, s.state FROM federation_shares s JOIN federation_remotes r ON r.id = s.remote_id
          WHERE s.local_channel_id = $1 AND s.state IN ('pending', 'active') ORDER BY r.name",
    ).bind(&a.channel_id).fetch_all(&st.db).await?;
    Ok(json!(rows.into_iter().map(|(name, role, state)| json!({ "remoteName": name, "role": role, "state": state })).collect::<Vec<_>>()))
}

/// Members of this workspace who are remote people (for the "remote" badge).
async fn remote_members(db: &PgPool, ws: &str) -> ApiResult<Value> {
    let rows: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT m.id, f.origin_name, r.name FROM members m JOIN federation_users f ON f.user_id = m.user_id
           JOIN federation_remotes r ON r.id = f.remote_id WHERE m.workspace_id = $1",
    ).bind(ws).fetch_all(db).await?;
    Ok(json!(rows.into_iter().map(|(id, origin, via)| json!({ "memberId": id, "origin": origin, "via": via })).collect::<Vec<_>>()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokens_round_trip() {
        let t = json!({ "url": "https://a.example", "server": "s1", "key": "k", "name": "A", "conn": "c1", "secret": "x".repeat(48) });
        let raw = format!("{TOKEN_PREFIX}{}", BASE64URL_NOPAD.encode(crypto::canonical(&t).as_bytes()));
        let d = decode_token(&raw).unwrap();
        assert_eq!((d.url.as_str(), d.server.as_str(), d.conn.as_str()), ("https://a.example", "s1", "c1"));
        assert!(decode_token("garbage").is_none());
        assert!(decode_token(&raw[1..]).is_none());
    }

    #[test]
    fn names() {
        assert_eq!(channel_name("#Ops Shared").unwrap(), "ops-shared");
        assert!(channel_name("a/b").is_err());
    }
}
