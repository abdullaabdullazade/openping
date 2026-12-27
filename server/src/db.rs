//! Database connections.
//!
//! DATABASE_URL is the pooled connection used for every query. It may point
//! at PgBouncer in transaction pooling mode (PgBouncer >= 1.21 with
//! `max_prepared_statements` set, which sqlx's prepared statements need).
//!
//! A few things need a real Postgres session that stays ours for as long as
//! we hold it, which a transaction pooler can't give: LISTEN/NOTIFY (the
//! realtime listener), session advisory locks (cluster leader election,
//! compliance / LDAP sync locks) and the migration lock. Those use
//! DATABASE_DIRECT_URL (Postgres itself, or PgBouncer in session mode);
//! unset, they use DATABASE_URL like everything else.

use std::sync::OnceLock;

use sqlx::{
    postgres::{PgConnectOptions, PgPoolOptions},
    PgPool,
};

pub const DEFAULT_URL: &str = "postgres://openping:openping@localhost:4210/openping";

fn non_empty(k: &str) -> Option<String> {
    std::env::var(k).ok().filter(|v| !v.trim().is_empty())
}

/// The pooled URL (DATABASE_URL).
pub fn url() -> String {
    non_empty("DATABASE_URL").unwrap_or_else(|| DEFAULT_URL.into())
}

/// Connections in the main pool: DATABASE_MAX_CONNECTIONS (default 20).
pub fn pool_size() -> anyhow::Result<u32> {
    match non_empty("DATABASE_MAX_CONNECTIONS") {
        None => Ok(20),
        Some(v) => v.trim().parse().ok().filter(|n| *n >= 2).ok_or_else(|| anyhow::anyhow!("DATABASE_MAX_CONNECTIONS must be a number, 2 or more")),
    }
}

/// The main pool. JIT is off: the queries here are short, and compiling the
/// bigger ones took Postgres ten times longer than running them.
pub fn pool_options() -> anyhow::Result<PgPoolOptions> {
    Ok(PgPoolOptions::new().max_connections(pool_size()?).after_connect(|conn, _| {
        Box::pin(async move { sqlx::query("SET jit = off").execute(conn).await.map(|_| ()) })
    }))
}

/// The direct (session) URL: DATABASE_DIRECT_URL, else DATABASE_URL.
pub fn direct_url() -> String {
    non_empty("DATABASE_DIRECT_URL").unwrap_or_else(url)
}

/// Is a separate direct connection configured?
pub fn has_direct() -> bool {
    non_empty("DATABASE_DIRECT_URL").is_some()
}

/// Connect options for a dedicated session connection (LISTEN, advisory
/// locks). Without DATABASE_DIRECT_URL: the pool's own options.
pub fn direct_options(pool: &PgPool) -> PgConnectOptions {
    if has_direct() {
        match direct_url().parse::<PgConnectOptions>() {
            Ok(o) => return o,
            // checked at startup (direct_pool), so only a changed env gets here
            Err(e) => tracing::error!("DATABASE_DIRECT_URL is not a valid Postgres URL: {e}"),
        }
    }
    (*pool.connect_options()).clone()
}

static DIRECT: OnceLock<PgPool> = OnceLock::new();

/// A small pool of direct connections (for PgListener, which takes a pool).
/// Without DATABASE_DIRECT_URL this is the main pool. Call `init_direct`
/// at startup.
pub fn direct_pool(pool: &PgPool) -> PgPool {
    DIRECT.get().cloned().unwrap_or_else(|| pool.clone())
}

/// Set up the direct pool (lazy: connects on first use). Fails on a
/// malformed DATABASE_DIRECT_URL so a typo can't silently fall back.
pub fn init_direct() -> anyhow::Result<()> {
    if !has_direct() {
        return Ok(());
    }
    let opts: PgConnectOptions = direct_url().parse().map_err(|e| anyhow::anyhow!("DATABASE_DIRECT_URL: {e}"))?;
    let p = PgPoolOptions::new().max_connections(4).min_connections(0).connect_lazy_with(opts);
    let _ = DIRECT.set(p);
    Ok(())
}
