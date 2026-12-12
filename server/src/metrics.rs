//! Prometheus metrics: GET /api/metrics with `Authorization: Bearer $METRICS_TOKEN`.
//! Off (404) unless METRICS_TOKEN is set. Counts only - never message content.

use axum::{
    extract::State,
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use std::fmt::Write;

use crate::{util::now_ms, AppState};

static STARTED: std::sync::OnceLock<i64> = std::sync::OnceLock::new();

pub fn mark_start() {
    STARTED.get_or_init(now_ms);
}

fn authorized(headers: &HeaderMap) -> bool {
    let Ok(want) = std::env::var("METRICS_TOKEN") else { return false };
    if want.len() < 16 {
        return false;
    }
    let got = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .unwrap_or("");
    // constant-time compare
    got.len() == want.len() && got.bytes().zip(want.bytes()).fold(0u8, |a, (x, y)| a | (x ^ y)) == 0
}

pub async fn metrics(State(st): State<AppState>, headers: HeaderMap) -> Response {
    if !authorized(&headers) {
        return StatusCode::NOT_FOUND.into_response();
    }
    let day_ago = now_ms() - 86_400_000;
    let db = &st.db;
    let q = |sql: &'static str| async move { sqlx::query_scalar::<_, i64>(sql).fetch_one(db).await.unwrap_or(-1) };
    let users = q("SELECT count(*) FROM users").await;
    let workspaces = q("SELECT count(*) FROM workspaces").await;
    let channels = q("SELECT count(*) FROM channels").await;
    let messages = q("SELECT count(*) FROM messages").await;
    let messages_24h: i64 = sqlx::query_scalar("SELECT count(*) FROM messages WHERE created_at > $1")
        .bind(day_ago)
        .fetch_one(&st.db)
        .await
        .unwrap_or(-1);
    let files_bytes = q("SELECT COALESCE(sum(size_bytes), 0)::bigint FROM files").await;
    let huddles = q("SELECT count(*) FROM huddles").await;
    let db_ok = sqlx::query("SELECT 1").execute(&st.db).await.is_ok();
    let (online, sockets) = st.hub.counts().await;
    // cluster-wide: presence rows from every node (people_online above is this node only)
    let online_all: i64 = sqlx::query_scalar("SELECT count(DISTINCT user_id) FROM presence WHERE last_seen > $1")
        .bind(now_ms() - crate::realtime::ONLINE_WINDOW_MS)
        .fetch_one(&st.db)
        .await
        .unwrap_or(-1);
    let nodes = crate::cluster::live_nodes(&st.db).await;
    let search_queue = q("SELECT count(*) FROM search_outbox").await;
    let uptime = (now_ms() - *STARTED.get().unwrap_or(&now_ms())) / 1000;

    let mut out = String::new();
    let mut g = |name: &str, help: &str, v: i64| {
        let _ = writeln!(out, "# HELP openping_{name} {help}\n# TYPE openping_{name} gauge\nopenping_{name} {v}");
    };
    g("up", "1 when the database answers", db_ok as i64);
    g("uptime_seconds", "Seconds since the server started", uptime);
    g("users", "Accounts", users);
    g("workspaces", "Workspaces", workspaces);
    g("channels", "Channels", channels);
    g("messages", "Messages stored", messages);
    g("messages_24h", "Messages sent in the last 24 hours", messages_24h);
    g("files_bytes", "Bytes of uploaded files", files_bytes);
    g("huddles_active", "Huddles in progress", huddles);
    g("people_online", "People with the app open", online as i64);
    g("websockets", "Open realtime connections", sockets as i64);
    g("cluster_people_online", "People with the app open, all nodes", online_all);
    g("cluster_nodes", "Server nodes with a recent heartbeat", nodes);
    g("search_index_queue", "Message changes waiting for OpenSearch", search_queue);
    g("db_pool_connections", "Database pool size", st.db.size() as i64);
    g("db_pool_idle", "Idle database connections", st.db.num_idle() as i64);
    ([(header::CONTENT_TYPE, "text/plain; version=0.0.4")], out).into_response()
}
