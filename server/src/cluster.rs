//! Several server nodes behind a load balancer, acting as one.
//!
//! - Every node has an id (`CLUSTER_NODE_ID`, or host-pid-random). Realtime
//!   events carry it so a node can skip its own events (see realtime.rs).
//! - Background jobs that must run once per cluster (retention, scheduler,
//!   huddle sweeper, search indexer, housekeeping) ask `is_leader(job)` before
//!   each run. Leadership is a Postgres session-level advisory lock held on a
//!   dedicated connection: if the node dies or loses the database, Postgres
//!   drops the lock and another node takes over on its next check.
//! - Nodes heartbeat into `cluster_nodes` (visible in /api/metrics).
//!
//! All of this is always on: with one node it simply holds every lock.

use std::{
    collections::HashSet,
    sync::{Mutex, OnceLock},
    time::Duration,
};

use sqlx::{postgres::PgConnection, Connection, PgPool};

use crate::util::now_ms;

struct State {
    pool: PgPool,
    /// dedicated session that owns our advisory locks (None = reconnect)
    conn: tokio::sync::Mutex<Option<PgConnection>>,
    held: Mutex<HashSet<i64>>,
}

static NODE_ID: OnceLock<String> = OnceLock::new();
static STATE: OnceLock<State> = OnceLock::new();

/// A node counts as alive while its heartbeat is newer than this.
pub const NODE_TTL_MS: i64 = 45_000;
const HEARTBEAT: Duration = Duration::from_secs(15);
/// Every DB round-trip on the lock connection is bounded, so a hung
/// connection can't keep a node believing it is leader.
const LOCK_IO_TIMEOUT: Duration = Duration::from_secs(5);

/// This process's id, stable for its lifetime.
pub fn node_id() -> &'static str {
    NODE_ID.get_or_init(|| {
        std::env::var("CLUSTER_NODE_ID").ok().filter(|v| !v.trim().is_empty()).unwrap_or_else(|| {
            let host = std::env::var("HOSTNAME").or_else(|_| std::env::var("COMPUTERNAME")).unwrap_or_else(|_| "node".into());
            let rand: u32 = rand::random();
            format!("{host}-{}-{rand:08x}", std::process::id())
        })
    })
}

/// True when CLUSTER_NODE_ID was set explicitly (stable across restarts).
fn stable_id() -> bool {
    std::env::var("CLUSTER_NODE_ID").is_ok_and(|v| !v.trim().is_empty())
}

/// Advisory-lock key for a job name: 64-bit FNV-1a, identical on every node.
pub fn lock_key(job: &str) -> i64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in "openping:".bytes().chain(job.bytes()) {
        h ^= b as u64;
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    h as i64
}

/// Start heartbeat + housekeeping. Call once at startup, after migrations.
pub async fn start(pool: PgPool) {
    let id = node_id();
    if stable_id() {
        // sockets this node held before a crash/restart are gone for sure
        let _ = sqlx::query("DELETE FROM presence WHERE node_id = $1").bind(id).execute(&pool).await;
    }
    let _ = STATE.set(State { pool: pool.clone(), conn: Default::default(), held: Default::default() });
    tracing::info!("cluster node id {id}");
    tokio::spawn(heartbeat(pool.clone()));
    tokio::spawn(housekeeping(pool));
}

async fn heartbeat(pool: PgPool) {
    let started = now_ms();
    let mut tick = tokio::time::interval(HEARTBEAT);
    loop {
        tick.tick().await;
        let r = sqlx::query(
            "INSERT INTO cluster_nodes (node_id, started_at, last_seen, version) VALUES ($1,$2,$3,$4)
             ON CONFLICT (node_id) DO UPDATE SET last_seen = EXCLUDED.last_seen",
        )
        .bind(node_id())
        .bind(started)
        .bind(now_ms())
        .bind(env!("CARGO_PKG_VERSION"))
        .execute(&pool)
        .await;
        if let Err(e) = r {
            tracing::warn!("cluster heartbeat failed: {e}");
        }
    }
}

/// Once a minute on the leader: drop rows left behind by dead nodes.
async fn housekeeping(pool: PgPool) {
    let mut tick = tokio::time::interval(Duration::from_secs(60));
    loop {
        tick.tick().await;
        if !is_leader("housekeeping").await {
            continue;
        }
        let now = now_ms();
        let stmts: [(&str, i64); 3] = [
            // big realtime payloads are read within milliseconds; keep 10 min for slow nodes
            ("DELETE FROM realtime_events WHERE created_at < $1", now - 600_000),
            // sockets of crashed nodes stop heartbeating; online status already ignores them
            ("DELETE FROM presence WHERE last_seen < $1", now - 600_000),
            ("DELETE FROM cluster_nodes WHERE last_seen < $1", now - 86_400_000),
        ];
        for (sql, cut) in stmts {
            if let Err(e) = sqlx::query(sql).bind(cut).execute(&pool).await {
                tracing::warn!("cluster housekeeping: {e}");
            }
        }
    }
}

/// Should this node run `job` now? Takes the job's lock if nobody holds it and
/// confirms our lock session is still alive if we already do. Cheap: one
/// round-trip on the dedicated connection.
pub async fn is_leader(job: &str) -> bool {
    let Some(st) = STATE.get() else {
        // not started (unit tests, CLI tools): behave like a single node
        return true;
    };
    let key = lock_key(job);
    let mut conn = st.conn.lock().await;
    if conn.is_none() {
        // DATABASE_DIRECT_URL: a transaction pooler can't hold session locks
        let opts = crate::db::direct_options(&st.pool);
        match tokio::time::timeout(LOCK_IO_TIMEOUT, PgConnection::connect_with(&opts)).await {
            Ok(Ok(c)) => *conn = Some(c),
            Ok(Err(e)) => {
                tracing::warn!("cluster: lock connection failed: {e}");
                return false;
            }
            Err(_) => return false,
        }
    }
    let c = conn.as_mut().expect("connected above");
    let already = st.held.lock().expect("held").contains(&key);
    let res = if already {
        tokio::time::timeout(LOCK_IO_TIMEOUT, sqlx::query("SELECT 1").execute(&mut *c)).await.map(|r| r.map(|_| true))
    } else {
        tokio::time::timeout(
            LOCK_IO_TIMEOUT,
            sqlx::query_scalar::<_, bool>("SELECT pg_try_advisory_lock($1)").bind(key).fetch_one(&mut *c),
        )
        .await
    };
    match res {
        Ok(Ok(true)) => {
            if !already {
                st.held.lock().expect("held").insert(key);
                tracing::info!("cluster: this node now runs '{job}'");
            }
            true
        }
        Ok(Ok(false)) => false,
        _ => {
            // session broken or hung: Postgres frees every lock it held
            let lost = std::mem::take(&mut *st.held.lock().expect("held"));
            if !lost.is_empty() {
                tracing::warn!("cluster: lock connection lost, giving up {} job(s)", lost.len());
            }
            *conn = None;
            false
        }
    }
}

/// Nodes with a recent heartbeat (for metrics).
pub async fn live_nodes(db: &PgPool) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM cluster_nodes WHERE last_seen > $1")
        .bind(now_ms() - NODE_TTL_MS)
        .fetch_one(db)
        .await
        .unwrap_or(-1)
}

/// TRUSTED_PROXIES=10.0.0.5,10.1.0.0/16: load balancers whose
/// X-Forwarded-For we believe (loopback is always trusted). Without it, a
/// remote load balancer's own address would be logged and checked against
/// IP allowlists instead of the user's.
pub fn trusted_proxy(ip: std::net::IpAddr) -> bool {
    static NETS: OnceLock<Vec<(std::net::IpAddr, u8)>> = OnceLock::new();
    NETS.get_or_init(|| parse_nets(&std::env::var("TRUSTED_PROXIES").unwrap_or_default()))
        .iter()
        .any(|(net, bits)| in_net(ip, *net, *bits))
}

fn parse_nets(s: &str) -> Vec<(std::net::IpAddr, u8)> {
    s.split(',')
        .filter_map(|p| {
            let p = p.trim();
            let (addr, bits) = p.split_once('/').unwrap_or((p, ""));
            let ip: std::net::IpAddr = addr.parse().ok()?;
            let max = if ip.is_ipv4() { 32 } else { 128 };
            let bits = if bits.is_empty() { max } else { bits.parse().ok().filter(|b| *b <= max)? };
            Some((ip, bits))
        })
        .collect()
}

fn in_net(ip: std::net::IpAddr, net: std::net::IpAddr, bits: u8) -> bool {
    use std::net::IpAddr::{V4, V6};
    let ip = match ip {
        V6(v6) => v6.to_ipv4_mapped().map(V4).unwrap_or(V6(v6)),
        v4 => v4,
    };
    match (ip, net) {
        (V4(a), V4(n)) => {
            let mask = if bits == 0 { 0 } else { u32::MAX << (32 - bits) };
            u32::from(a) & mask == u32::from(n) & mask
        }
        (V6(a), V6(n)) => {
            let mask = if bits == 0 { 0 } else { u128::MAX << (128 - bits) };
            u128::from(a) & mask == u128::from(n) & mask
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proxy_networks() {
        let nets = parse_nets("10.1.0.0/16, 192.168.5.7 ,fd00::/8, junk, 1.2.3.4/40");
        assert_eq!(nets.len(), 3);
        let hit = |s: &str| nets.iter().any(|(n, b)| in_net(s.parse().unwrap(), *n, *b));
        assert!(hit("10.1.200.3"));
        assert!(!hit("10.2.0.1"));
        assert!(hit("192.168.5.7"));
        assert!(!hit("192.168.5.8"));
        assert!(hit("fd12::1"));
        assert!(hit("::ffff:10.1.0.9")); // IPv4-mapped peer address
        assert!(!hit("2001:db8::1"));
    }

    #[test]
    fn lock_keys_are_stable_and_distinct() {
        // pinned: every node (and every version) must compute the same key
        assert_eq!(lock_key("retention"), 2_378_846_221_603_612_337);
        assert_ne!(lock_key("retention"), lock_key("scheduler"));
        assert_ne!(lock_key(""), 0);
        let k = lock_key("scheduler");
        assert_eq!(k, lock_key(&String::from("scheduler")));
    }

    #[test]
    fn node_id_is_set() {
        assert!(!node_id().is_empty());
    }
}
