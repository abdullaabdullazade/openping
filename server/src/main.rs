//! OpenPing server: REST/RPC API, realtime WebSocket, file storage and
//! LiveKit token issuing. Everything runs on-prem.

// rows of a query are read as tuples
#![allow(clippy::type_complexity)]

mod auth;
mod av;
mod cluster;
mod compliance;
mod compliance_fmt;
mod db;
mod error;
mod export;
mod federation;
mod ldap;
mod files;
mod livekit;
mod metrics;
mod mfa;
mod oidc;
mod perms;
mod realtime;
mod recording;
mod rpc;
mod saml;
mod search;
mod seed;
mod siem;
mod sso;
mod storage;
mod thumbs;
mod unfurl;
mod util;
mod webhooks;

use std::{net::SocketAddr, sync::Arc};

use axum::{
    extract::DefaultBodyLimit,
    http::{header, HeaderValue, Method},
    routing::{get, post},
    Router,
};
use tower_http::{cors::CorsLayer, trace::TraceLayer};

pub struct Config {
    pub jwt_secret: String,
    pub cookie_secure: bool,
    pub allowed_origins: Vec<String>,
    /// uploaded files: local folder or MinIO / S3
    pub storage: storage::Storage,
    pub livekit_key: String,
    pub livekit_secret: String,
    pub livekit_url: String,
    /// single sign-on (OpenID Connect), when OIDC_* is set
    pub oidc: Option<oidc::OidcConfig>,
    /// antivirus for uploads (ClamAV), when CLAMAV_ADDR is set
    pub av: Option<av::AvConfig>,
    /// direct SAML 2.0 sign-in, when SAML_* is set
    pub saml: Option<saml::SamlConfig>,
    /// AD / LDAP group sync, when LDAP_URL is set
    pub ldap: Option<ldap::LdapConfig>,
}

#[derive(Clone)]
pub struct AppState {
    pub db: sqlx::PgPool,
    pub cfg: Arc<Config>,
    pub hub: realtime::Hub,
    /// wakes the scheduler early ("Send now" on a scheduled message)
    pub scheduler_kick: Arc<tokio::sync::Notify>,
}

fn env(key: &str, default: &str) -> String {
    std::env::var(key).unwrap_or_else(|_| default.to_string())
}

/// Secrets can come from files (Docker / Kubernetes secrets, Vault agent):
/// JWT_SECRET_FILE=/run/secrets/jwt sets JWT_SECRET from that file.
const SECRET_VARS: &[&str] = &[
    "DATABASE_URL", "JWT_SECRET", "LIVEKIT_API_SECRET", "OIDC_CLIENT_SECRET", "S3_SECRET_KEY", "S3_ACCESS_KEY", "METRICS_TOKEN",
    "OPENSEARCH_PASSWORD",
    "LDAP_BIND_PASSWORD",
];

fn load_secret_files() -> anyhow::Result<()> {
    for k in SECRET_VARS {
        if let Ok(path) = std::env::var(format!("{k}_FILE")) {
            let v = std::fs::read_to_string(&path).map_err(|e| anyhow::anyhow!("{k}_FILE {path}: {e}"))?;
            // still single-threaded here: nothing else reads the environment yet
            std::env::set_var(k, v.trim());
        }
    }
    Ok(())
}

/// APP_ENV=production refuses to start with development defaults.
fn check_production(cfg: &Config) -> anyhow::Result<()> {
    if std::env::var("APP_ENV").as_deref() != Ok("production") {
        return Ok(());
    }
    let mut bad = Vec::new();
    if cfg.jwt_secret.len() < 32 || cfg.jwt_secret.contains("change-me") || cfg.jwt_secret == "dev-only-secret" {
        bad.push("JWT_SECRET must be a random string of 32+ characters");
    }
    if cfg.livekit_secret.len() < 32 || cfg.livekit_secret.contains("change-me") {
        bad.push("LIVEKIT_API_SECRET must be a random string of 32+ characters");
    }
    if !cfg.cookie_secure {
        bad.push("COOKIE_SECURE must be true (serve over HTTPS)");
    }
    if cfg.oidc.as_ref().is_some_and(|o| o.client_secret.contains("dev-")) {
        bad.push("OIDC_CLIENT_SECRET is the development value");
    }
    if std::env::var("SEED_DEMO").as_deref() != Ok("false") {
        bad.push("SEED_DEMO must be false (no demo accounts)");
    }
    anyhow::ensure!(bad.is_empty(), "refusing to start in production:\n  - {}", bad.join("\n  - "));
    Ok(())
}

fn main() -> anyhow::Result<()> {
    // only ./.env: dotenv() also searches every parent folder, so without a
    // server/.env it would load an unrelated one (say ~/.env)
    let _ = dotenvy::from_path(".env");
    load_secret_files()?;
    tokio::runtime::Builder::new_multi_thread().enable_all().build()?.block_on(run())
}

async fn run() -> anyhow::Result<()> {
    metrics::mark_start();
    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| "openping_server=info,tower_http=info".into());
    // LOG_FORMAT=json: one JSON object per line, for log shippers (Filebeat, Fluent Bit)
    if std::env::var("LOG_FORMAT").as_deref() == Ok("json") {
        tracing_subscriber::fmt().json().with_env_filter(filter).init();
    } else {
        tracing_subscriber::fmt().with_env_filter(filter).init();
    }
    siem::start();

    let cfg = Config {
        jwt_secret: env("JWT_SECRET", "dev-only-secret"),
        cookie_secure: env("COOKIE_SECURE", "false") == "true",
        allowed_origins: env("ALLOWED_ORIGINS", "http://localhost:4100")
            .split(',')
            .map(|s| s.trim().to_string())
            .collect(),
        storage: storage::Storage::from_env(env("UPLOAD_DIR", "./data/uploads").into())?,
        livekit_key: env("LIVEKIT_API_KEY", "devkey"),
        livekit_secret: env("LIVEKIT_API_SECRET", ""),
        livekit_url: env("LIVEKIT_PUBLIC_URL", "ws://localhost:4280"),
        oidc: oidc::OidcConfig::from_env(),
        av: av::AvConfig::from_env(),
        saml: saml::SamlConfig::from_env(),
        ldap: ldap::LdapConfig::from_env(),
    };
    match &cfg.av {
        Some(a) => tracing::info!("uploads scanned by ClamAV at {} ({})", a.describe(), if a.required { "required" } else { "best effort" }),
        None => tracing::warn!("CLAMAV_ADDR not set - uploads are not scanned for viruses"),
    }
    if let Some(o) = &cfg.oidc {
        tracing::info!("single sign-on via {} (password sign-in {})", o.issuer, if o.only { "off" } else { "on" });
    }
    if let Some(s) = &cfg.saml {
        tracing::info!("SAML sign-in as {} (password sign-in {})", s.sp_entity_id, if s.only { "off" } else { "on" });
    }
    if let Some(l) = &cfg.ldap {
        tracing::info!("directory sync with {} every {} min", l.url, l.interval_mins);
    }
    if cfg.jwt_secret == "dev-only-secret" {
        tracing::warn!("JWT_SECRET not set - using an insecure development secret");
    }
    check_production(&cfg)?;
    cfg.storage.init().await?;
    tracing::info!("files stored in {}", cfg.storage.describe());

    let db = db::pool_options()?.connect(&db::url()).await?;
    // LISTEN/NOTIFY, session advisory locks and the migration lock need a real
    // session: DATABASE_DIRECT_URL when DATABASE_URL goes through PgBouncer
    db::init_direct()?;
    if db::has_direct() {
        tracing::info!("database: pooled DATABASE_URL + direct DATABASE_DIRECT_URL for listen/locks");
    }
    sqlx::migrate!("./migrations").run(&db::direct_pool(&db)).await?;
    seed::seed_if_empty(&db).await?;
    search::init(&db).await?;
    // openping-server --reindex: rebuild the OpenSearch index and exit
    if std::env::args().any(|a| a == "--reindex") {
        let n = search::reindex_all(&db).await?;
        tracing::info!("search: reindexed {n} messages");
        return Ok(());
    }
    cluster::start(db.clone()).await;
    federation::init(&db).await?;

    let state = AppState {
        db,
        cfg: Arc::new(cfg),
        hub: realtime::Hub::new(),
        scheduler_kick: Arc::new(tokio::sync::Notify::new()),
    };
    state.hub.spawn_listener(state.db.clone());
    realtime::spawn_huddle_sweeper(state.clone());
    rpc::spawn_scheduler(state.clone());
    rpc::spawn_retention(state.clone());
    ldap::spawn(state.clone());
    federation::spawn(state.clone());
    compliance::spawn(state.clone());
    recording::spawn(state.clone());
    search::spawn_indexer(state.db.clone());

    let origins: Vec<HeaderValue> = state
        .cfg
        .allowed_origins
        .iter()
        .filter_map(|o| o.parse().ok())
        .collect();
    let cors = CorsLayer::new()
        .allow_origin(origins)
        .allow_credentials(true)
        .allow_methods([Method::GET, Method::POST])
        .allow_headers([header::CONTENT_TYPE, rpc::ETAG])
        .expose_headers([rpc::ETAG, rpc::INVALIDATE]);

    let app = Router::new()
        .route("/api/health", get(|| async { "ok" }))
        .route("/api/metrics", get(metrics::metrics))
        .route("/api/auth/signup", post(auth::signup))
        .route("/api/auth/signin", post(auth::signin))
        .route("/api/auth/signout", post(auth::signout))
        .route("/api/auth/mfa", post(auth::mfa))
        .route("/api/auth/signout-others", post(auth::signout_others))
        .route("/api/auth/ws-ticket", post(auth::ws_ticket))
        .route("/api/auth/oidc/config", get(oidc::config))
        .route("/api/auth/oidc/start", get(oidc::start))
        .route("/api/auth/oidc/callback", get(oidc::callback))
        .route("/api/auth/saml/config", get(saml::config))
        .route("/api/auth/saml/metadata", get(saml::metadata))
        .route("/api/auth/saml/login", get(saml::login))
        .route("/api/auth/saml/acs", post(saml::acs))
        .route("/api/rpc/{name}", post(rpc::handle))
        .route("/api/upload", post(files::upload))
        .route("/api/admin/export", get(export::export))
        .route("/api/admin/compliance/{id}", get(compliance::download))
        .route("/api/files/{id}", get(files::download))
        .route("/api/ws", get(realtime::ws_handler))
        // Slack-compatible incoming webhooks (secret token in the path)
        .route("/api/hooks/{token}", post(webhooks::post))
        // server-to-server shared channels (404 unless FEDERATION_ENABLED=true)
        .merge(federation::routes())
        .layer(DefaultBodyLimit::max(files::MAX_UPLOAD_BYTES + 64 * 1024))
        .layer(cors)
        .layer(TraceLayer::new_for_http().make_span_with(|req: &axum::http::Request<_>| {
            // webhook URLs are secrets: never write them to the log
            let path = req.uri().path();
            let shown = if path.starts_with("/api/hooks/") { "/api/hooks/[redacted]" } else { path };
            tracing::info_span!("request", method = %req.method(), uri = %shown)
        }))
        .with_state(state);

    let addr: SocketAddr = env("BIND_ADDR", "127.0.0.1:4200").parse()?;
    tracing::info!("OpenPing server listening on http://{addr}");
    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>()).await?;
    Ok(())
}
