//! Email/password auth with argon2id hashes and an httpOnly JWT session cookie.
//! Planned: Keycloak (AD/LDAP, MFA) via OIDC replacing local passwords.

use argon2::{
    password_hash::{rand_core::OsRng, PasswordHash, PasswordHasher, PasswordVerifier, SaltString},
    Argon2,
};
use std::net::IpAddr;

use axum::{
    extract::{FromRef, FromRequestParts, State},
    http::request::Parts,
    Json,
};
use axum_extra::extract::cookie::{Cookie, CookieJar, SameSite};
use jsonwebtoken::{decode, encode, DecodingKey, EncodingKey, Header, Validation};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{
    error::{ApiError, ApiResult},
    util::{new_id, now_ms},
    AppState,
};

pub const COOKIE: &str = "os_session";
pub(crate) const SESSION_SECS: i64 = 60 * 60 * 12; // 12h working day
const WS_TICKET_SECS: i64 = 60;
const MFA_TICKET_SECS: i64 = 5 * 60;
const MFA_MAX_FAILURES: i32 = 5;
const MFA_LOCK_MS: i64 = 15 * 60 * 1000;

#[derive(Serialize, Deserialize)]
struct Claims {
    sub: String,
    exp: i64,
    typ: String,
    /// issued at (seconds); sessions from before "sign out everywhere" are refused
    #[serde(default)]
    iat: i64,
    /// "ws" tickets: when the session that asked for it was issued, so the
    /// socket can end with that session
    #[serde(default, skip_serializing_if = "Option::is_none")]
    session_iat: Option<i64>,
}

pub fn hash_password(pw: &str) -> anyhow::Result<String> {
    let salt = SaltString::generate(&mut OsRng);
    Argon2::default()
        .hash_password(pw.as_bytes(), &salt)
        .map(|h| h.to_string())
        .map_err(|e| anyhow::anyhow!("hash: {e}"))
}

/// Argon2 is slow and memory-hungry on purpose: run it off the async threads
/// (a morning of sign-ins would stall every other request) and only a few at
/// a time.
async fn argon<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> ApiResult<T> {
    static SLOTS: std::sync::OnceLock<tokio::sync::Semaphore> = std::sync::OnceLock::new();
    let slots = SLOTS.get_or_init(|| tokio::sync::Semaphore::new(std::thread::available_parallelism().map_or(4, |n| n.get())));
    let _slot = slots.acquire().await.map_err(|e| ApiError::Internal(e.into()))?;
    tokio::task::spawn_blocking(f).await.map_err(|e| ApiError::Internal(e.into()))
}

const FAILURE_WINDOW: std::time::Duration = std::time::Duration::from_secs(15 * 60);

/// Failed attempts per key in the last 15 minutes, on this node.
#[derive(Default)]
pub(crate) struct Failures(std::sync::Mutex<std::collections::HashMap<String, (std::time::Instant, u32)>>);

impl Failures {
    pub(crate) fn reached(&self, key: &str, max: u32) -> bool {
        let m = self.0.lock().expect("failures lock");
        m.get(key).is_some_and(|(t, n)| t.elapsed() < FAILURE_WINDOW && *n >= max)
    }

    pub(crate) fn add(&self, key: &str) {
        let mut m = self.0.lock().expect("failures lock");
        if m.len() >= 50_000 {
            m.retain(|_, (t, _)| t.elapsed() < FAILURE_WINDOW);
        }
        let e = m.entry(key.to_string()).or_insert((std::time::Instant::now(), 0));
        if e.0.elapsed() >= FAILURE_WINDOW {
            *e = (std::time::Instant::now(), 0);
        }
        e.1 += 1;
    }

    /// Sign-in attempts at one account, from every address.
    fn clear_account(&self, email: &str) {
        let (each, all) = (format!("{email} "), format!("email {email}"));
        self.0.lock().expect("failures lock").retain(|k, _| !k.starts_with(&each) && *k != all);
    }

    pub(crate) fn clear(&self, key: &str) {
        self.0.lock().expect("failures lock").remove(key);
    }
}

pub(crate) static JOIN_FAILURES: std::sync::LazyLock<Failures> = std::sync::LazyLock::new(Failures::default);
static SIGNIN_FAILURES: std::sync::LazyLock<Failures> = std::sync::LazyLock::new(Failures::default);
/// One person at one address; one account from anywhere; one address (an
/// office behind NAT shares it, so that one is generous).
const SIGNIN_MAX: [u32; 3] = [10, 100, 300];

fn verify_password(pw: &str, hash: &str) -> bool {
    PasswordHash::new(hash)
        .map(|h| Argon2::default().verify_password(pw.as_bytes(), &h).is_ok())
        .unwrap_or(false)
}

pub(crate) fn sign(state: &AppState, user_id: &str, typ: &str, secs: i64) -> ApiResult<String> {
    let claims = Claims {
        sub: user_id.into(),
        exp: now_ms() / 1000 + secs,
        typ: typ.into(),
        iat: now_ms() / 1000,
        session_iat: None,
    };
    encode_claims(state, &claims)
}

fn encode_claims(state: &AppState, claims: &Claims) -> ApiResult<String> {
    encode(
        &Header::default(),
        claims,
        &EncodingKey::from_secret(state.cfg.jwt_secret.as_bytes()),
    )
    .map_err(|e| ApiError::Internal(e.into()))
}

pub fn verify(state: &AppState, token: &str, typ: &str) -> Option<String> {
    verify_iat(state, token, typ).map(|(sub, _)| sub)
}

/// Subject and issued-at (seconds) of a valid token of this type.
fn verify_iat(state: &AppState, token: &str, typ: &str) -> Option<(String, i64)> {
    claims(state, token, typ).map(|c| (c.sub, c.iat))
}

/// User of a WebSocket ticket, and when their session was issued.
pub fn verify_ws(state: &AppState, token: &str) -> Option<(String, i64)> {
    claims(state, token, "ws").map(|c| (c.sub, c.session_iat.unwrap_or(c.iat)))
}

/// Is a session issued at `iat` (seconds) still good? Not when it expired,
/// was signed out everywhere after that, is older than the shortest session
/// length any of their workspaces allows, or the account is deactivated.
pub async fn session_alive(state: &AppState, uid: &str, iat: i64) -> Result<bool, sqlx::Error> {
    let Some((valid_after, hours)) = state.hub.session_limits(&state.db, uid).await? else { return Ok(false) };
    let age = now_ms() / 1000 - iat;
    Ok(iat >= valid_after && age <= SESSION_SECS && hours.is_none_or(|h| age <= h as i64 * 3600))
}

fn claims(state: &AppState, token: &str, typ: &str) -> Option<Claims> {
    let data = decode::<Claims>(
        token,
        &DecodingKey::from_secret(state.cfg.jwt_secret.as_bytes()),
        &Validation::default(),
    )
    .ok()?;
    (data.claims.typ == typ).then_some(data.claims)
}

pub(crate) fn session_cookie(state: &AppState, token: String) -> Cookie<'static> {
    Cookie::build((COOKIE, token))
        .http_only(true)
        .secure(state.cfg.cookie_secure)
        .same_site(SameSite::Lax)
        .path("/")
        .max_age(time_dur(SESSION_SECS))
        .build()
}

fn time_dur(secs: i64) -> time::Duration {
    time::Duration::seconds(secs)
}

/// Authenticated user extracted from the session cookie.
pub struct AuthUser(pub String);

/// Password sign-in and sign-up are off (OIDC_ONLY / SAML_ONLY).
pub(crate) fn sso_only(state: &AppState) -> bool {
    state.cfg.oidc.as_ref().is_some_and(|o| o.only) || state.cfg.saml.as_ref().is_some_and(|s| s.only)
}

/// Signed-in user and when their session was issued (seconds).
async fn session(parts: &Parts, state: &AppState) -> ApiResult<Option<(String, i64)>> {
    let jar = CookieJar::from_headers(&parts.headers);
    let Some((uid, iat)) = jar.get(COOKIE).and_then(|c| verify_iat(state, c.value(), "session")) else { return Ok(None) };
    Ok(session_alive(state, &uid, iat).await?.then_some((uid, iat)))
}

/// Optional auth: `None` when not signed in.
pub struct MaybeUser(pub Option<String>);

impl<S> FromRequestParts<S> for MaybeUser
where
    AppState: FromRef<S>,
    S: Send + Sync,
{
    type Rejection = ApiError;
    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        Ok(MaybeUser(session(parts, &AppState::from_ref(state)).await?.map(|(uid, _)| uid)))
    }
}

impl<S> FromRequestParts<S> for AuthUser
where
    AppState: FromRef<S>,
    S: Send + Sync,
{
    type Rejection = ApiError;
    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        match MaybeUser::from_request_parts(parts, state).await?.0 {
            Some(id) => Ok(AuthUser(id)),
            None => Err(ApiError::Unauthorized),
        }
    }
}

/// Signed-in user and when their session was issued.
pub struct Session(String, i64);

impl<S> FromRequestParts<S> for Session
where
    AppState: FromRef<S>,
    S: Send + Sync,
{
    type Rejection = ApiError;
    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        let (uid, iat) = session(parts, &AppState::from_ref(state)).await?.ok_or(ApiError::Unauthorized)?;
        Ok(Session(uid, iat))
    }
}

#[derive(Deserialize)]
pub struct SignUp {
    name: String,
    email: String,
    password: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignIn {
    email: String,
    password: String,
    /// replaces a temporary password (`set_temp_password`)
    new_password: Option<String>,
}

/// The caller's address. X-Forwarded-For / X-Real-IP are only believed when
/// the connection comes from our own reverse proxy on this machine (the Next.js
/// server) or a load balancer listed in TRUSTED_PROXIES (cluster.rs); anyone
/// else could put any address there. Always a valid IP when the
/// request came over a socket.
pub struct ClientIp(pub Option<String>);

impl<S: Send + Sync> FromRequestParts<S> for ClientIp {
    type Rejection = std::convert::Infallible;
    async fn from_request_parts(parts: &mut Parts, _: &S) -> Result<Self, Self::Rejection> {
        let peer = parts
            .extensions
            .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
            .map(|c| c.0.ip());
        let addresses = |name: &str| -> Vec<&str> {
            parts.headers.get_all(name).iter().filter_map(|v| v.to_str().ok()).flat_map(|v| v.split(',')).collect()
        };
        let ip = peer.map(|p| {
            let trusted = |ip: IpAddr| ip.is_loopback() || crate::cluster::trusted_proxy(ip);
            client_ip(p, &addresses("x-forwarded-for"), &addresses("x-real-ip"), trusted)
        });
        Ok(ClientIp(ip.map(|i| i.to_string())))
    }
}

/// Every proxy adds the address it was called from at the end, and whatever the
/// client itself sent stays in front: walk back from our own connection and
/// stop at the first address that isn't one of our proxies.
fn client_ip(peer: IpAddr, forwarded: &[&str], real_ip: &[&str], trusted: impl Fn(IpAddr) -> bool) -> IpAddr {
    let mut ip = peer.to_canonical();
    let hops = if forwarded.is_empty() { real_ip } else { forwarded };
    for hop in hops.iter().rev() {
        if !trusted(ip) {
            break;
        }
        let Ok(next) = hop.trim().parse::<IpAddr>() else { break };
        ip = next.to_canonical();
    }
    ip
}

fn check_new_password(pw: &str) -> ApiResult<()> {
    if pw.len() < 8 {
        return Err(ApiError::BadRequest("Password must be at least 8 characters".into()));
    }
    Ok(())
}

const TEMP_PASSWORD_MS: i64 = 24 * 3600 * 1000;

/// Give an account a temporary password (returned once, never stored) and end
/// its sessions. Two-factor authentication stays on.
pub async fn set_temp_password(state: &AppState, uid: &str) -> ApiResult<String> {
    use rand::seq::SliceRandom;
    // no characters that look alike: it is read out or typed from paper
    const LETTERS: &[u8] = b"abcdefghjkmnpqrstuvwxyz23456789";
    let word = || (0..5).filter_map(|_| LETTERS.choose(&mut OsRng)).map(|b| *b as char).collect::<String>();
    let password = format!("{}-{}-{}", word(), word(), word());
    let plain = password.clone();
    let hash = argon(move || hash_password(&plain)).await??;
    let email: String =
        sqlx::query_scalar("UPDATE users SET password_hash = $2, temp_password_until = $3, sessions_valid_after = $4 WHERE id = $1 RETURNING email")
            .bind(uid)
            .bind(hash)
            .bind(now_ms() + TEMP_PASSWORD_MS)
            .bind(now_ms() / 1000 + 1)
            .fetch_one(&state.db)
            .await?;
    state.hub.sessions_changed(&state.db).await;
    // whoever forgot it has probably run out of attempts
    SIGNIN_FAILURES.clear_account(&email);
    Ok(password)
}

pub async fn signup(
    State(state): State<AppState>,
    ClientIp(ip): ClientIp,
    jar: CookieJar,
    Json(body): Json<SignUp>,
) -> ApiResult<(CookieJar, Json<Value>)> {
    if sso_only(&state) {
        return Err(ApiError::BadRequest("Accounts are created by signing in with SSO".into()));
    }
    let email = body.email.trim().to_lowercase();
    if !email.contains('@') {
        return Err(ApiError::BadRequest("Invalid email".into()));
    }
    check_new_password(&body.password)?;
    let taken: Option<(String,)> = sqlx::query_as("SELECT id FROM users WHERE email = $1")
        .bind(&email)
        .fetch_optional(&state.db)
        .await?;
    if taken.is_some() {
        return Err(ApiError::BadRequest("Account already exists".into()));
    }
    let password = body.password;
    let hash = argon(move || hash_password(&password)).await??;
    let id = new_id();
    let name = if body.name.trim().is_empty() { email.clone() } else { body.name.trim().to_string() };
    sqlx::query("INSERT INTO users (id, created_at, name, email, password_hash) VALUES ($1,$2,$3,$4,$5)")
        .bind(&id)
        .bind(now_ms())
        .bind(&name)
        .bind(&email)
        .bind(hash)
        .execute(&state.db)
        .await?;
    audit_at(&state.db, Some(&id), "auth.signup", json!({ "email": email }), None, ip.as_deref()).await;
    let token = sign(&state, &id, "session", SESSION_SECS)?;
    Ok((jar.add(session_cookie(&state, token)), Json(json!({ "userId": id }))))
}

pub async fn signin(
    State(state): State<AppState>,
    ClientIp(ip): ClientIp,
    jar: CookieJar,
    Json(body): Json<SignIn>,
) -> ApiResult<(CookieJar, Json<Value>)> {
    if sso_only(&state) {
        return Err(ApiError::BadRequest("Password sign-in is turned off. Use single sign-on.".into()));
    }
    let email = body.email.trim().to_lowercase();
    let who = ip.as_deref().unwrap_or("-");
    let keys = [format!("{email} {who}"), format!("email {email}"), format!("ip {who}")];
    if keys.iter().zip(SIGNIN_MAX).any(|(k, max)| SIGNIN_FAILURES.reached(k, max)) {
        audit_at(&state.db, None, "auth.signin_limited", json!({ "email": email }), None, ip.as_deref()).await;
        return Err(ApiError::BadRequest("Too many attempts. Try again in 15 minutes.".into()));
    }
    let row: Option<(String, String)> =
        sqlx::query_as("SELECT id, password_hash FROM users WHERE email = $1 AND deactivated_at IS NULL")
            .bind(&email)
            .fetch_optional(&state.db)
            .await?;
    let known = row.as_ref().map(|r| r.0.clone());
    let old_hash = row.as_ref().map(|r| r.1.clone());
    // an unknown address takes as long as a wrong password, so the answer's
    // timing doesn't tell which addresses have an account
    static NOBODY: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| hash_password("").unwrap_or_default());
    let password = body.password;
    let typed = password.clone();
    let id = argon(move || {
        let (id, hash) = row.unzip();
        verify_password(&typed, hash.as_deref().unwrap_or(&NOBODY)).then_some(id).flatten()
    })
    .await?;
    let Some(id) = id else {
        keys.iter().for_each(|k| SIGNIN_FAILURES.add(k));
        audit_at(&state.db, known.as_deref(), "auth.signin_failed", json!({ "email": email }), None, ip.as_deref()).await;
        return Err(ApiError::BadRequest("Invalid email or password".into()));
    };
    SIGNIN_FAILURES.clear(&keys[0]);
    let (totp, temp_until): (Option<String>, Option<i64>) = sqlx::query_as("SELECT totp_secret, temp_password_until FROM users WHERE id = $1")
        .bind(&id)
        .fetch_one(&state.db)
        .await?;
    if let Some(until) = temp_until {
        if until < now_ms() {
            return Err(ApiError::BadRequest("This temporary password has expired. Ask an administrator for a new one.".into()));
        }
        let Some(new) = body.new_password else {
            return Ok((jar, Json(json!({ "newPasswordRequired": true }))));
        };
        check_new_password(&new)?;
        if new == password {
            return Err(ApiError::BadRequest("Choose a password different from the temporary one".into()));
        }
        let hash = argon(move || hash_password(&new)).await??;
        // the old hash: a temporary password works once
        let changed = sqlx::query("UPDATE users SET password_hash = $2, temp_password_until = NULL WHERE id = $1 AND password_hash = $3")
            .bind(&id)
            .bind(hash)
            .bind(old_hash)
            .execute(&state.db)
            .await?
            .rows_affected();
        if changed == 0 {
            return Err(ApiError::BadRequest("Invalid email or password".into()));
        }
        audit_at(&state.db, Some(&id), "auth.password_changed", json!({}), None, ip.as_deref()).await;
    }
    // 2FA on: the password alone isn't enough; hand out a short ticket for the code step
    if totp.is_some() {
        let ticket = sign(&state, &id, "mfa", MFA_TICKET_SECS)?;
        return Ok((jar, Json(json!({ "mfaRequired": true, "ticket": ticket }))));
    }
    audit_at(&state.db, Some(&id), "auth.signin", json!({}), None, ip.as_deref()).await;
    let token = sign(&state, &id, "session", SESSION_SECS)?;
    Ok((jar.add(session_cookie(&state, token)), Json(json!({ "userId": id }))))
}

#[derive(Deserialize)]
pub struct MfaBody {
    ticket: String,
    code: String,
}

/// Second sign-in step: the authenticator code (or a recovery code).
pub async fn mfa(
    State(state): State<AppState>,
    ClientIp(ip): ClientIp,
    jar: CookieJar,
    Json(body): Json<MfaBody>,
) -> ApiResult<(CookieJar, Json<Value>)> {
    let Some(id) = verify(&state, &body.ticket, "mfa") else {
        return Err(ApiError::BadRequest("Sign-in expired. Please start again.".into()));
    };
    match check_code(&state.db, &id, &body.code).await? {
        CodeCheck::Totp | CodeCheck::Recovery => {}
        CodeCheck::Locked => {
            audit_at(&state.db, Some(&id), "auth.mfa_locked", json!({}), None, ip.as_deref()).await;
            return Err(ApiError::BadRequest("Too many attempts. Try again in 15 minutes.".into()));
        }
        CodeCheck::Wrong => {
            audit_at(&state.db, Some(&id), "auth.mfa_failed", json!({}), None, ip.as_deref()).await;
            return Err(ApiError::BadRequest("That code didn't work. Check your authenticator app and try again.".into()));
        }
    }
    audit_at(&state.db, Some(&id), "auth.signin", json!({ "mfa": true }), None, ip.as_deref()).await;
    let token = sign(&state, &id, "session", SESSION_SECS)?;
    Ok((jar.add(session_cookie(&state, token)), Json(json!({ "userId": id }))))
}

pub enum CodeCheck {
    Totp,
    Recovery,
    Wrong,
    Locked,
}

/// Check a 2FA code for a user with 2FA on: a fresh TOTP code (not one used
/// before) or an unused recovery code (used up). Repeated failures lock it.
pub async fn check_code(db: &sqlx::PgPool, uid: &str, code: &str) -> ApiResult<CodeCheck> {
    // the row stays locked until the outcome is saved: the same code sent twice
    // at once must work once, and parallel guesses must all be counted
    let mut tx = db.begin().await?;
    let row: Option<(Option<String>, Option<i64>, Vec<String>, i32, Option<i64>)> = sqlx::query_as(
        "SELECT totp_secret, totp_last_step, mfa_recovery, mfa_failures, mfa_locked_until FROM users WHERE id = $1 FOR NO KEY UPDATE",
    )
    .bind(uid)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((Some(secret), last, recovery, failures, locked)) = row else { return Ok(CodeCheck::Wrong) };
    let now = now_ms();
    if locked.is_some_and(|t| t > now) {
        return Ok(CodeCheck::Locked);
    }
    if let Some(step) = crate::mfa::verify(&secret, code, now).filter(|s| last.is_none_or(|l| *s > l)) {
        sqlx::query("UPDATE users SET totp_last_step = $2, mfa_failures = 0, mfa_locked_until = NULL WHERE id = $1")
            .bind(uid)
            .bind(step)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        return Ok(CodeCheck::Totp);
    }
    let h = crate::mfa::hash_recovery(code);
    if code.trim().len() >= 10 && recovery.contains(&h) {
        sqlx::query("UPDATE users SET mfa_recovery = array_remove(mfa_recovery, $2), mfa_failures = 0, mfa_locked_until = NULL WHERE id = $1")
            .bind(uid)
            .bind(&h)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        audit(db, Some(uid), "auth.mfa_recovery_used", json!({ "left": recovery.len() - 1 })).await;
        return Ok(CodeCheck::Recovery);
    }
    let failures = failures + 1;
    let lock = (failures >= MFA_MAX_FAILURES).then_some(now + MFA_LOCK_MS);
    sqlx::query("UPDATE users SET mfa_failures = $2, mfa_locked_until = $3 WHERE id = $1")
        .bind(uid)
        .bind(if lock.is_some() { 0 } else { failures })
        .bind(lock)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(if lock.is_some() { CodeCheck::Locked } else { CodeCheck::Wrong })
}

/// "Sign out of all other sessions": every older session stops working; this
/// browser gets a fresh one.
pub async fn signout_others(
    State(state): State<AppState>,
    AuthUser(uid): AuthUser,
    ClientIp(ip): ClientIp,
    jar: CookieJar,
) -> ApiResult<(CookieJar, Json<Value>)> {
    sqlx::query("UPDATE users SET sessions_valid_after = $2 WHERE id = $1")
        .bind(&uid)
        .bind(now_ms() / 1000)
        .execute(&state.db)
        .await?;
    state.hub.sessions_changed(&state.db).await;
    audit_at(&state.db, Some(&uid), "auth.signout_others", json!({}), None, ip.as_deref()).await;
    let token = sign(&state, &uid, "session", SESSION_SECS)?;
    Ok((jar.add(session_cookie(&state, token)), Json(json!({ "ok": true }))))
}

pub async fn signout(
    State(state): State<AppState>,
    MaybeUser(uid): MaybeUser,
    ClientIp(ip): ClientIp,
    jar: CookieJar,
) -> (CookieJar, Json<Value>) {
    if let Some(uid) = uid {
        audit_at(&state.db, Some(&uid), "auth.signout", json!({}), None, ip.as_deref()).await;
    }
    (jar.remove(Cookie::build(COOKIE).path("/")), Json(json!({ "ok": true })))
}

/// Short-lived ticket so the browser can open the WebSocket directly.
pub async fn ws_ticket(State(state): State<AppState>, Session(uid, iat): Session) -> ApiResult<Json<Value>> {
    let now = now_ms() / 1000;
    let claims = Claims { sub: uid, exp: now + WS_TICKET_SECS, typ: "ws".into(), iat: now, session_iat: Some(iat) };
    Ok(Json(json!({ "ticket": encode_claims(&state, &claims)? })))
}

pub async fn audit(db: &sqlx::PgPool, user_id: Option<&str>, action: &str, details: Value) {
    audit_at(db, user_id, action, details, None, None).await;
}

/// Never keep secrets in the audit trail.
fn redact(v: &mut Value) {
    match v {
        Value::Object(m) => {
            for (k, x) in m.iter_mut() {
                let k = k.to_ascii_lowercase();
                if k.contains("password") || k.contains("secret") || k.contains("token") {
                    *x = json!("[redacted]");
                } else {
                    redact(x);
                }
            }
        }
        Value::Array(a) => a.iter_mut().for_each(redact),
        _ => {}
    }
}

pub async fn audit_at(
    db: &sqlx::PgPool,
    user_id: Option<&str>,
    action: &str,
    mut details: Value,
    workspace_id: Option<&str>,
    ip: Option<&str>,
) {
    redact(&mut details);
    let at = now_ms();
    crate::siem::emit(action, user_id, workspace_id, ip, &details, at);
    let res = sqlx::query("INSERT INTO audit_log (at, user_id, action, details, workspace_id, ip) VALUES ($1,$2,$3,$4,$5,$6)")
        .bind(at)
        .bind(user_id)
        .bind(action)
        .bind(details)
        .bind(workspace_id)
        .bind(ip)
        .execute(db)
        .await;
    if let Err(e) = res {
        tracing::error!("audit log write failed: {e}");
    }
}

#[cfg(test)]
mod tests {
    use super::{client_ip, Failures, IpAddr};

    #[test]
    fn client_address_cannot_be_forged() {
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        let trusted = |i: IpAddr| i.is_loopback() || i == ip("10.0.0.10");
        let from = |peer: &str, xff: &[&str]| client_ip(ip(peer), xff, &[], trusted).to_string();
        assert_eq!(from("127.0.0.1", &["203.0.113.9"]), "203.0.113.9");
        // the client sent "1.1.1.1", our proxy added where it really came from
        assert_eq!(from("127.0.0.1", &["1.1.1.1", " 203.0.113.9"]), "203.0.113.9");
        assert_eq!(from("127.0.0.1", &["1.1.1.1", "203.0.113.9", "::ffff:10.0.0.10"]), "203.0.113.9");
        assert_eq!(from("203.0.113.9", &["1.1.1.1"]), "203.0.113.9", "not through a proxy");
        assert_eq!(from("127.0.0.1", &["1.1.1.1", "junk"]), "127.0.0.1");
        assert_eq!(from("::1", &[]), "::1");
        assert_eq!(client_ip(ip("127.0.0.1"), &[], &["203.0.113.9"], trusted).to_string(), "203.0.113.9");
    }

    #[test]
    fn counts_per_key_and_clears() {
        let f = Failures::default();
        (0..3).for_each(|_| f.add("a"));
        assert!(f.reached("a", 3) && !f.reached("a", 4) && !f.reached("b", 1));
        f.clear("a");
        assert!(!f.reached("a", 1));
    }
}
