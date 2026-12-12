//! Outbox worker: delivers queued events to remotes, oldest first per
//! (remote, share) so a channel's history arrives in order. A failed event
//! blocks only its own share's queue and is retried with exponential backoff
//! (forever: an outage must not lose messages). One instance at a time sends
//! (advisory lock), so a cluster doesn't deliver twice.

use std::time::Duration;

use futures::future::join_all;
use reqwest::StatusCode;
use serde_json::{json, Value};
use sqlx::FromRow;

use super::{classification_blocked, crypto, get, inbound, EVENTS_PATH};
use crate::{auth::audit_at, util::now_ms, AppState};

const LOCK_KEY: i64 = 0x05_FED_0001;
const MAX_BACKOFF_MS: i64 = 10 * 60 * 1000;
/// events sent per share per tick before giving others a turn
const BATCH: usize = 100;

pub fn spawn(st: AppState) {
    tokio::spawn(async move {
        let mut last_sweep = 0i64;
        loop {
            if let Some(f) = get() {
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_secs(1)) => {}
                    _ = f.kick.notified() => {}
                }
            }
            if let Err(e) = tick(&st).await {
                tracing::error!("federation outbox: {e:#}");
            }
            if now_ms() - last_sweep > 10 * 60 * 1000 {
                last_sweep = now_ms();
                if let Err(e) = housekeeping(&st).await {
                    tracing::warn!("federation housekeeping: {e:#}");
                }
            }
        }
    });
}

#[derive(FromRow, Clone)]
struct OutRow {
    id: i64,
    event_id: String,
    remote_id: String,
    share_id: Option<String>,
    kind: String,
    object_id: Option<String>,
    payload: Value,
    attempts: i32,
    next_attempt_at: i64,
}

const OUT_COLS: &str = "id, event_id, remote_id, share_id, kind, object_id, payload, attempts, next_attempt_at";

async fn tick(st: &AppState) -> anyhow::Result<()> {
    // the transaction only holds the lock; work uses the pool
    let mut lock = st.db.begin().await?;
    let got: bool = sqlx::query_scalar("SELECT pg_try_advisory_xact_lock($1)").bind(LOCK_KEY).fetch_one(&mut *lock).await?;
    if !got {
        return Ok(());
    }
    end_orphaned_shares(st).await?;
    let heads: Vec<OutRow> = sqlx::query_as(&format!(
        "SELECT DISTINCT ON (remote_id, share_id) {OUT_COLS} FROM federation_outbox ORDER BY remote_id, share_id, id"
    ))
    .fetch_all(&st.db)
    .await?;
    let now = now_ms();
    let due = heads.into_iter().filter(|h| h.next_attempt_at <= now);
    join_all(due.map(|h| drain(st, h.remote_id, h.share_id))).await;
    lock.commit().await?;
    Ok(())
}

/// Send one group's events in order until it's empty, fails, or BATCH is hit.
async fn drain(st: &AppState, remote_id: String, share_id: Option<String>) {
    for _ in 0..BATCH {
        let row = match sqlx::query_as::<_, OutRow>(&format!(
            "SELECT {OUT_COLS} FROM federation_outbox WHERE remote_id = $1 AND share_id IS NOT DISTINCT FROM $2 ORDER BY id LIMIT 1"
        ))
        .bind(&remote_id)
        .bind(&share_id)
        .fetch_optional(&st.db)
        .await
        {
            Ok(Some(r)) if r.next_attempt_at <= now_ms() => r,
            Ok(_) => return,
            Err(e) => {
                tracing::error!("federation outbox read: {e}");
                return;
            }
        };
        match deliver(st, &row).await {
            Ok(Step::Done) => {
                let _ = sqlx::query("DELETE FROM federation_outbox WHERE id = $1").bind(row.id).execute(&st.db).await;
            }
            Ok(Step::Stop) => return,
            Err(e) => {
                let attempts = row.attempts + 1;
                let delay = backoff_ms(attempts);
                tracing::warn!(remote = %remote_id, kind = %row.kind, attempts, "federation delivery failed: {e:#}");
                let _ = sqlx::query("UPDATE federation_outbox SET attempts = $2, next_attempt_at = $3, last_error = $4 WHERE id = $1")
                    .bind(row.id)
                    .bind(attempts)
                    .bind(now_ms() + delay)
                    .bind(format!("{e:#}").chars().take(500).collect::<String>())
                    .execute(&st.db)
                    .await;
                return;
            }
        }
    }
}

/// 2s, 4s, 8s ... capped at 10 minutes, with up to 20% jitter.
pub fn backoff_ms(attempts: i32) -> i64 {
    use rand::Rng;
    let base = (1000i64 << attempts.clamp(1, 20)).min(MAX_BACKOFF_MS);
    base + rand::thread_rng().gen_range(0..=base / 5)
}

enum Step {
    /// delivered, or nothing to deliver: drop the row
    Done,
    /// the group was cleared (share/connection gone): stop draining it
    Stop,
}

async fn deliver(st: &AppState, row: &OutRow) -> anyhow::Result<Step> {
    let fed = get().ok_or_else(|| anyhow::anyhow!("federation off"))?;
    let Some(r) = inbound::remote(&st.db, &row.remote_id).await? else { return Ok(Step::Done) };
    if r.state != "active" {
        sqlx::query("DELETE FROM federation_outbox WHERE remote_id = $1").bind(&r.id).execute(&st.db).await?;
        return Ok(Step::Stop);
    }
    let Some(env) = envelope(st, row).await? else { return Ok(Step::Done) };
    let (status, reply) = fed.post(&r.endpoint, EVENTS_PATH, &r.server_id, &r.id, &env).await?;
    if status.is_success() {
        return Ok(Step::Done);
    }
    if status == StatusCode::GONE {
        // the remote no longer has this share (or connection): stop sending
        let why = reply["error"].as_str().unwrap_or("gone").to_string();
        let mut tx = st.db.begin().await?;
        match &row.share_id {
            Some(s) if why != "Disconnected" => super::admin::end_share(&mut tx, s, &format!("remote: {why}")).await?,
            _ => super::admin::end_connection(&mut tx, &r.id, &format!("remote: {why}")).await?,
        }
        tx.commit().await?;
        audit_at(&st.db, None, "federation.share_gone", json!({ "remoteId": r.id, "shareId": row.share_id, "reason": why }), Some(&r.workspace_id), None).await;
        st.hub.publish(&st.db, &r.workspace_id, &[], None).await;
        return Ok(Step::Stop);
    }
    anyhow::bail!("HTTP {status}: {}", reply["error"].as_str().unwrap_or(""))
}

#[derive(FromRow)]
struct ShareInfo {
    state: String,
    local_channel_id: Option<String>,
    override_reason: Option<String>,
    workspace_id: String,
}

/// The event as sent. Messages/reactions are read at send time (so a create
/// carries the latest text); None = nothing to send any more.
async fn envelope(st: &AppState, row: &OutRow) -> anyhow::Result<Option<Value>> {
    let fed = get().ok_or_else(|| anyhow::anyhow!("federation off"))?;
    let mut env = json!({ "v": 1, "eventId": row.event_id, "kind": row.kind, "share": row.share_id, "sentAt": now_ms() });
    let content = row.kind.starts_with("message.") || row.kind.starts_with("reaction.");
    if !content {
        env["data"] = row.payload.clone();
        return Ok(Some(env));
    }
    let Some(share_id) = &row.share_id else { return Ok(None) };
    let s: Option<ShareInfo> = sqlx::query_as("SELECT state, local_channel_id, override_reason, workspace_id FROM federation_shares WHERE id = $1")
        .bind(share_id)
        .fetch_optional(&st.db)
        .await?;
    let Some(s) = s.filter(|s| s.state == "active") else { return Ok(None) };
    let Some(channel) = &s.local_channel_id else { return Ok(None) };
    // re-check local policy at send time: a channel reclassified after it
    // was shared stops syncing
    if s.override_reason.is_none() {
        let label: Option<String> = sqlx::query_scalar("SELECT c.name FROM channels ch JOIN classifications c ON c.id = ch.classification_id WHERE ch.id = $1")
            .bind(channel)
            .fetch_optional(&st.db)
            .await?;
        if let Some(label) = label.filter(|l| classification_blocked(&fed.cfg.blocked, l)) {
            suspend(st, row, share_id, &s.workspace_id, &label).await?;
            return Ok(None);
        }
    }
    let object = row.object_id.clone().unwrap_or_default();
    // belt and braces for loop prevention: never send an object back to where it came from
    let origin: Option<String> = sqlx::query_scalar("SELECT remote_id FROM federation_objects WHERE object_id = $1")
        .bind(&object)
        .fetch_optional(&st.db)
        .await?;
    if origin.as_deref() == Some(row.remote_id.as_str()) {
        return Ok(None);
    }
    let data = match row.kind.as_str() {
        "message.create" => match message(st, &object, channel).await? {
            Some(m) => json!({ "message": m }),
            None => return Ok(None),
        },
        "message.update" => {
            let r: Option<(String, Option<i64>)> = sqlx::query_as("SELECT body, updated_at FROM messages WHERE id = $1")
                .bind(&object)
                .fetch_optional(&st.db)
                .await?;
            let Some((body, at)) = r else { return Ok(None) };
            json!({ "message": { "id": object, "body": body, "updatedAt": at } })
        }
        "reaction.add" => {
            let r: Option<(String, String, String)> = sqlx::query_as("SELECT message_id, value, member_id FROM reactions WHERE id = $1")
                .bind(&object)
                .fetch_optional(&st.db)
                .await?;
            let Some((msg, value, member)) = r else { return Ok(None) };
            json!({ "reaction": { "id": object, "messageId": msg, "value": value, "author": author(st, &member, None).await? } })
        }
        // deletes carry only the global id
        _ => json!({ "id": object }),
    };
    env["data"] = data;
    Ok(Some(env))
}

/// The share's channel became too sensitive to share: end it on both sides.
async fn suspend(st: &AppState, row: &OutRow, share: &str, ws: &str, label: &str) -> anyhow::Result<()> {
    let mut tx = st.db.begin().await?;
    super::admin::end_share(&mut tx, share, &format!("channel classified {label}")).await?;
    super::enqueue(&mut *tx, &row.remote_id, Some(share), "share.end", json!({ "reason": "classification" })).await?;
    tx.commit().await?;
    audit_at(&st.db, None, "federation.share_suspended", json!({ "shareId": share, "remoteId": row.remote_id, "classification": label }), Some(ws), None).await;
    st.hub.publish(&st.db, ws, &[], None).await;
    Ok(())
}

async fn message(st: &AppState, id: &str, channel: &str) -> anyhow::Result<Option<Value>> {
    type Row = (i64, String, Option<String>, String, Option<String>, Option<String>, Option<String>);
    let r: Option<Row> = sqlx::query_as(
        "SELECT created_at, body, image, member_id, parent_message_id, broadcast_of, app_name FROM messages WHERE id = $1 AND channel_id = $2",
    )
    .bind(id)
    .bind(channel)
    .fetch_optional(&st.db)
    .await?;
    let Some((created, body, image, member, parent, broadcast, app)) = r else { return Ok(None) };
    let file = match &image {
        Some(f) => sqlx::query_as::<_, (String, String, i64)>("SELECT name, content_type, size_bytes FROM files WHERE id = $1")
            .bind(f)
            .fetch_optional(&st.db)
            .await?
            .map(|(name, ct, size)| json!({ "id": f, "name": name, "contentType": ct, "size": size })),
        None => None,
    };
    Ok(Some(json!({
        "id": id, "createdAt": created, "body": body, "parentId": parent, "broadcastOf": broadcast,
        "author": author(st, &member, app.as_deref()).await?, "file": file,
    })))
}

/// Who wrote it, as the remote should show it. People who are themselves
/// remote here keep their own origin ("carol@Subsidiary", not "…@Us").
async fn author(st: &AppState, member: &str, app: Option<&str>) -> anyhow::Result<Value> {
    let fed = get().ok_or_else(|| anyhow::anyhow!("federation off"))?;
    let r: (String, Option<String>, Option<String>, Option<String>) = sqlx::query_as(
        "SELECT u.id, u.name, f.display_name, f.origin_name FROM members m JOIN users u ON u.id = m.user_id
           LEFT JOIN federation_users f ON f.user_id = u.id WHERE m.id = $1",
    )
    .bind(member)
    .fetch_one(&st.db)
    .await?;
    let (uid, name, remote_name, remote_origin) = r;
    Ok(match (app, remote_name, remote_origin) {
        // webhook posts show the app's name: one remote stand-in per app
        (Some(app), _, _) => json!({ "id": format!("{uid}_app_{}", &crypto::sha256_hex(app)[..12]), "name": app, "origin": fed.cfg.name }),
        (None, Some(n), Some(o)) => json!({ "id": uid, "name": n, "origin": o }),
        _ => json!({ "id": uid, "name": name.unwrap_or_default(), "origin": fed.cfg.name }),
    })
}

/// Shares whose local channel was deleted: end them and tell the remote.
async fn end_orphaned_shares(st: &AppState) -> anyhow::Result<()> {
    let rows: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT id, remote_id, workspace_id FROM federation_shares WHERE state IN ('active', 'pending') AND local_channel_id IS NULL",
    )
    .fetch_all(&st.db)
    .await?;
    for (share, remote, ws) in rows {
        let mut tx = st.db.begin().await?;
        super::admin::end_share(&mut tx, &share, "channel deleted").await?;
        super::enqueue(&mut *tx, &remote, Some(&share), "share.end", json!({ "reason": "channel deleted" })).await?;
        tx.commit().await?;
        audit_at(&st.db, None, "federation.share_ended", json!({ "shareId": share, "remoteId": remote, "reason": "channel deleted" }), Some(&ws), None).await;
    }
    Ok(())
}

/// Forget nonces past the replay window, old inbox ids, used/expired invites,
/// and origin records of messages/reactions that no longer exist.
async fn housekeeping(st: &AppState) -> anyhow::Result<()> {
    let now = now_ms();
    sqlx::query("DELETE FROM federation_nonces WHERE seen_at < $1").bind(now - 4 * crypto::MAX_SKEW_MS).execute(&st.db).await?;
    sqlx::query("DELETE FROM federation_inbox WHERE received_at < $1").bind(now - 30 * 24 * 3600 * 1000).execute(&st.db).await?;
    sqlx::query("DELETE FROM federation_invites WHERE expires_at < $1").bind(now - 7 * 24 * 3600 * 1000).execute(&st.db).await?;
    sqlx::query(
        "DELETE FROM federation_objects o WHERE o.object_id IN (
            SELECT x.object_id FROM federation_objects x
             WHERE (x.kind = 'message' AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.id = x.object_id))
                OR (x.kind = 'reaction' AND NOT EXISTS (SELECT 1 FROM reactions r WHERE r.id = x.object_id))
             LIMIT 5000)",
    )
    .execute(&st.db)
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_grows_and_caps() {
        let a = backoff_ms(1);
        assert!((2000..=2400).contains(&a));
        let b = backoff_ms(5);
        assert!((32_000..=38_400).contains(&b));
        let c = backoff_ms(50);
        assert!((MAX_BACKOFF_MS..=MAX_BACKOFF_MS + MAX_BACKOFF_MS / 5).contains(&c));
    }
}
