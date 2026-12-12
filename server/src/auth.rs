//! Email/password auth with argon2id hashes and an httpOnly JWT session cookie.
//! Planned: Keycloak (AD/LDAP, MFA) via OIDC replacing local passwords.

use argon2::{
    password_hash::{rand_core::OsRng, PasswordHash, PasswordHasher, PasswordVerifier, SaltString},
    Argon2,
};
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
}

pub fn hash_password(pw: &str) -> anyhow::Result<String> {
    let salt = SaltString::generate(&mut OsRng);
    Argon2::default()
        .hash_password(pw.as_bytes(), &salt)
        .map(|h| h.to_string())
        .map_err(|e| anyhow::anyhow!("hash: {e}"))
}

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
    };
    encode(
        &Header::default(),
        &claims,
        &EncodingKey::from_secret(state.cfg.jwt_secret.as_bytes()),
    )
    .map_err(|e| ApiError::Internal(e.into()))
}

pub fn verify(state: &AppState, token: &str, typ: &str) -> Option<String> {
    verify_iat(state, token, typ).map(|(sub, _)| sub)
}

/// Subject and issued-at (seconds) of a valid token of this type.
fn verify_iat(state: &AppState, token: &str, typ: &str) -> Option<(String, i64)> {
    let data = decode::<Claims>(
        token,
        &DecodingKey::from_secret(state.cfg.jwt_secret.as_bytes()),
        &Validation::default(),
    )
    .ok()?;
    (data.claims.typ == typ).then_some((data.claims.sub, data.claims.iat))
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

/// Optional auth: `None` when not signed in.
pub struct MaybeUser(pub Option<String>);

impl<S> FromRequestParts<S> for MaybeUser
where
    AppState: FromRef<S>,
    S: Send + Sync,
{
    type Rejection = ApiError;
    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        let state = AppState::from_ref(state);
        let jar = CookieJar::from_headers(&parts.headers);
        let Some(token) = jar.get(COOKIE).map(|c| c.value().to_string()) else {
            return Ok(MaybeUser(None));
        };
        let Some((uid, iat)) = verify_iat(&state, &token, "session") else {
            return Ok(MaybeUser(None));
        };
        // signed out everywhere after this token was issued, or older than the
        // shortest session length any of their workspaces allows
        let row: Option<(i64, Option<i32>)> = sqlx::query_as(
            "SELECT u.sessions_valid_after,
                    (SELECT min(w.session_hours) FROM members m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = u.id)
               FROM users u WHERE u.id = $1 AND u.deactivated_at IS NULL",
        )
        .bind(&uid)
        .fetch_optional(&state.db)
        .await?;
        let Some((valid_after, hours)) = row else { return Ok(MaybeUser(None)) };
        let now = now_ms() / 1000;
        if iat < valid_after || hours.is_some_and(|h| now - iat > h as i64 * 3600) {
            return Ok(MaybeUser(None));
        }
        Ok(MaybeUser(Some(uid)))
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

#[derive(Deserialize)]
pub struct SignUp {
    name: String,
    email: String,
    password: String,
}

#[derive(Deserialize)]
pub struct SignIn {
    email: String,
    password: String,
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
        let header = |n: &str| {
            parts
                .headers
                .get(n)
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.split(',').next())
                .and_then(|v| v.trim().parse::<std::net::IpAddr>().ok())
        };
        let ip = match peer {
            Some(p) if p.is_loopback() || crate::cluster::trusted_proxy(p) => header("x-forwarded-for").or_else(|| header("x-real-ip")).or(Some(p)),
            other => other,
        };
        Ok(ClientIp(ip.map(|i| i.to_string())))
    }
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
    if body.password.len() < 8 {
        return Err(ApiError::BadRequest("Password must be at least 8 characters".into()));
    }
    let taken: Option<(String,)> = sqlx::query_as("SELECT id FROM users WHERE email = $1")
        .bind(&email)
        .fetch_optional(&state.db)
        .await?;
    if taken.is_some() {
        return Err(ApiError::BadRequest("Account already exists".into()));
    }
    let id = new_id();
    let name = if body.name.trim().is_empty() { email.clone() } else { body.name.trim().to_string() };
    sqlx::query("INSERT INTO users (id, created_at, name, email, password_hash) VALUES ($1,$2,$3,$4,$5)")
        .bind(&id)
        .bind(now_ms())
        .bind(&name)
        .bind(&email)
        .bind(hash_password(&body.password)?)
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
    let row: Option<(String, String)> =
        sqlx::query_as("SELECT id, password_hash FROM users WHERE email = $1 AND deactivated_at IS NULL")
            .bind(&email)
            .fetch_optional(&state.db)
            .await?;
    let known = row.as_ref().map(|r| r.0.clone());
    let Some((id, hash)) = row.filter(|(_, h)| verify_password(&body.password, h)).map(|r| (r.0, r.1)) else {
        audit_at(&state.db, known.as_deref(), "auth.signin_failed", json!({ "email": email }), None, ip.as_deref()).await;
        return Err(ApiError::BadRequest("Invalid email or password".into()));
    };
    let _ = hash;
    // 2FA on: the password alone isn't enough; hand out a short ticket for the code step
    let totp: Option<String> = sqlx::query_scalar("SELECT totp_secret FROM users WHERE id = $1")
        .bind(&id)
        .fetch_one(&state.db)
        .await?;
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
    let row: Option<(Option<String>, Option<i64>, Vec<String>, i32, Option<i64>)> = sqlx::query_as(
        "SELECT totp_secret, totp_last_step, mfa_recovery, mfa_failures, mfa_locked_until FROM users WHERE id = $1",
    )
    .bind(uid)
    .fetch_optional(db)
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
            .execute(db)
            .await?;
        return Ok(CodeCheck::Totp);
    }
    let h = crate::mfa::hash_recovery(code);
    if code.trim().len() >= 10 && recovery.contains(&h) {
        sqlx::query("UPDATE users SET mfa_recovery = array_remove(mfa_recovery, $2), mfa_failures = 0, mfa_locked_until = NULL WHERE id = $1")
            .bind(uid)
            .bind(&h)
            .execute(db)
            .await?;
        audit(db, Some(uid), "auth.mfa_recovery_used", json!({ "left": recovery.len() - 1 })).await;
        return Ok(CodeCheck::Recovery);
    }
    let failures = failures + 1;
    let lock = (failures >= MFA_MAX_FAILURES).then_some(now + MFA_LOCK_MS);
    sqlx::query("UPDATE users SET mfa_failures = $2, mfa_locked_until = $3 WHERE id = $1")
        .bind(uid)
        .bind(if lock.is_some() { 0 } else { failures })
        .bind(lock)
        .execute(db)
        .await?;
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
pub async fn ws_ticket(State(state): State<AppState>, AuthUser(uid): AuthUser) -> ApiResult<Json<Value>> {
    Ok(Json(json!({ "ticket": sign(&state, &uid, "ws", WS_TICKET_SECS)? })))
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
