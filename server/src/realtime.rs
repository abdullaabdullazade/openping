//! Realtime: browsers hold a WebSocket; after any change the server tells
//! affected users to refetch ("invalidate"). Fan-out goes through a bus —
//! Postgres LISTEN/NOTIFY by default, or Redis pub/sub (REALTIME_REDIS_URL) —
//! so several server instances can run behind a load balancer (see
//! cluster.rs; presence and huddles live in Postgres, not in memory).
//!
//! Two kinds of "invalidate":
//! - workspace-wide (`publish`): every member refetches every live query.
//!   Used for anything rare (settings, channel list, membership...).
//! - scoped (`publish_change`): hot paths (messages, reactions, pins). Each
//!   part names who hears it (a channel's members, everyone who may read a
//!   public channel, a DM's two people, specific users) and which queries
//!   they refetch (`only`), plus where it happened (`scope`): clients refetch
//!   a named query only when its args point at the same channel / DM /
//!   thread / message, or at no place in particular (see remote.ts).
//!   These carry no content, only "refetch".
//! - deltas: a part may also carry small facts (`Delta`: "a message from
//!   someone else at T in channel X, mentioning you or not", "you read X up
//!   to T", "X's last activity is T") that clients apply to their cached
//!   `unread.get` / `channels.get` instead of refetching them on every
//!   message. Only connections that asked for them (`caps=delta` on the
//!   socket URL) get deltas; the queries a delta replaces stay named in
//!   `only`, so older nodes and older clients keep refetching as before
//!   (rolling upgrades need no ordering). No content: ids, times and a
//!   per-recipient "mentioned" flag, only to users the part reaches anyway.
//! - facts (`Part::with_facts`, `caps=facts`): the new value itself, as the
//!   query would answer it: a new top-level message to the channel's members,
//!   who came online (collected for a second), a changed name / photo /
//!   status, a new colleague. These DO carry content, so: only to people the
//!   query would answer the same (never people facts to guests), and not at
//!   all in a workspace that asks for more than membership (IP allowlist,
//!   2FA, terms); there everyone refetches. They pass through the bus, so
//!   Redis needs the same protection as the database.
//!
//! Recipient lists come from a per-node cache of workspace / channel members.
//! Every membership change ends with a workspace-wide `publish` or a change
//! marked `members_changed`, and that event clears the workspace from the
//! cache on every node (plus a TTL, and a full clear after any bus gap), so
//! lists can't stay stale.

mod redis;

use std::{
    collections::{BTreeSet, HashMap, HashSet},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

use axum::{
    extract::{
        ws::{Message, Utf8Bytes, WebSocket},
        Query, State, WebSocketUpgrade,
    },
    http::HeaderMap,
    response::Response,
};
use futures::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{postgres::PgListener, PgPool};
use tokio::sync::{mpsc, RwLock};

use crate::{
    auth,
    error::ApiError,
    util::{new_id, now_ms},
    AppState,
};

const CHANNEL: &str = "openping_events";
/// NOTIFY payload limit is 8000 bytes; leave headroom.
const NOTIFY_MAX: usize = 7_500;
/// How often each node pings its own listener through the bus.
const LISTENER_PING: Duration = Duration::from_secs(20);
/// Member lists are re-read at least this often, even without a membership event.
const CACHE_TTL: Duration = Duration::from_secs(60);
/// Entries kept per map before the map is simply emptied (bounded memory).
const CACHE_MAX: usize = 20_000;

/// Per user: (connection id, applies deltas, sender).
type Conns = HashMap<String, Vec<(u64, bool, mpsc::UnboundedSender<Utf8Bytes>)>>;

/// How long presence changes are collected before they go out together.
const PRESENCE_BATCH: Duration = Duration::from_secs(1);

/// Deltas are on unless REALTIME_DELTAS=0 (then every connection gets the
/// plain refetch events, as before deltas existed).
fn deltas_enabled() -> bool {
    static ON: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *ON.get_or_init(|| !matches!(std::env::var("REALTIME_DELTAS").as_deref().map(str::trim), Ok("0" | "false" | "off")))
}

// ---- scoped events ------------------------------------------------------------

/// Where a change happened.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Scope {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
    /// root message of the thread it happened in (or of the thread it starts)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
}

/// Who hears one part of a change (resolved on each node, from its cache).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum To {
    /// every member of the change's workspace
    Workspace,
    /// the members of a channel
    Channel(String),
    /// everyone who may open a public channel (all non-guest members of its
    /// workspace); nobody when the channel is private
    Readers(String),
    /// every member of the change's workspace but its guests
    NonGuests,
    Users(Vec<String>),
}

/// A fact a client applies to its cached queries (src/lib/backend/delta.ts).
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Delta {
    /// unread.get: a top-level message from someone else in a channel / DM
    /// the recipient is in; `mention`: it counts as a mention for them,
    /// exactly as unread.get counts it
    Message { target: String, id: String, at: i64, mention: bool },
    /// unread.get: the recipient read `target` up to `at`
    Read { target: String, at: i64 },
    /// channels.get: the channel's newest top-level message is at `at`
    Activity { channel_id: String, at: i64 },
    // ---- facts (`Part::with_facts`)
    /// messages.get: a new top-level message in a channel / DM, exactly as
    /// messages.get answers it
    Posted { target: String, id: String, at: i64, message: Obj },
    /// presence.get: members who came online / went offline
    Presence { on: Vec<String>, off: Vec<String> },
    /// any query: fields of a member and / or their user that changed
    Person { member_id: String, user_id: String, member: Obj, user: Obj },
    /// members.get and the lists built on it: someone joined the workspace;
    /// `channels`: (id, member count) of the channels they start in
    Joined { member: Obj, channels: Vec<(String, i64)> },
}

/// A JSON object inside a delta. Kept as text: a delta is cloned and compared
/// once per recipient.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Obj(Arc<str>);

impl Obj {
    pub fn new(v: &Value) -> Self {
        Self(v.to_string().into())
    }
    pub fn size(&self) -> usize {
        self.0.len()
    }
}
impl Serialize for Obj {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        serde_json::from_str::<Value>(&self.0).map_err(serde::ser::Error::custom)?.serialize(s)
    }
}
impl<'de> Deserialize<'de> for Obj {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        Value::deserialize(d).map(|v| Self::new(&v))
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct PartDelta {
    /// queries the items keep up to date for delta clients (they stay in
    /// the part's `only` for everyone else)
    pub covers: Vec<String>,
    pub items: Vec<Delta>,
    /// users the part reaches who get neither the items nor the covered
    /// queries (the author: their own message doesn't count for them)
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skip: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Part {
    pub to: To,
    /// queries to refetch (never empty: "everything" is `publish`); includes
    /// the queries `delta` covers, for clients without deltas and for nodes
    /// that predate them
    pub only: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delta: Option<PartDelta>,
    /// the same for the kinds of delta added later: nodes that don't know
    /// them skip this field and send plain refetches
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub facts: Option<PartDelta>,
}

impl Part {
    pub fn new(to: To, only: &[&str]) -> Self {
        Self { to, only: only.iter().map(|s| s.to_string()).collect(), delta: None, facts: None }
    }

    /// A part whose `covers` queries delta clients update from `items`
    /// (everyone else refetches them).
    pub fn with_delta(to: To, only: &[&str], covers: &[&str], items: Vec<Delta>, skip: Vec<String>) -> Self {
        let mut p = Self::new(to, only);
        for c in covers {
            if !p.only.iter().any(|o| o == c) {
                p.only.push(c.to_string());
            }
        }
        p.delta = Some(PartDelta { covers: covers.iter().map(|s| s.to_string()).collect(), items, skip });
        p
    }

    /// Carries what a query would answer, not just ids and times.
    fn has_content(&self) -> bool {
        self.facts.as_ref().is_some_and(|f| f.items.iter().any(|d| !matches!(d, Delta::Presence { .. })))
    }

    /// `with_delta` for `Posted`, `Presence`, `Person` and `Joined`.
    pub fn with_facts(to: To, covers: &[&str], item: Delta) -> Self {
        let mut p = Self::with_delta(to, &[], covers, vec![item], vec![]);
        p.facts = p.delta.take();
        p
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Change {
    pub ws: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<Scope>,
    pub parts: Vec<Part>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notify: Option<Value>,
    /// Nodes still on the previous version skip this change instead of
    /// refreshing the whole workspace (for frequent, low-stakes changes such
    /// as presence, where a full refresh during a rolling upgrade would storm).
    #[serde(skip)]
    pub quiet_on_old_nodes: bool,
    /// Queries in the author's hint that deltas reaching the author keep up
    /// to date: a delta client (socket open, node sends deltas) skips them.
    #[serde(skip)]
    pub author_covered: Vec<String>,
    /// Channel membership changed: every node drops the workspace's member
    /// lists before it works out who hears this (and later) changes.
    #[serde(rename = "membersChanged", default, skip_serializing_if = "std::ops::Not::not")]
    pub members_changed: bool,
    /// Users whose own access changed (joined, left, were added or removed):
    /// they refetch everything, on top of `parts`.
    #[serde(skip)]
    pub refresh_users: Vec<String>,
}

/// What shows who is in which huddle.
pub const HUDDLE_QUERIES: &[&str] = &["huddles.current", "huddles.get", "huddles.recording"];

impl Change {
    /// The whole workspace refetches just these queries.
    pub fn for_workspace(ws: &str, only: &[&str]) -> Self {
        Self { ws: ws.to_string(), parts: vec![Part::new(To::Workspace, only)], ..Default::default() }
    }

    /// Some people refetch just these queries.
    pub fn for_users(ws: &str, users: Vec<String>, only: &[&str]) -> Self {
        Self { ws: ws.to_string(), parts: vec![Part::new(To::Users(users), only)], ..Default::default() }
    }

    /// What the author's own client should refetch right away (sent back as
    /// a response header so it doesn't wait for the WebSocket): the union of
    /// every part's queries, with the same scope.
    pub fn hint(&self) -> Value {
        let only: BTreeSet<&str> = self.parts.iter().flat_map(|p| p.only.iter().map(String::as_str)).collect();
        let mut h = json!({ "scope": self.scope, "only": only });
        if !self.author_covered.is_empty() && deltas_enabled() {
            h["covered"] = json!(self.author_covered);
        }
        h
    }
}

/// The message a client gets: one per distinct set of queries.
fn invalidate_msg(ws: &str, scope: Option<&Scope>, only: Option<&BTreeSet<String>>) -> String {
    invalidate_delta_msg(ws, scope, only, &[])
}

/// Same, plus deltas to apply (delta connections only).
fn invalidate_delta_msg(ws: &str, scope: Option<&Scope>, only: Option<&BTreeSet<String>>, delta: &[Delta]) -> String {
    let mut m = json!({ "type": "invalidate", "workspaceId": ws });
    if let Some(s) = scope {
        m["scope"] = json!(s);
    }
    if let Some(o) = only {
        m["only"] = json!(o);
    }
    if !delta.is_empty() {
        m["delta"] = json!(delta);
    }
    m.to_string()
}

/// What one user gets from a change.
#[derive(Default, Debug, Clone, PartialEq, Eq, Hash)]
struct UserEvent {
    /// connections without deltas: every query any part names
    legacy: BTreeSet<String>,
    /// delta connections: the queries no delta covers for this user ...
    plain: BTreeSet<String>,
    /// ... and the deltas (one per message, mentioned if any part says so)
    delta: Vec<Delta>,
}

/// Per user: the union of what every part that reaches them names, grouped
/// so that users who get the same event share one serialization.
fn merge_parts(resolved: Vec<(&Part, Arc<Vec<String>>)>, local: &HashSet<String>) -> HashMap<UserEvent, Vec<String>> {
    let mut per_user: HashMap<&str, (UserEvent, BTreeSet<Delta>, HashSet<&str>)> = HashMap::new();
    for (part, users) in &resolved {
        for u in users.iter() {
            if !local.contains(u) {
                continue;
            }
            let (ev, items, covered) = per_user.entry(u.as_str()).or_default();
            ev.legacy.extend(part.only.iter().cloned());
            for d in [&part.delta, &part.facts].into_iter().flatten() {
                covered.extend(d.covers.iter().map(String::as_str));
                if !d.skip.contains(u) {
                    items.extend(d.items.iter().cloned());
                }
            }
        }
    }
    let mut groups: HashMap<UserEvent, Vec<String>> = HashMap::new();
    for (u, (mut ev, items, covered)) in per_user {
        // covered by one part = covered: the parts describe one change
        ev.plain = ev.legacy.iter().filter(|q| !covered.contains(q.as_str())).cloned().collect();
        ev.delta = normalize(items);
        groups.entry(ev).or_default().push(u.to_string());
    }
    groups
}

/// One `Message` per message id, mentioned if any copy says so.
fn normalize(items: BTreeSet<Delta>) -> Vec<Delta> {
    let mut out: Vec<Delta> = Vec::with_capacity(items.len());
    for d in items {
        if let Delta::Message { id, mention, .. } = &d {
            let same = out.iter_mut().find(|x| matches!(x, Delta::Message { id: i, .. } if i == id));
            if let Some(Delta::Message { mention: m, .. }) = same {
                *m |= *mention;
                continue;
            }
        }
        out.push(d);
    }
    out
}

// ---- member cache --------------------------------------------------------------

struct WsMembers {
    all: Arc<Vec<String>>,
    non_guests: Arc<Vec<String>>,
    /// Being a member isn't enough to read (IP allowlist, 2FA, terms): each
    /// query checks that, a socket doesn't, so it carries no content here.
    restricted: bool,
}

struct ChanInfo {
    ws: String,
    private: bool,
    users: Arc<Vec<String>>,
}

#[derive(Default)]
struct Cache {
    /// bumped by every clear: a lookup that started before a clear isn't stored
    gen: u64,
    ws: HashMap<String, (Instant, Arc<WsMembers>)>,
    ch: HashMap<String, (Instant, Arc<ChanInfo>)>,
    sessions: HashMap<String, (Instant, SessionLimits)>,
}

/// What auth.rs checks a session token against: (sessions valid after,
/// shortest session length of their workspaces); `None`: no active account.
pub type SessionLimits = Option<(i64, Option<i32>)>;

/// How long a node may reuse `SessionLimits` (SESSION_CACHE_SECS, 0 = never).
/// Revocations clear them on every node at once (`sessions_changed`); this
/// only bounds a revocation whose event got lost.
fn session_ttl() -> Duration {
    static TTL: std::sync::OnceLock<Duration> = std::sync::OnceLock::new();
    *TTL.get_or_init(|| {
        let secs = std::env::var("SESSION_CACHE_SECS").ok().and_then(|v| v.trim().parse().ok()).unwrap_or(5);
        Duration::from_secs(secs)
    })
}

fn fresh<T: Clone>(e: Option<&(Instant, T)>) -> Option<T> {
    e.filter(|(t, _)| t.elapsed() < CACHE_TTL).map(|(_, v)| v.clone())
}

// ---- bus -----------------------------------------------------------------------

enum Bus {
    Postgres,
    Redis { cfg: redis::Config, publisher: tokio::sync::Mutex<Option<redis::Conn>> },
}

#[derive(Clone)]
pub struct Hub {
    conns: Arc<RwLock<Conns>>,
    next: Arc<AtomicU64>,
    cache: Arc<Mutex<Cache>>,
    bus: Arc<Bus>,
    /// users whose presence changed since the last batch
    presence: Arc<Mutex<HashSet<String>>>,
}

impl Hub {
    /// Uses Redis as the cross-node bus when REALTIME_REDIS_URL is set
    /// (exits on a malformed URL), else Postgres LISTEN/NOTIFY.
    pub fn new() -> Self {
        let bus = match std::env::var("REALTIME_REDIS_URL").ok().filter(|v| !v.trim().is_empty()) {
            None => Bus::Postgres,
            Some(url) => match redis::Config::parse(url.trim()) {
                Ok(cfg) => {
                    tracing::info!("realtime bus: {}", cfg.display());
                    Bus::Redis { cfg, publisher: Default::default() }
                }
                Err(e) => {
                    eprintln!("invalid REALTIME_REDIS_URL: {e}");
                    std::process::exit(2);
                }
            },
        };
        Self::with_bus(bus)
    }

    fn with_bus(bus: Bus) -> Self {
        Self { conns: Default::default(), next: Arc::new(AtomicU64::new(1)), cache: Default::default(), bus: Arc::new(bus), presence: Default::default() }
    }

    /// (people online, open sockets) for /api/metrics
    pub async fn counts(&self) -> (usize, usize) {
        let c = self.conns.read().await;
        (c.len(), c.values().map(|v| v.len()).sum())
    }

    async fn register(&self, user: &str, deltas: bool) -> (u64, mpsc::UnboundedReceiver<Utf8Bytes>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        // first thing the client hears: what this node sends. Nodes from
        // before deltas send no hello, so the client keeps refetching.
        let caps: &[&str] = if deltas { &["delta", "facts"] } else { &[] };
        let _ = tx.send(json!({ "type": "hello", "caps": caps }).to_string().into());
        self.conns.write().await.entry(user.to_string()).or_default().push((id, deltas, tx));
        (id, rx)
    }

    async fn unregister(&self, user: &str, id: u64) {
        let mut c = self.conns.write().await;
        if let Some(v) = c.get_mut(user) {
            v.retain(|(i, _, _)| *i != id);
            if v.is_empty() {
                c.remove(user);
            }
        }
    }

    async fn send_local(&self, users: &[String], msg: &str) {
        let msg = Utf8Bytes::from(msg); // shared by every connection
        let c = self.conns.read().await;
        for u in users {
            if let Some(v) = c.get(u) {
                for (_, _, tx) in v {
                    let _ = tx.send(msg.clone());
                }
            }
        }
    }

    /// `delta_msg` to connections that apply deltas, `legacy` to the others
    /// (`None`: nothing for that kind of connection).
    async fn send_local_split(&self, users: &[String], legacy: Option<&str>, delta_msg: Option<&str>) {
        let (legacy, delta_msg) = (legacy.map(Utf8Bytes::from), delta_msg.map(Utf8Bytes::from));
        let c = self.conns.read().await;
        for u in users {
            if let Some(v) = c.get(u) {
                for (_, deltas, tx) in v {
                    if let Some(m) = if *deltas { &delta_msg } else { &legacy } {
                        let _ = tx.send(m.clone());
                    }
                }
            }
        }
    }

    /// Publish "workspace changed" to every instance: all members refetch
    /// everything. Also drops the workspace's member lists from every node's
    /// cache (membership changes go through here).
    pub async fn publish(&self, db: &PgPool, workspace_id: &str, extra_users: &[String], notify: Option<&Value>) {
        self.emit(db, json!({ "ws": workspace_id, "extra": extra_users, "notify": notify })).await;
    }

    /// Publish a scoped change (see the module docs).
    pub async fn publish_change(&self, db: &PgPool, change: &Change) {
        let mut ev = json!(change);
        if change.quiet_on_old_nodes {
            // the previous version handles `direct` first: to nobody
            ev["direct"] = json!({ "users": [], "event": null });
        } else {
            // the previous version reads `ws` and falls back to a full
            // workspace refresh (`extra` = everyone named directly)
            let direct: Vec<&String> = change.parts.iter().flat_map(|p| match &p.to { To::Users(u) => u.iter().collect(), _ => vec![] }).collect();
            ev["extra"] = json!(direct);
        }
        self.emit(db, ev).await;
    }

    /// Send one event to specific users on every instance (no refetch).
    pub async fn publish_direct(&self, db: &PgPool, users: &[String], event: Value) {
        if users.is_empty() {
            return;
        }
        self.emit(db, json!({ "direct": { "users": users, "event": event } })).await;
    }

    /// Like `publish_direct`, with another event for delta connections.
    /// Nodes from before deltas send `event` to every connection, so it must
    /// be complete on its own.
    pub async fn publish_direct_delta(&self, db: &PgPool, users: &[String], event: Value, delta_event: Value) {
        if users.is_empty() {
            return;
        }
        self.emit(db, json!({ "direct": { "users": users, "event": event, "delta": delta_event } })).await;
    }

    /// Deliver to this node's sockets right away, and tell the other nodes.
    /// The event carries our node id so our own listener skips it (no double
    /// delivery), and local users don't depend on the bus connection.
    async fn emit(&self, db: &PgPool, mut ev: Value) {
        ev["node"] = json!(crate::cluster::node_id());
        // before the spawned delivery below, so a scoped event published right
        // after a membership change can't be resolved from the old list
        if clears_members(&ev) {
            self.forget_workspace(ev["ws"].as_str().unwrap_or_default());
        }
        let (hub, db2, local) = (self.clone(), db.clone(), ev.clone());
        tokio::spawn(async move {
            if let Err(e) = hub.deliver(&db2, &local).await {
                tracing::error!("realtime local delivery failed: {e}");
            }
        });
        let payload = ev.to_string();
        if let Bus::Redis { .. } = &*self.bus {
            if let Err(e) = self.redis_publish(&payload).await {
                tracing::error!("realtime: redis publish failed: {e}");
            }
            return;
        }
        let payload = if payload.len() <= NOTIFY_MAX {
            payload
        } else {
            // NOTIFY payloads are capped at 8000 bytes: park the event in a table
            match sqlx::query_scalar::<_, i64>("INSERT INTO realtime_events (payload, created_at) VALUES ($1,$2) RETURNING id")
                .bind(&payload)
                .bind(now_ms())
                .fetch_one(db)
                .await
            {
                Ok(id) => json!({ "node": crate::cluster::node_id(), "ref": id }).to_string(),
                Err(e) => {
                    tracing::error!("realtime: storing large event failed: {e}");
                    return;
                }
            }
        };
        if let Err(e) = sqlx::query("SELECT pg_notify($1, $2)").bind(CHANNEL).bind(payload).execute(db).await {
            tracing::error!("pg_notify failed: {e}");
        }
    }

    /// PUBLISH on the shared connection, reconnecting once if it broke.
    async fn redis_publish(&self, payload: &str) -> anyhow::Result<()> {
        let Bus::Redis { cfg, publisher } = &*self.bus else { return Ok(()) };
        let mut guard = publisher.lock().await;
        for attempt in 0..2 {
            if guard.is_none() {
                *guard = Some(redis::Conn::connect(cfg).await?);
            }
            let conn = guard.as_mut().expect("connected above");
            match conn.cmd(&[b"PUBLISH", CHANNEL.as_bytes(), payload.as_bytes()]).await {
                Ok(redis::Value::Error(e)) => anyhow::bail!("redis: {e}"),
                Ok(_) => return Ok(()),
                Err(e) => {
                    *guard = None;
                    if attempt == 1 {
                        return Err(e);
                    }
                }
            }
        }
        Ok(())
    }

    /// Background task: receive events from other nodes and push to locally
    /// connected members. Reconnects forever; after any gap every local socket
    /// is told to refetch everything (events in the gap are lost) and the
    /// member cache is dropped (membership events may be among them).
    pub fn spawn_listener(&self, db: PgPool) {
        let (hub, db2) = (self.clone(), db.clone());
        tokio::spawn(async move {
            let mut first = true;
            loop {
                let res = match &*hub.bus {
                    Bus::Postgres => hub.listen_pg(&db, &mut first).await,
                    Bus::Redis { cfg, .. } => hub.listen_redis(&db, cfg, &mut first).await,
                };
                if let Err(e) = res {
                    tracing::error!("realtime listener error: {e}; reconnecting");
                }
                hub.forget_all();
                hub.send_all_local(&json!({ "type": "invalidate" }).to_string()).await;
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
        });
        // Liveness probe: a half-open TCP connection never errors, so we ping
        // ourselves through the bus and treat silence as a dead listener.
        let hub = self.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(LISTENER_PING);
            loop {
                tick.tick().await;
                let ping = json!({ "node": crate::cluster::node_id(), "ping": true }).to_string();
                match &*hub.bus {
                    Bus::Postgres => {
                        let _ = sqlx::query("SELECT pg_notify($1, $2)").bind(CHANNEL).bind(ping).execute(&db2).await;
                    }
                    Bus::Redis { .. } => {
                        if let Err(e) = hub.redis_publish(&ping).await {
                            tracing::warn!("realtime: redis ping failed: {e}");
                        }
                    }
                }
            }
        });
    }

    async fn send_all_local(&self, msg: &str) {
        let c = self.conns.read().await;
        for (_, _, tx) in c.values().flatten() {
            let _ = tx.send(msg.into());
        }
    }

    async fn listen_pg(&self, db: &PgPool, first: &mut bool) -> anyhow::Result<()> {
        // LISTEN needs a real session (DATABASE_DIRECT_URL behind PgBouncer)
        let mut l = PgListener::connect_with(&crate::db::direct_pool(db)).await?;
        l.listen(CHANNEL).await?;
        if !*first {
            tracing::info!("realtime listener reconnected");
        }
        *first = false;
        loop {
            let n = match tokio::time::timeout(LISTENER_PING * 3, l.try_recv()).await {
                Ok(Ok(Some(n))) => n,
                Ok(Ok(None)) => anyhow::bail!("connection lost"),
                Ok(Err(e)) => return Err(e.into()),
                Err(_) => anyhow::bail!("no ping for {}s", (LISTENER_PING * 3).as_secs()),
            };
            self.on_bus_payload(db, n.payload()).await?;
        }
    }

    async fn listen_redis(&self, db: &PgPool, cfg: &redis::Config, first: &mut bool) -> anyhow::Result<()> {
        let mut conn = redis::Conn::connect(cfg).await?;
        conn.send(&[b"SUBSCRIBE", CHANNEL.as_bytes()]).await?;
        // first reply confirms the subscription
        match tokio::time::timeout(Duration::from_secs(5), conn.read()).await {
            Ok(Ok(redis::Value::Array(Some(_)))) => {}
            Ok(Ok(other)) => anyhow::bail!("unexpected SUBSCRIBE reply: {other:?}"),
            Ok(Err(e)) => return Err(e),
            Err(_) => anyhow::bail!("SUBSCRIBE timed out"),
        }
        if !*first {
            tracing::info!("realtime listener reconnected");
        }
        *first = false;
        loop {
            let v = match tokio::time::timeout(LISTENER_PING * 3, conn.read()).await {
                Ok(v) => v?,
                Err(_) => anyhow::bail!("no ping for {}s", (LISTENER_PING * 3).as_secs()),
            };
            if let Some((_, payload)) = redis::as_message(v) {
                self.on_bus_payload(db, &payload).await?;
            }
        }
    }

    /// One event from the bus (any node, including our own pings).
    async fn on_bus_payload(&self, db: &PgPool, payload: &str) -> anyhow::Result<()> {
        let mut v: Value = serde_json::from_str(payload).unwrap_or_default();
        if v["node"].as_str() == Some(crate::cluster::node_id()) {
            return Ok(()); // our own event (already delivered) or our ping
        }
        if let Some(id) = v["ref"].as_i64() {
            let p: Option<String> = sqlx::query_scalar("SELECT payload FROM realtime_events WHERE id = $1")
                .bind(id)
                .fetch_optional(db)
                .await?;
            match p {
                Some(p) => v = serde_json::from_str(&p).unwrap_or_default(),
                None => return Ok(()), // already cleaned up: very late node
            }
        }
        if v.get("ping").is_some() {
            return Ok(());
        }
        if v.get("sessions").is_some() {
            self.forget_sessions();
            return Ok(());
        }
        if clears_members(&v) {
            self.forget_workspace(v["ws"].as_str().unwrap_or_default());
        }
        self.deliver(db, &v).await
    }

    /// Push one event (as published) to the matching local sockets.
    async fn deliver(&self, db: &PgPool, v: &Value) -> anyhow::Result<()> {
        if self.conns.read().await.is_empty() {
            return Ok(()); // nobody connected here: skip the member lookup
        }
        let ws = v["ws"].as_str().unwrap_or_default();
        if v.get("parts").is_none() {
            if let Some(d) = v.get("direct") {
                let users = strings(&d["users"]);
                let event = d["event"].to_string();
                match d.get("delta").filter(|x| x.is_object()) {
                    Some(alt) => self.send_local_split(&users, Some(&event), Some(&alt.to_string())).await,
                    None => self.send_local(&users, &event).await,
                }
                return Ok(());
            }
        }
        if v.get("parts").is_some() {
            match serde_json::from_value::<Change>(v.clone()) {
                Ok(change) => self.deliver_change(db, &change).await?,
                // unreadable: refresh everything rather than miss an update
                Err(e) => {
                    tracing::warn!("realtime: unreadable change ({e}); full refresh");
                    let users = self.recipients(db, ws, &To::Workspace).await?;
                    self.send_local(&users, &invalidate_msg(ws, None, None)).await;
                }
            }
        } else {
            let mut users: Vec<String> = self.recipients(db, ws, &To::Workspace).await?.to_vec();
            users.extend(strings(&v["extra"]));
            self.send_local(&users, &invalidate_msg(ws, None, None)).await;
        }
        let n = &v["notify"];
        if n["users"].is_array() {
            let msg = json!({ "type": "notify", "title": n["title"], "body": n["body"], "url": n["url"] }).to_string();
            self.send_local(&strings(&n["users"]), &msg).await;
        }
        Ok(())
    }

    async fn deliver_change(&self, db: &PgPool, change: &Change) -> anyhow::Result<()> {
        let local: HashSet<String> = self.conns.read().await.keys().cloned().collect();
        let mut parts = change.parts.clone();
        if parts.iter().any(Part::has_content) && self.ws_members(db, &change.ws).await?.restricted {
            // everyone refetches these queries instead (they stay in `only`)
            parts.iter_mut().filter(|p| p.has_content()).for_each(|p| p.facts = None);
        }
        let mut resolved = Vec::with_capacity(parts.len());
        for p in &parts {
            resolved.push((p, self.recipients(db, &change.ws, &p.to).await?));
        }
        let scope = change.scope.as_ref();
        for (ev, users) in merge_parts(resolved, &local) {
            let legacy = invalidate_msg(&change.ws, scope, Some(&ev.legacy));
            if ev.plain == ev.legacy && ev.delta.is_empty() {
                self.send_local(&users, &legacy).await;
                continue;
            }
            // nothing at all for a delta client: send nothing
            let delta = (!ev.plain.is_empty() || !ev.delta.is_empty())
                .then(|| invalidate_delta_msg(&change.ws, scope, Some(&ev.plain), &ev.delta));
            self.send_local_split(&users, Some(&legacy), delta.as_deref()).await;
        }
        Ok(())
    }

    /// User ids a part reaches (all of them, not just this node's).
    async fn recipients(&self, db: &PgPool, ws: &str, to: &To) -> anyhow::Result<Arc<Vec<String>>> {
        Ok(match to {
            To::Users(u) => Arc::new(u.clone()),
            To::Workspace => self.ws_members(db, ws).await?.all.clone(),
            To::NonGuests => self.ws_members(db, ws).await?.non_guests.clone(),
            To::Channel(ch) => match self.channel_info(db, ch).await? {
                Some(i) if i.ws == ws => i.users.clone(),
                _ => Arc::default(),
            },
            To::Readers(ch) => match self.channel_info(db, ch).await? {
                Some(i) if i.ws == ws && !i.private => self.ws_members(db, ws).await?.non_guests.clone(),
                Some(i) if i.ws == ws => i.users.clone(),
                _ => Arc::default(),
            },
        })
    }

    async fn ws_members(&self, db: &PgPool, ws: &str) -> anyhow::Result<Arc<WsMembers>> {
        let gen = {
            let c = self.cache.lock().expect("cache lock");
            if let Some(v) = fresh(c.ws.get(ws)) {
                return Ok(v);
            }
            c.gen
        };
        let rows: Vec<(String, String)> = sqlx::query_as("SELECT user_id, role FROM members WHERE workspace_id = $1")
            .bind(ws)
            .fetch_all(db)
            .await?;
        let restricted: Option<bool> = sqlx::query_scalar(
            "SELECT require_mfa OR terms_version <> 0 OR cardinality(ip_allowlist) > 0 FROM workspaces WHERE id = $1",
        )
        .bind(ws)
        .fetch_optional(db)
        .await?;
        let restricted = restricted.unwrap_or(true);
        let non_guests = rows.iter().filter(|(_, r)| r != "guest").map(|(u, _)| u.clone()).collect();
        let v = Arc::new(WsMembers { all: Arc::new(rows.into_iter().map(|(u, _)| u).collect()), non_guests: Arc::new(non_guests), restricted });
        let mut c = self.cache.lock().expect("cache lock");
        if c.gen == gen {
            if c.ws.len() >= CACHE_MAX {
                c.ws.clear();
            }
            c.ws.insert(ws.to_string(), (Instant::now(), v.clone()));
        }
        Ok(v)
    }

    async fn channel_info(&self, db: &PgPool, ch: &str) -> anyhow::Result<Option<Arc<ChanInfo>>> {
        let gen = {
            let c = self.cache.lock().expect("cache lock");
            if let Some(v) = fresh(c.ch.get(ch)) {
                return Ok(Some(v));
            }
            c.gen
        };
        let row: Option<(String, bool, Vec<String>)> = sqlx::query_as(
            r#"SELECT c.workspace_id, c.is_private,
                      coalesce(array_agg(m.user_id) FILTER (WHERE m.user_id IS NOT NULL), '{}')
               FROM channels c
               LEFT JOIN channel_members cm ON cm.channel_id = c.id
               LEFT JOIN members m ON m.id = cm.member_id
               WHERE c.id = $1 GROUP BY c.id"#,
        )
        .bind(ch)
        .fetch_optional(db)
        .await?;
        let Some((ws, private, users)) = row else { return Ok(None) };
        let v = Arc::new(ChanInfo { ws, private, users: Arc::new(users) });
        let mut c = self.cache.lock().expect("cache lock");
        if c.gen == gen {
            if c.ch.len() >= CACHE_MAX {
                c.ch.clear();
            }
            c.ch.insert(ch.to_string(), (Instant::now(), v.clone()));
        }
        Ok(Some(v))
    }

    /// Session limits of a user, from this node's cache or the database.
    pub async fn session_limits(&self, db: &PgPool, uid: &str) -> Result<SessionLimits, sqlx::Error> {
        let gen = {
            let c = self.cache.lock().expect("cache lock");
            if let Some((_, v)) = c.sessions.get(uid).filter(|(t, _)| t.elapsed() < session_ttl()) {
                return Ok(*v);
            }
            c.gen
        };
        let v: SessionLimits = sqlx::query_as(
            "SELECT u.sessions_valid_after,
                    (SELECT min(w.session_hours) FROM members m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = u.id)
               FROM users u WHERE u.id = $1 AND u.deactivated_at IS NULL",
        )
        .bind(uid)
        .fetch_optional(db)
        .await?;
        let mut c = self.cache.lock().expect("cache lock");
        if c.gen == gen {
            if c.sessions.len() >= CACHE_MAX {
                c.sessions.clear();
            }
            c.sessions.insert(uid.to_string(), (Instant::now(), v));
        }
        Ok(v)
    }

    /// Sessions were revoked or accounts (de)activated: every node re-reads
    /// them. Call after the change is committed. (Workspace-wide events clear
    /// them too: session length and membership changes go through `publish`.)
    pub async fn sessions_changed(&self, db: &PgPool) {
        self.forget_sessions();
        self.emit(db, json!({ "sessions": true, "direct": { "users": [], "event": null } })).await;
    }

    fn forget_sessions(&self) {
        let mut c = self.cache.lock().expect("cache lock");
        c.gen += 1;
        c.sessions.clear();
    }

    fn forget_workspace(&self, ws: &str) {
        let mut c = self.cache.lock().expect("cache lock");
        c.gen += 1;
        c.sessions.clear();
        c.ws.remove(ws);
        c.ch.retain(|_, (_, i)| i.ws != ws);
    }

    fn forget_all(&self) {
        let mut c = self.cache.lock().expect("cache lock");
        c.gen += 1;
        c.sessions.clear();
        c.ws.clear();
        c.ch.clear();
    }
}

/// May this event follow a membership change? A full "workspace changed"
/// (`publish`) may; a scoped change says so (`members_changed`).
fn clears_members(v: &Value) -> bool {
    v["ws"].is_string() && (v["membersChanged"] == true || (v.get("parts").is_none() && v.get("direct").is_none()))
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default()
}

#[derive(Deserialize)]
pub struct WsQuery {
    ticket: String,
    /// comma-separated client capabilities ("facts": applies every `Delta`;
    /// clients that only say "delta" know the first three and refetch)
    #[serde(default)]
    caps: Option<String>,
}

pub async fn ws_handler(
    State(st): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<WsQuery>,
    ws: WebSocketUpgrade,
) -> Result<Response, ApiError> {
    // Block cross-site WebSocket hijacking.
    let origin = headers.get("origin").and_then(|o| o.to_str().ok()).unwrap_or("");
    if !st.cfg.allowed_origins.iter().any(|o| o == origin) {
        return Err(ApiError::Forbidden("Origin not allowed".into()));
    }
    let Some((uid, session_iat)) = auth::verify_ws(&st, &q.ticket) else {
        return Err(ApiError::Unauthorized);
    };
    let deltas = deltas_enabled() && q.caps.as_deref().is_some_and(|c| c.split(',').any(|x| x.trim() == "facts"));
    Ok(ws.on_upgrade(move |socket| run(st, uid, session_iat, deltas, socket)))
}

pub const ONLINE_WINDOW_MS: i64 = 70_000;

async fn online(db: &PgPool, uid: &str) -> bool {
    sqlx::query_scalar::<_, i64>("SELECT count(*) FROM presence WHERE user_id = $1 AND last_seen > $2")
        .bind(uid)
        .bind(now_ms() - ONLINE_WINDOW_MS)
        .fetch_one(db)
        .await
        .map(|n| n > 0)
        .unwrap_or(false)
}

/// `uid` came online, went offline or set themselves away. Everyone who shares
/// a workspace with them hears it with the next batch: when a whole office
/// signs in, that is one small event a second instead of one per person.
pub fn presence_changed(st: &AppState, uid: &str) {
    let first = {
        let mut waiting = st.hub.presence.lock().expect("presence lock");
        waiting.insert(uid.to_string());
        waiting.len() == 1
    };
    if !first {
        return; // a batch is already on its way
    }
    let st = st.clone();
    tokio::spawn(async move {
        tokio::time::sleep(PRESENCE_BATCH).await;
        let users: Vec<String> = st.hub.presence.lock().expect("presence lock").drain().collect();
        if let Err(e) = publish_presence(&st, &users).await {
            tracing::error!("publishing presence failed: {e}");
        }
    });
}

async fn publish_presence(st: &AppState, users: &[String]) -> Result<(), sqlx::Error> {
    // the same rule as presence.get
    let rows: Vec<(String, String, bool)> = sqlx::query_as(
        "SELECT m.workspace_id, m.id, NOT m.away AND EXISTS (SELECT 1 FROM presence p WHERE p.user_id = m.user_id AND p.last_seen > $2)
           FROM members m WHERE m.user_id = ANY($1)",
    )
    .bind(users)
    .bind(now_ms() - ONLINE_WINDOW_MS)
    .fetch_all(&st.db)
    .await?;
    let mut by_ws: HashMap<String, (Vec<String>, Vec<String>)> = HashMap::new();
    for (ws, member, online) in rows {
        let (on, off) = by_ws.entry(ws).or_default();
        if online { on } else { off }.push(member);
    }
    for (ws, (on, off)) in by_ws {
        let part = Part::with_facts(To::Workspace, &["presence.get"], Delta::Presence { on, off });
        let change = Change { ws, parts: vec![part], quiet_on_old_nodes: true, ..Default::default() };
        st.hub.publish_change(&st.db, &change).await;
    }
    Ok(())
}

/// Insert or refresh this socket's presence row (upsert: housekeeping may
/// have removed it during a long database outage).
async fn touch_presence(db: &PgPool, conn: &str, uid: &str) {
    let _ = sqlx::query(
        "INSERT INTO presence (conn_id, user_id, last_seen, node_id) VALUES ($1,$2,$3,$4)
         ON CONFLICT (conn_id) DO UPDATE SET last_seen = EXCLUDED.last_seen",
    )
    .bind(conn).bind(uid).bind(now_ms()).bind(crate::cluster::node_id())
    .execute(db).await;
}

async fn run(st: AppState, uid: String, session_iat: i64, deltas: bool, socket: WebSocket) {
    let (id, mut rx) = st.hub.register(&uid, deltas).await;
    let conn = new_id();
    let was_online = online(&st.db, &uid).await;
    touch_presence(&st.db, &conn, &uid).await;
    if !was_online {
        presence_changed(&st, &uid);
    }
    let (mut sink, mut stream) = socket.split();
    let mut ping = tokio::time::interval(Duration::from_secs(25));
    let mut last_typing = 0i64;
    loop {
        tokio::select! {
            Some(msg) = rx.recv() => {
                if sink.send(Message::Text(msg)).await.is_err() { break; }
            }
            _ = ping.tick() => {
                // the socket ends with its session (signed out elsewhere,
                // deactivated, expired): it carries message previews
                if matches!(auth::session_alive(&st, &uid, session_iat).await, Ok(false)) {
                    let _ = sink.send(Message::Close(None)).await;
                    break;
                }
                if sink.send(Message::Ping(Vec::new().into())).await.is_err() { break; }
                touch_presence(&st.db, &conn, &uid).await;
            }
            incoming = stream.next() => match incoming {
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                // typing indicator, at most one event per 2s per connection
                Some(Ok(Message::Text(t))) if now_ms() - last_typing > 2000 => {
                    last_typing = now_ms();
                    if let Ok(v) = serde_json::from_str::<serde_json::Value>(&t) {
                        if v["type"] == "typing" {
                            typing(&st, &uid, &v).await;
                        }
                    }
                }
                _ => {}
            },
        }
    }
    st.hub.unregister(&uid, id).await;
    let _ = sqlx::query("DELETE FROM presence WHERE conn_id = $1").bind(&conn).execute(&st.db).await;
    if !online(&st.db, &uid).await {
        presence_changed(&st, &uid);
    }
    // Like Slack: closing the app drops you from your huddle. Wait a bit so a
    // reload / reconnect doesn't kick you out.
    let st2 = st.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(HUDDLE_GRACE_SECS)).await;
        drop_from_huddles_if_gone(&st2, &uid).await;
    });
}

const HUDDLE_GRACE_SECS: u64 = 20;

/// Every minute, drop huddle participants with no live connection on any
/// instance (covers crashed servers / killed clients that never said goodbye).
pub fn spawn_huddle_sweeper(st: AppState) {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(60));
        loop {
            tick.tick().await;
            if !crate::cluster::is_leader("huddle-sweeper").await {
                continue;
            }
            let gone: Vec<(String, String)> = match sqlx::query_as(
                "DELETE FROM huddle_participants p USING members m
                 WHERE p.member_id = m.id AND p.joined_at < $1
                   AND NOT EXISTS (SELECT 1 FROM presence pr WHERE pr.user_id = m.user_id AND pr.last_seen > $1)
                 RETURNING m.user_id, m.workspace_id",
            )
            .bind(now_ms() - ONLINE_WINDOW_MS)
            .fetch_all(&st.db)
            .await
            {
                Ok(v) => v,
                Err(e) => {
                    tracing::error!("huddle sweep failed: {e}");
                    continue;
                }
            };
            if gone.is_empty() {
                continue;
            }
            drop_empty_huddles(&st.db).await;
            let mut wss: Vec<String> = gone.into_iter().map(|(_, ws)| ws).collect();
            wss.sort();
            wss.dedup();
            for ws in wss {
                st.hub.publish_change(&st.db, &Change::for_workspace(&ws, HUDDLE_QUERIES)).await;
            }
        }
    });
}

/// Everything that creates or removes huddles holds this lock until it commits:
/// two people starting one at once must land in the same room, and an empty
/// one must not be removed while someone joins it.
pub async fn lock_huddles(conn: &mut sqlx::PgConnection) -> Result<(), sqlx::Error> {
    sqlx::query("SELECT pg_advisory_xact_lock($1)").bind(crate::cluster::lock_key("huddles")).execute(conn).await.map(|_| ())
}

async fn drop_empty_huddles(db: &PgPool) {
    let res: Result<(), sqlx::Error> = async {
        let mut tx = db.begin().await?;
        lock_huddles(&mut tx).await?;
        sqlx::query("DELETE FROM huddles h WHERE NOT EXISTS (SELECT 1 FROM huddle_participants p WHERE p.huddle_id = h.id)")
            .execute(&mut *tx)
            .await?;
        tx.commit().await
    }
    .await;
    if let Err(e) = res {
        tracing::error!("removing empty huddles failed: {e}");
    }
}

async fn drop_from_huddles_if_gone(st: &AppState, uid: &str) {
    let connected: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM presence WHERE user_id = $1 AND last_seen > $2)")
        .bind(uid)
        .bind(now_ms() - ONLINE_WINDOW_MS)
        .fetch_one(&st.db)
        .await
        .unwrap_or(true);
    if connected {
        return;
    }
    let left: Vec<String> = match sqlx::query_scalar(
        "DELETE FROM huddle_participants p USING members m
         WHERE p.member_id = m.id AND m.user_id = $1
         RETURNING m.workspace_id",
    )
    .bind(uid)
    .fetch_all(&st.db)
    .await
    {
        Ok(v) => v,
        Err(e) => {
            tracing::error!("huddle cleanup failed: {e}");
            return;
        }
    };
    if left.is_empty() {
        return;
    }
    drop_empty_huddles(&st.db).await;
    for ws in left {
        st.hub.publish_change(&st.db, &Change::for_workspace(&ws, HUDDLE_QUERIES)).await;
    }
}

/// Broadcast "X is typing" to the others who can see that channel / DM.
async fn typing(st: &AppState, uid: &str, v: &serde_json::Value) {
    let ws = v["workspaceId"].as_str().unwrap_or_default();
    let row: Option<(String, Option<String>)> = sqlx::query_as(
        "SELECT m.id, u.name FROM members m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = $1 AND m.user_id = $2",
    )
    .bind(ws).bind(uid).fetch_optional(&st.db).await.ok().flatten();
    let Some((member_id, name)) = row else { return };
    let channel = v["channelId"].as_str();
    let conv = v["conversationId"].as_str();
    let users: Vec<String> = if let Some(ch) = channel {
        sqlx::query_scalar(
            r#"SELECT m.user_id FROM channel_members cm JOIN members m ON m.id = cm.member_id
               JOIN channels c ON c.id = cm.channel_id
               WHERE c.id = $1 AND c.workspace_id = $2 AND m.user_id <> $3
                 AND EXISTS (SELECT 1 FROM channel_members me WHERE me.channel_id = c.id AND me.member_id = $4)"#,
        )
        .bind(ch).bind(ws).bind(uid).bind(&member_id).fetch_all(&st.db).await.unwrap_or_default()
    } else if let Some(cv) = conv {
        sqlx::query_scalar(
            r#"SELECT m.user_id FROM conversations c JOIN members m ON m.id IN (c.member_one_id, c.member_two_id)
               WHERE c.id = $1 AND c.workspace_id = $2 AND $3 IN (c.member_one_id, c.member_two_id) AND m.user_id <> $4"#,
        )
        .bind(cv).bind(ws).bind(&member_id).bind(uid).fetch_all(&st.db).await.unwrap_or_default()
    } else {
        return;
    };
    let event = json!({
        "type": "typing", "workspaceId": ws, "channelId": channel, "conversationId": conv,
        "parentMessageId": v["parentMessageId"].as_str(), "memberId": member_id, "name": name,
    });
    st.hub.publish_direct(&st.db, &users, event).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn set(xs: &[&str]) -> BTreeSet<String> {
        xs.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn change_wire_format() {
        let c = Change {
            ws: "w".into(),
            scope: Some(Scope { channel_id: Some("c1".into()), message_id: Some("m1".into()), ..Default::default() }),
            parts: vec![
                Part::new(To::Channel("c1".into()), &["messages.get", "unread.get"]),
                Part::new(To::Readers("c1".into()), &["messages.get"]),
                Part::new(To::Users(vec!["u9".into()]), &["activity.get"]),
                Part::new(To::Workspace, &["presence.get"]),
            ],
            ..Default::default()
        };
        let v = json!(c);
        assert_eq!(v["scope"], json!({ "channelId": "c1", "messageId": "m1" }));
        assert_eq!(v["parts"][0]["to"], json!({ "channel": "c1" }));
        assert_eq!(v["parts"][1]["to"], json!({ "readers": "c1" }));
        assert_eq!(v["parts"][2]["to"], json!({ "users": ["u9"] }));
        assert_eq!(v["parts"][3]["to"], json!("workspace"));
        assert!(v.get("notify").is_none() && v.get("quiet_on_old_nodes").is_none());
        let back: Change = serde_json::from_value(v.clone()).unwrap();
        assert_eq!(back, c);
        // the author's hint: union of every part's queries, same scope
        assert_eq!(c.hint(), json!({ "scope": { "channelId": "c1", "messageId": "m1" }, "only": ["activity.get", "messages.get", "presence.get", "unread.get"] }));
        // a scoped change is never mistaken for a full workspace refresh
        assert!(!clears_members(&v));
        assert!(clears_members(&json!({ "ws": "w", "extra": [] })));
        assert!(!clears_members(&json!({ "direct": { "users": [] } })));
        // unless it says it changed who is in a channel
        assert!(clears_members(&json!(Change { members_changed: true, ..c })));
    }

    #[test]
    fn merges_parts_per_local_user() {
        let members = Part::new(To::Channel("c".into()), &["messages.get", "unread.get"]);
        let readers = Part::new(To::Readers("c".into()), &["messages.get"]);
        let author = Part::new(To::Users(vec!["bob".into()]), &["activity.get"]);
        let local: HashSet<String> = ["ann", "bob", "cat", "dan"].iter().map(|s| s.to_string()).collect();
        let groups = merge_parts(
            vec![
                (&members, Arc::new(vec!["ann".into(), "bob".into(), "zed".into()])),
                (&readers, Arc::new(vec!["ann".into(), "bob".into(), "cat".into(), "zed".into()])),
                (&author, Arc::new(vec!["bob".into()])),
            ],
            &local,
        );
        let find = |u: &str| groups.iter().find(|(_, us)| us.iter().any(|x| x == u)).map(|(o, _)| o.legacy.clone());
        assert_eq!(find("ann"), Some(set(&["messages.get", "unread.get"])));
        assert_eq!(find("bob"), Some(set(&["activity.get", "messages.get", "unread.get"])));
        assert_eq!(find("cat"), Some(set(&["messages.get"]))); // reader, not a member: no unread refetch
        assert_eq!(find("dan"), None); // connected here but not affected
        assert_eq!(find("zed"), None); // affected but connected elsewhere
        // each user gets exactly one event
        assert_eq!(groups.values().map(|v| v.len()).sum::<usize>(), 3);
    }

    fn msg(id: &str, mention: bool) -> Delta {
        Delta::Message { target: "c".into(), id: id.into(), at: 5, mention }
    }

    #[test]
    fn delta_wire_format() {
        assert_eq!(json!(msg("m1", true)), json!({ "kind": "message", "target": "c", "id": "m1", "at": 5, "mention": true }));
        assert_eq!(json!(Delta::Read { target: "d".into(), at: 7 }), json!({ "kind": "read", "target": "d", "at": 7 }));
        assert_eq!(json!(Delta::Activity { channel_id: "c".into(), at: 9 }), json!({ "kind": "activity", "channelId": "c", "at": 9 }));
        // the covered queries stay in `only`, for old nodes and old clients
        let p = Part::with_delta(To::Channel("c".into()), &["messages.get"], &["unread.get"], vec![msg("m1", false)], vec!["ann".into()]);
        assert_eq!(p.only, vec!["messages.get", "unread.get"]);
        let v = json!(p);
        assert_eq!(v["delta"], json!({ "covers": ["unread.get"], "items": [msg("m1", false)], "skip": ["ann"] }));
        // what a node from before deltas reads: the same part, minus the delta
        #[derive(Deserialize)]
        struct OldPart {
            to: To,
            only: Vec<String>,
        }
        let old: OldPart = serde_json::from_value(v.clone()).unwrap();
        assert_eq!((old.to, old.only), (To::Channel("c".into()), vec!["messages.get".to_string(), "unread.get".to_string()]));
        assert_eq!(serde_json::from_value::<Part>(v).unwrap(), p);
        // the author's hint names what their own deltas cover
        let c = Change { ws: "w".into(), parts: vec![p], author_covered: vec!["unread.get".into()], ..Default::default() };
        assert_eq!(c.hint()["only"], json!(["messages.get", "unread.get"]));
        assert_eq!(c.hint()["covered"], json!(["unread.get"]));
    }

    #[test]
    fn merges_deltas_per_user() {
        let members = Part::new(To::Channel("c".into()), &["messages.get"]);
        let unread = Part::with_delta(To::Channel("c".into()), &[], &["unread.get"], vec![msg("m1", false)], vec!["ann".into()]);
        let named = Part::with_delta(To::Users(vec!["bob".into(), "ann".into()]), &[], &["unread.get"], vec![msg("m1", true)], vec!["ann".into()]);
        let read = Part::with_delta(To::Users(vec!["ann".into()]), &[], &["unread.get"], vec![Delta::Read { target: "c".into(), at: 6 }], vec![]);
        let local: HashSet<String> = ["ann", "bob", "cat"].iter().map(|s| s.to_string()).collect();
        let all = Arc::new(vec!["ann".to_string(), "bob".into(), "cat".into()]);
        let groups = merge_parts(
            vec![
                (&members, all.clone()),
                (&unread, all.clone()),
                (&named, Arc::new(vec!["bob".into(), "ann".into()])),
                (&read, Arc::new(vec!["ann".into()])),
            ],
            &local,
        );
        let find = |u: &str| groups.iter().find(|(_, us)| us.iter().any(|x| x == u)).map(|(e, _)| e.clone()).unwrap();
        // old clients: refetch as before
        for u in ["ann", "bob", "cat"] {
            assert_eq!(find(u).legacy, set(&["messages.get", "unread.get"]));
            assert_eq!(find(u).plain, set(&["messages.get"]), "covered queries are not refetched by delta clients");
        }
        // the author: no count for their own message, just the read
        assert_eq!(find("ann").delta, vec![Delta::Read { target: "c".into(), at: 6 }]);
        // mentioned: one message, flagged
        assert_eq!(find("bob").delta, vec![msg("m1", true)]);
        assert_eq!(find("cat").delta, vec![msg("m1", false)]);
        assert_eq!(groups.len(), 3);
    }

    #[test]
    fn facts_reach_new_clients_and_old_nodes_ignore_them() {
        let message = Obj::new(&json!({ "_id": "m1", "body": "hi" }));
        let posted = Delta::Posted { target: "c".into(), id: "m1".into(), at: 5, message };
        assert_eq!(json!(posted), json!({ "kind": "posted", "target": "c", "id": "m1", "at": 5, "message": { "_id": "m1", "body": "hi" } }));
        let person = Delta::Person { member_id: "a".into(), user_id: "u".into(), member: Obj::new(&json!({ "away": true })), user: Obj::new(&json!({})) };
        assert_eq!(json!(person), json!({ "kind": "person", "memberId": "a", "userId": "u", "member": { "away": true }, "user": {} }));
        // ann is a member (gets the message), bob only reads the public channel
        let members = Part::with_facts(To::Channel("c".into()), &["messages.get"], posted.clone());
        let readers = Part::new(To::Readers("c".into()), &["messages.get", "activity.get"]);
        let local: HashSet<String> = ["ann", "bob"].iter().map(|s| s.to_string()).collect();
        let groups = merge_parts(vec![(&members, Arc::new(vec!["ann".into()])), (&readers, Arc::new(vec!["ann".into(), "bob".into()]))], &local);
        let find = |u: &str| groups.iter().find(|(_, us)| us.iter().any(|x| x == u)).map(|(e, _)| e.clone()).unwrap();
        assert_eq!((find("ann").plain, find("ann").delta), (set(&["activity.get"]), vec![posted]));
        assert_eq!((find("bob").plain, find("bob").delta), (set(&["activity.get", "messages.get"]), vec![]));
        // a node that doesn't know facts sees a plain refetch
        let v = json!(members);
        assert_eq!(v["only"], json!(["messages.get"]));
        assert!(v.get("delta").is_none() && v["facts"].is_object());
        assert_eq!(serde_json::from_value::<Part>(v).unwrap(), members);
    }

    #[test]
    fn client_message_shape() {
        let d = [msg("m1", true)];
        let v: Value = serde_json::from_str(&invalidate_delta_msg("w", None, Some(&set(&[])), &d)).unwrap();
        assert_eq!(v, json!({ "type": "invalidate", "workspaceId": "w", "only": [], "delta": [msg("m1", true)] }));
        let s = Scope { conversation_id: Some("d1".into()), ..Default::default() };
        let v: Value = serde_json::from_str(&invalidate_msg("w", Some(&s), Some(&set(&["dms.list"])))).unwrap();
        assert_eq!(v, json!({ "type": "invalidate", "workspaceId": "w", "scope": { "conversationId": "d1" }, "only": ["dms.list"] }));
        let v: Value = serde_json::from_str(&invalidate_msg("w", None, None)).unwrap();
        assert_eq!(v, json!({ "type": "invalidate", "workspaceId": "w" })); // unscoped = refetch everything
    }

    #[test]
    fn cache_clears_and_generations() {
        let hub = Hub::with_bus(Bus::Postgres);
        let put = |ws: &str, ch: &str| {
            let mut c = hub.cache.lock().unwrap();
            c.ws.insert(ws.into(), (Instant::now(), Arc::new(WsMembers { all: Arc::default(), non_guests: Arc::default(), restricted: false })));
            c.ch.insert(ch.into(), (Instant::now(), Arc::new(ChanInfo { ws: ws.into(), private: false, users: Arc::default() })));
        };
        put("w1", "c1");
        put("w2", "c2");
        let gen = hub.cache.lock().unwrap().gen;
        hub.forget_workspace("w1");
        {
            let c = hub.cache.lock().unwrap();
            assert!(c.gen > gen, "a lookup started before the clear must not be stored");
            assert!(!c.ws.contains_key("w1") && !c.ch.contains_key("c1"));
            assert!(c.ws.contains_key("w2") && c.ch.contains_key("c2"));
        }
        hub.forget_all();
        let c = hub.cache.lock().unwrap();
        assert!(c.ws.is_empty() && c.ch.is_empty());
        // expired entries are not served
        let old = Instant::now().checked_sub(CACHE_TTL + Duration::from_secs(1));
        if let Some(old) = old {
            assert!(fresh(Some(&(old, 1))).is_none());
        }
        assert_eq!(fresh(Some(&(Instant::now(), 1))), Some(1));
    }
}
