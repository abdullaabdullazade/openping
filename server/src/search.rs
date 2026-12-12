//! Optional OpenSearch backend for message search.
//!
//! OPENSEARCH_URL turns it on (plus OPENSEARCH_INDEX, OPENSEARCH_USERNAME,
//! OPENSEARCH_PASSWORD, OPENSEARCH_CA_FILE). Without it, search stays in
//! Postgres exactly as before.
//!
//! - Indexing: a trigger writes changed message ids to `search_outbox`
//!   (migration 0030); the cluster leader ships them with the bulk API and
//!   retries with backoff while OpenSearch is down. Requests never wait.
//! - Querying: OpenSearch only proposes candidate ids. The index is never
//!   trusted for access control: the query is restricted to the channels and
//!   DMs the member can see *now*, and the candidates are then re-checked by
//!   the same Postgres query (and ACL) as the plain search. Stale documents
//!   (deleted messages, channels someone left) therefore never leak.
//! - Fallback: if OpenSearch errors or times out, search uses Postgres and
//!   OpenSearch is skipped for 30 s so users don't wait on every query.
//! - Rebuild: `openping-server --reindex` (recreate the index, ship every
//!   message, exit) or the admin RPC `admin.searchReindex` (one workspace).

use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicI64, Ordering},
        OnceLock,
    },
    time::Duration,
};

use serde_json::{json, Value};
use sqlx::{FromRow, PgPool};

use crate::util::now_ms;

pub struct Search {
    url: String,
    index: String,
    user: Option<String>,
    pass: Option<String>,
    http: reqwest::Client,
}

static CFG: OnceLock<Option<Search>> = OnceLock::new();
/// OpenSearch is skipped until this time (ms) after a failure.
static DOWN_UNTIL: AtomicI64 = AtomicI64::new(0);

const BATCH: i64 = 500;
/// Candidates fetched from OpenSearch per query (Postgres then applies the
/// remaining filters and returns the newest 50).
const CANDIDATES: usize = 500;
const COOLDOWN_MS: i64 = 30_000;

fn get(k: &str) -> Option<String> {
    std::env::var(k).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

impl Search {
    fn from_env() -> anyhow::Result<Option<Self>> {
        let Some(url) = get("OPENSEARCH_URL") else { return Ok(None) };
        let mut b = reqwest::Client::builder().timeout(Duration::from_secs(10)).connect_timeout(Duration::from_secs(3));
        if let Some(ca) = get("OPENSEARCH_CA_FILE") {
            // the org's internal CA for a TLS-enabled cluster
            let pem = std::fs::read(&ca).map_err(|e| anyhow::anyhow!("OPENSEARCH_CA_FILE {ca}: {e}"))?;
            b = b.add_root_certificate(reqwest::Certificate::from_pem(&pem)?);
        }
        let index = get("OPENSEARCH_INDEX").unwrap_or_else(|| "openping-messages".into());
        anyhow::ensure!(valid_index(&index), "OPENSEARCH_INDEX must be lowercase letters, digits, - or _");
        Ok(Some(Search {
            url: url.trim_end_matches('/').to_string(),
            index,
            user: get("OPENSEARCH_USERNAME"),
            pass: get("OPENSEARCH_PASSWORD"),
            http: b.build()?,
        }))
    }

    fn req(&self, method: reqwest::Method, path: &str) -> reqwest::RequestBuilder {
        let r = self.http.request(method, format!("{}/{}{path}", self.url, self.index));
        match &self.user {
            Some(u) => r.basic_auth(u, self.pass.as_deref()),
            None => r,
        }
    }
}

/// Index names end up in URLs: allow a safe subset only.
fn valid_index(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 200
        && !s.starts_with(['-', '_'])
        && s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
}

fn cfg() -> Option<&'static Search> {
    CFG.get().and_then(|c| c.as_ref())
}

pub fn enabled() -> bool {
    cfg().is_some()
}

/// Read config, switch the outbox trigger on/off, create the index if missing.
/// OpenSearch being down at startup is not fatal: the indexer retries.
pub async fn init(db: &PgPool) -> anyhow::Result<()> {
    let s = Search::from_env()?;
    let on = s.is_some();
    let _ = CFG.set(s);
    // every node must share the same OPENSEARCH_URL setting (see README)
    sqlx::query("UPDATE search_state SET enabled = $1").bind(on).execute(db).await?;
    let Some(s) = cfg() else {
        sqlx::query("DELETE FROM search_outbox").execute(db).await?;
        return Ok(());
    };
    tracing::info!("message search via OpenSearch at {} index {}", s.url, s.index);
    match ensure_index(s).await {
        Ok(true) => {
            let n = enqueue_all(db, None).await?;
            tracing::info!("search: new index, queued {n} messages for indexing");
        }
        Ok(false) => {}
        Err(e) => tracing::warn!("search: OpenSearch not reachable at startup ({e}); will retry"),
    }
    Ok(())
}

fn mapping() -> Value {
    json!({
        "mappings": {
            "dynamic": "strict",
            "properties": {
                "workspace_id": { "type": "keyword" },
                "channel_id": { "type": "keyword" },
                "conversation_id": { "type": "keyword" },
                "member_id": { "type": "keyword" },
                "parent_message_id": { "type": "keyword" },
                "text": { "type": "text" },
                "created_at": { "type": "long" }
            }
        }
    })
}

/// Create the index if it doesn't exist. Ok(true) = created now.
async fn ensure_index(s: &Search) -> anyhow::Result<bool> {
    let head = s.req(reqwest::Method::HEAD, "").send().await?;
    if head.status().is_success() {
        return Ok(false);
    }
    anyhow::ensure!(head.status() == reqwest::StatusCode::NOT_FOUND, "HEAD index: {}", head.status());
    let r = s.req(reqwest::Method::PUT, "").json(&mapping()).send().await?;
    let status = r.status();
    let body: Value = r.json().await.unwrap_or_default();
    // another node created it at the same moment
    if body["error"]["type"] == "resource_already_exists_exception" {
        return Ok(false);
    }
    anyhow::ensure!(status.is_success(), "create index: {status} {body}");
    Ok(true)
}

/// Queue messages for (re)indexing: one workspace or everything.
pub async fn enqueue_all(db: &PgPool, workspace_id: Option<&str>) -> Result<u64, sqlx::Error> {
    let r = sqlx::query(
        "INSERT INTO search_outbox (message_id) SELECT id FROM messages WHERE $1::text IS NULL OR workspace_id = $1
         ON CONFLICT (message_id) DO UPDATE SET ver = nextval('search_outbox_ver'), attempts = 0, next_at = 0",
    )
    .bind(workspace_id)
    .execute(db)
    .await?;
    Ok(r.rows_affected())
}

/// CLI `--reindex`: drop and recreate the index, ship every message, return
/// how many were indexed.
pub async fn reindex_all(db: &PgPool) -> anyhow::Result<u64> {
    let s = cfg().ok_or_else(|| anyhow::anyhow!("OPENSEARCH_URL is not set"))?;
    let r = s.req(reqwest::Method::DELETE, "").send().await?;
    anyhow::ensure!(r.status().is_success() || r.status() == reqwest::StatusCode::NOT_FOUND, "delete index: {}", r.status());
    ensure_index(s).await?;
    enqueue_all(db, None).await?;
    let mut total = 0u64;
    loop {
        let (done, left) = drain_once(db, s).await?;
        total += done;
        if left == 0 {
            break;
        }
        if done == 0 {
            anyhow::bail!("OpenSearch rejected documents; {left} still queued (see log)");
        }
    }
    Ok(total)
}

/// Background indexer: runs on the cluster leader only.
pub fn spawn_indexer(db: PgPool) {
    let Some(s) = cfg() else { return };
    tokio::spawn(async move {
        let mut index_ready = false;
        loop {
            if !crate::cluster::is_leader("search-indexer").await {
                tokio::time::sleep(Duration::from_secs(10)).await;
                continue;
            }
            if !index_ready {
                match ensure_index(s).await {
                    Ok(created) => {
                        index_ready = true;
                        if created {
                            let _ = enqueue_all(&db, None).await;
                        }
                    }
                    Err(e) => {
                        tracing::warn!("search: index not ready: {e}");
                        tokio::time::sleep(Duration::from_secs(15)).await;
                        continue;
                    }
                }
            }
            match drain_once(&db, s).await {
                // more waiting: go again right away
                Ok((n, left)) if n > 0 && left > 0 => continue,
                Ok(_) => {}
                Err(e) => tracing::warn!("search indexer: {e}"),
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
    });
}

#[derive(FromRow)]
struct Job {
    message_id: String,
    ver: i64,
    attempts: i32,
}

#[derive(FromRow)]
struct Doc {
    id: String,
    workspace_id: String,
    channel_id: Option<String>,
    conversation_id: Option<String>,
    member_id: String,
    parent_message_id: Option<String>,
    text: String,
    created_at: i64,
}

/// Ship one batch of due outbox rows. Returns (shipped, still queued).
async fn drain_once(db: &PgPool, s: &Search) -> anyhow::Result<(u64, i64)> {
    let now = now_ms();
    let jobs: Vec<Job> = sqlx::query_as(
        "SELECT message_id, ver, attempts FROM search_outbox WHERE next_at <= $1 ORDER BY next_at, ver LIMIT $2",
    )
    .bind(now)
    .bind(BATCH)
    .fetch_all(db)
    .await?;
    if jobs.is_empty() {
        return Ok((0, 0));
    }
    let ids: Vec<String> = jobs.iter().map(|j| j.message_id.clone()).collect();
    // current state decides: still there -> index it, gone -> delete it
    let docs: Vec<Doc> = sqlx::query_as(
        "SELECT m.id, m.workspace_id, coalesce(m.channel_id, root.channel_id) AS channel_id,
                coalesce(m.conversation_id, root.conversation_id) AS conversation_id,
                m.member_id, m.parent_message_id, m.text, m.created_at
           FROM messages m LEFT JOIN messages root ON root.id = m.parent_message_id
          WHERE m.id = ANY($1)",
    )
    .bind(&ids)
    .fetch_all(db)
    .await?;
    let docs: HashMap<&str, &Doc> = docs.iter().map(|d| (d.id.as_str(), d)).collect();
    let body = bulk_body(&s.index, &ids, &docs);
    let failed: Vec<String> = match send_bulk(s, body).await {
        Ok(f) => f,
        Err(e) => {
            tracing::warn!("search: bulk request failed: {e}");
            ids.clone()
        }
    };
    let mut shipped = 0u64;
    for j in &jobs {
        if failed.contains(&j.message_id) {
            let backoff = backoff_ms(j.attempts);
            sqlx::query("UPDATE search_outbox SET attempts = attempts + 1, next_at = $3 WHERE message_id = $1 AND ver = $2")
                .bind(&j.message_id).bind(j.ver).bind(now + backoff)
                .execute(db).await?;
        } else {
            // only the version we shipped: a newer edit stays queued
            sqlx::query("DELETE FROM search_outbox WHERE message_id = $1 AND ver = $2")
                .bind(&j.message_id).bind(j.ver)
                .execute(db).await?;
            shipped += 1;
        }
    }
    let left: i64 = sqlx::query_scalar("SELECT count(*) FROM search_outbox WHERE next_at <= $1").bind(now_ms()).fetch_one(db).await?;
    Ok((shipped, left))
}

/// 2 s, 4 s, ... capped at 5 minutes; retried forever.
fn backoff_ms(attempts: i32) -> i64 {
    (2_000i64 << attempts.clamp(0, 20)).min(300_000)
}

fn bulk_body(index: &str, ids: &[String], docs: &HashMap<&str, &Doc>) -> String {
    let mut out = String::new();
    for id in ids {
        match docs.get(id.as_str()) {
            Some(d) => {
                out.push_str(&json!({ "index": { "_index": index, "_id": id } }).to_string());
                out.push('\n');
                out.push_str(
                    &json!({
                        "workspace_id": d.workspace_id, "channel_id": d.channel_id, "conversation_id": d.conversation_id,
                        "member_id": d.member_id, "parent_message_id": d.parent_message_id,
                        "text": d.text, "created_at": d.created_at,
                    })
                    .to_string(),
                );
            }
            None => out.push_str(&json!({ "delete": { "_index": index, "_id": id } }).to_string()),
        }
        out.push('\n');
    }
    out
}

/// POST _bulk; returns the ids OpenSearch did not accept.
async fn send_bulk(s: &Search, body: String) -> anyhow::Result<Vec<String>> {
    let r = s
        .req(reqwest::Method::POST, "/_bulk")
        .header("content-type", "application/x-ndjson")
        .body(body)
        .send()
        .await?;
    let status = r.status();
    anyhow::ensure!(status.is_success(), "bulk: HTTP {status}");
    let v: Value = r.json().await?;
    Ok(bulk_failures(&v))
}

fn bulk_failures(v: &Value) -> Vec<String> {
    let mut failed = vec![];
    for item in v["items"].as_array().into_iter().flatten() {
        let Some((op, res)) = item.as_object().and_then(|o| o.iter().next()) else { continue };
        let status = res["status"].as_u64().unwrap_or(500);
        // deleting a document that was never indexed is fine
        let ok = (200..300).contains(&status) || (op == "delete" && status == 404);
        if !ok {
            tracing::warn!("search: {op} {} rejected: {}", res["_id"], res["error"]);
            if let Some(id) = res["_id"].as_str() {
                failed.push(id.to_string());
            }
        }
    }
    failed
}

/// What the caller wants found; filters mirror the Postgres search.
pub struct Query<'a> {
    pub workspace_id: &'a str,
    pub member_id: &'a str,
    pub term: &'a str,
    pub in_channel: Option<&'a str>,
    pub from: Option<&'a str>,
    pub from_me: bool,
    pub before: Option<i64>,
    pub after: Option<i64>,
}

pub struct Hits {
    pub ids: Vec<String>,
    /// HTML-escaped snippets with <mark>…</mark> around matches
    pub highlights: HashMap<String, Vec<String>>,
}

/// Ask OpenSearch for candidates. None = not configured or not reachable:
/// the caller searches Postgres instead.
pub async fn query(db: &PgPool, q: &Query<'_>) -> Option<Hits> {
    let s = cfg()?;
    if now_ms() < DOWN_UNTIL.load(Ordering::Relaxed) {
        return None;
    }
    match run_query(db, s, q).await {
        Ok(h) => Some(h),
        Err(e) => {
            tracing::warn!("search: OpenSearch failed, using Postgres for {}s: {e}", COOLDOWN_MS / 1000);
            DOWN_UNTIL.store(now_ms() + COOLDOWN_MS, Ordering::Relaxed);
            None
        }
    }
}

async fn run_query(db: &PgPool, s: &Search, q: &Query<'_>) -> anyhow::Result<Hits> {
    let empty = || Hits { ids: vec![], highlights: HashMap::new() };
    // Access control comes from Postgres, evaluated now.
    let channels: Vec<(String, String)> = sqlx::query_as(&format!(
        "SELECT ch.id, lower(ch.name) FROM channels ch WHERE ch.workspace_id = $1 AND {}",
        crate::rpc::visible_channel_sql("$2")
    ))
    .bind(q.workspace_id)
    .bind(q.member_id)
    .fetch_all(db)
    .await?;
    let mut channel_ids: Vec<&str> = channels.iter().map(|(id, _)| id.as_str()).collect();
    let mut conversation_ids: Vec<String> =
        sqlx::query_scalar("SELECT id FROM conversations WHERE workspace_id = $1 AND $2 IN (member_one_id, member_two_id)")
            .bind(q.workspace_id)
            .bind(q.member_id)
            .fetch_all(db)
            .await?;
    if let Some(name) = q.in_channel {
        channel_ids = channels.iter().filter(|(_, n)| n == name).map(|(id, _)| id.as_str()).collect();
        conversation_ids.clear();
    }
    let authors: Option<Vec<String>> = if q.from_me {
        Some(vec![q.member_id.to_string()])
    } else if let Some(f) = q.from {
        Some(
            sqlx::query_scalar(
                "SELECT fm.id FROM members fm JOIN users fu ON fu.id = fm.user_id
                  WHERE fm.workspace_id = $1 AND (lower(coalesce(fu.name, '')) LIKE $2 || '%'
                    OR lower(coalesce(fu.name, '')) LIKE '% ' || $2 || '%' OR lower(fu.email) LIKE $2 || '%')",
            )
            .bind(q.workspace_id)
            .bind(f)
            .fetch_all(db)
            .await?,
        )
    } else {
        None
    };
    if (channel_ids.is_empty() && conversation_ids.is_empty()) || authors.as_ref().is_some_and(|a| a.is_empty()) {
        return Ok(empty());
    }
    let body = search_body(q, &channel_ids, &conversation_ids, authors.as_deref());
    let r = s.req(reqwest::Method::POST, "/_search").timeout(Duration::from_secs(3)).json(&body).send().await?;
    let status = r.status();
    anyhow::ensure!(status.is_success(), "search: HTTP {status}");
    let v: Value = r.json().await?;
    Ok(parse_hits(&v))
}

fn search_body(q: &Query<'_>, channels: &[&str], conversations: &[String], authors: Option<&[String]>) -> Value {
    let mut filter = vec![
        json!({ "term": { "workspace_id": q.workspace_id } }),
        json!({ "bool": { "should": [
            { "terms": { "channel_id": channels } },
            { "terms": { "conversation_id": conversations } }
        ], "minimum_should_match": 1 } }),
    ];
    if let Some(a) = authors {
        filter.push(json!({ "terms": { "member_id": a } }));
    }
    let mut range = serde_json::Map::new();
    if let Some(b) = q.before {
        range.insert("lt".into(), json!(b));
    }
    if let Some(a) = q.after {
        range.insert("gte".into(), json!(a));
    }
    if !range.is_empty() {
        filter.push(json!({ "range": { "created_at": range } }));
    }
    json!({
        "size": CANDIDATES,
        "_source": false,
        "track_total_hits": false,
        "sort": [{ "created_at": "desc" }],
        "query": { "bool": {
            // every word must match; the last one may be a prefix ("quarte" finds "quarterly")
            "must": [{ "multi_match": { "query": q.term, "type": "bool_prefix", "fields": ["text"], "operator": "and" } }],
            "filter": filter
        } },
        "highlight": {
            "encoder": "html",
            "pre_tags": ["<mark>"], "post_tags": ["</mark>"],
            "fields": { "text": { "number_of_fragments": 2, "fragment_size": 160 } }
        }
    })
}

fn parse_hits(v: &Value) -> Hits {
    let mut ids = vec![];
    let mut highlights = HashMap::new();
    for h in v["hits"]["hits"].as_array().into_iter().flatten() {
        let Some(id) = h["_id"].as_str() else { continue };
        ids.push(id.to_string());
        if let Some(frags) = h["highlight"]["text"].as_array() {
            highlights.insert(id.to_string(), frags.iter().filter_map(|f| f.as_str().map(String::from)).collect());
        }
    }
    Hits { ids, highlights }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn index_names() {
        assert!(valid_index("openping-messages"));
        assert!(valid_index("os_v2"));
        assert!(!valid_index("Messages"));
        assert!(!valid_index("a/../b"));
        assert!(!valid_index("-x"));
        assert!(!valid_index(""));
    }

    #[test]
    fn backoff_grows_and_caps() {
        assert_eq!(backoff_ms(0), 2_000);
        assert_eq!(backoff_ms(1), 4_000);
        assert_eq!(backoff_ms(50), 300_000);
    }

    #[test]
    fn bulk_index_and_delete() {
        let d = Doc {
            id: "m1".into(), workspace_id: "w".into(), channel_id: Some("c".into()), conversation_id: None,
            member_id: "mb".into(), parent_message_id: None, text: "hi\n\"there\"".into(), created_at: 5,
        };
        let docs: HashMap<&str, &Doc> = [("m1", &d)].into_iter().collect();
        let body = bulk_body("idx", &["m1".into(), "gone".into()], &docs);
        let lines: Vec<Value> = body.lines().map(|l| serde_json::from_str(l).unwrap()).collect();
        assert_eq!(lines.len(), 3);
        assert_eq!(lines[0]["index"]["_id"], "m1");
        assert_eq!(lines[1]["text"], "hi\n\"there\"");
        assert_eq!(lines[2]["delete"]["_id"], "gone");
        assert!(body.ends_with('\n'));
    }

    #[test]
    fn bulk_failures_ignore_missing_deletes() {
        let v = json!({ "items": [
            { "index": { "_id": "a", "status": 201 } },
            { "delete": { "_id": "b", "status": 404 } },
            { "index": { "_id": "c", "status": 429, "error": { "type": "es_rejected_execution_exception" } } },
            { "delete": { "_id": "d", "status": 503 } }
        ] });
        assert_eq!(bulk_failures(&v), vec!["c".to_string(), "d".to_string()]);
    }

    #[test]
    fn query_is_scoped_to_allowed_targets() {
        let q = Query {
            workspace_id: "w", member_id: "me", term: "budget", in_channel: None, from: None, from_me: false,
            before: Some(10), after: None,
        };
        let b = search_body(&q, &["c1"], &["d1".to_string()], None);
        let f = &b["query"]["bool"]["filter"];
        assert_eq!(f[0]["term"]["workspace_id"], "w");
        assert_eq!(f[1]["bool"]["should"][0]["terms"]["channel_id"][0], "c1");
        assert_eq!(f[1]["bool"]["should"][1]["terms"]["conversation_id"][0], "d1");
        assert_eq!(f[1]["bool"]["minimum_should_match"], 1);
        assert_eq!(f[2]["range"]["created_at"]["lt"], 10);
        assert_eq!(b["highlight"]["encoder"], "html");
    }

    #[test]
    fn hits_and_highlights() {
        let v = json!({ "hits": { "hits": [
            { "_id": "a", "highlight": { "text": ["the <mark>budget</mark>"] } },
            { "_id": "b" }
        ] } });
        let h = parse_hits(&v);
        assert_eq!(h.ids, vec!["a", "b"]);
        assert_eq!(h.highlights["a"], vec!["the <mark>budget</mark>"]);
        assert!(!h.highlights.contains_key("b"));
    }
}
