//! Single sign-on with any OpenID Connect provider (Keycloak in front of
//! Active Directory, ADFS, Entra ID): authorization code flow + PKCE.
//!
//! Env: OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET, OIDC_REDIRECT_URL
//! (public URL of /api/auth/oidc/callback), optional OIDC_LABEL ("Sign in with
//! …"), OIDC_ONLY=true (turn password sign-in off), OIDC_WORKSPACE (workspace
//! id new SSO users join), OIDC_IDP_MFA=true (the IdP enforces MFA, so it
//! satisfies a workspace's "Require 2FA" when OIDC_ONLY is on).

use axum::{
    extract::{Query, State},
    response::{IntoResponse, Redirect, Response},
    Json,
};
use axum_extra::extract::cookie::{Cookie, CookieJar, SameSite};
use data_encoding::BASE64URL_NOPAD;
use jsonwebtoken::{decode, decode_header, Algorithm, DecodingKey, Validation};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::{
    auth::{audit_at, session_cookie, sign, verify, ClientIp},
    AppState,
};

#[derive(Clone, Debug)]
pub struct OidcConfig {
    pub issuer: String,
    pub client_id: String,
    pub client_secret: String,
    pub redirect_url: String,
    pub label: String,
    pub only: bool,
    pub workspace: Option<String>,
    pub idp_mfa: bool,
}

impl OidcConfig {
    pub fn from_env() -> Option<Self> {
        let get = |k: &str| std::env::var(k).ok().filter(|v| !v.trim().is_empty());
        Some(OidcConfig {
            issuer: get("OIDC_ISSUER")?.trim_end_matches('/').to_string(),
            client_id: get("OIDC_CLIENT_ID")?,
            client_secret: get("OIDC_CLIENT_SECRET").unwrap_or_default(),
            redirect_url: get("OIDC_REDIRECT_URL")?,
            label: get("OIDC_LABEL").unwrap_or_else(|| "Sign in with SSO".into()),
            only: get("OIDC_ONLY").is_some_and(|v| v == "true"),
            workspace: get("OIDC_WORKSPACE"),
            idp_mfa: get("OIDC_IDP_MFA").is_some_and(|v| v == "true"),
        })
    }
}

/// True when passwords are off and SSO logins count as two-factor.
pub fn idp_mfa_counts(st: &AppState) -> bool {
    st.cfg.oidc.as_ref().is_some_and(|o| o.only && o.idp_mfa)
}

const FLOW_COOKIE: &str = "os_oidc";
const FLOW_SECS: i64 = 10 * 60;

#[derive(Serialize, Deserialize)]
struct Flow {
    state: String,
    nonce: String,
    verifier: String,
    next: String,
}

fn random(n: usize) -> String {
    use rand::RngCore;
    let mut b = vec![0u8; n];
    rand::thread_rng().fill_bytes(&mut b);
    BASE64URL_NOPAD.encode(&b)
}

fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(10))
        .build()
        .expect("http client")
}

#[derive(Deserialize)]
struct Discovery {
    issuer: String,
    authorization_endpoint: String,
    token_endpoint: String,
    jwks_uri: String,
}

async fn discover(o: &OidcConfig) -> anyhow::Result<Discovery> {
    let d: Discovery = client()
        .get(format!("{}/.well-known/openid-configuration", o.issuer))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    anyhow::ensure!(d.issuer.trim_end_matches('/') == o.issuer, "issuer mismatch: {}", d.issuer);
    Ok(d)
}

/// Only same-site paths (no open redirect).
pub(crate) fn safe_next(next: Option<&str>) -> String {
    match next {
        Some(n) if n.starts_with('/') && !n.starts_with("//") && !n.contains('\\') => n.to_string(),
        _ => "/".into(),
    }
}

fn fail(msg: &str) -> Response {
    let mut url = String::from("/auth?sso_error=");
    url.push_str(&crate::files::pct(msg));
    Redirect::to(&url).into_response()
}

/// What the sign-in page shows.
pub async fn config(State(st): State<AppState>) -> Json<Value> {
    Json(match &st.cfg.oidc {
        Some(o) => json!({ "enabled": true, "label": o.label, "passwordLogin": !crate::auth::sso_only(&st) }),
        None => json!({ "enabled": false, "passwordLogin": !crate::auth::sso_only(&st) }),
    })
}

#[derive(Deserialize)]
pub struct StartQuery {
    next: Option<String>,
}

pub async fn start(State(st): State<AppState>, jar: CookieJar, Query(q): Query<StartQuery>) -> Response {
    let Some(o) = st.cfg.oidc.clone() else { return fail("Single sign-on is not set up") };
    let d = match discover(&o).await {
        Ok(d) => d,
        Err(e) => {
            tracing::error!("oidc discovery: {e:#}");
            return fail("The sign-in service is not reachable. Try again in a moment.");
        }
    };
    let flow = Flow { state: random(24), nonce: random(24), verifier: random(48), next: safe_next(q.next.as_deref()) };
    let challenge = BASE64URL_NOPAD.encode(&Sha256::digest(flow.verifier.as_bytes()));
    let Ok(token) = sign(&st, &serde_json::to_string(&flow).unwrap_or_default(), "oidc", FLOW_SECS) else {
        return fail("Couldn't start sign-in");
    };
    let cookie = Cookie::build((FLOW_COOKIE, token))
        .http_only(true)
        .secure(st.cfg.cookie_secure)
        // the IdP sends the browser back with a top-level GET: Lax is enough
        .same_site(SameSite::Lax)
        .path("/api/auth/oidc")
        .max_age(time::Duration::seconds(FLOW_SECS))
        .build();
    let mut url = reqwest::Url::parse(&d.authorization_endpoint).expect("authorization endpoint");
    url.query_pairs_mut()
        .append_pair("response_type", "code")
        .append_pair("client_id", &o.client_id)
        .append_pair("redirect_uri", &o.redirect_url)
        .append_pair("scope", "openid email profile")
        .append_pair("state", &flow.state)
        .append_pair("nonce", &flow.nonce)
        .append_pair("code_challenge", &challenge)
        .append_pair("code_challenge_method", "S256");
    (jar.add(cookie), Redirect::to(url.as_str())).into_response()
}

#[derive(Deserialize)]
pub struct CallbackQuery {
    code: Option<String>,
    state: Option<String>,
    error: Option<String>,
    error_description: Option<String>,
}

#[derive(Deserialize)]
struct IdClaims {
    sub: String,
    nonce: Option<String>,
    email: Option<String>,
    email_verified: Option<bool>,
    name: Option<String>,
    preferred_username: Option<String>,
}

async fn verify_id_token(o: &OidcConfig, d: &Discovery, id_token: &str, nonce: &str) -> anyhow::Result<IdClaims> {
    let header = decode_header(id_token)?;
    let jwks: Value = client().get(&d.jwks_uri).send().await?.error_for_status()?.json().await?;
    let keys = jwks["keys"].as_array().cloned().unwrap_or_default();
    let jwk = keys
        .iter()
        .find(|k| header.kid.is_none() || k["kid"].as_str() == header.kid.as_deref())
        .ok_or_else(|| anyhow::anyhow!("no signing key"))?;
    let key = match header.alg {
        Algorithm::RS256 | Algorithm::RS384 | Algorithm::RS512 | Algorithm::PS256 | Algorithm::PS384 | Algorithm::PS512 => {
            DecodingKey::from_rsa_components(jwk["n"].as_str().unwrap_or(""), jwk["e"].as_str().unwrap_or(""))?
        }
        Algorithm::ES256 | Algorithm::ES384 => {
            DecodingKey::from_ec_components(jwk["x"].as_str().unwrap_or(""), jwk["y"].as_str().unwrap_or(""))?
        }
        a => anyhow::bail!("unsupported id_token algorithm {a:?}"),
    };
    let mut v = Validation::new(header.alg);
    v.set_issuer(&[&d.issuer]);
    v.set_audience(&[&o.client_id]);
    v.leeway = 60;
    let claims = decode::<IdClaims>(id_token, &key, &v)?.claims;
    anyhow::ensure!(claims.nonce.as_deref() == Some(nonce), "nonce mismatch");
    Ok(claims)
}

pub async fn callback(
    State(st): State<AppState>,
    ClientIp(ip): ClientIp,
    jar: CookieJar,
    Query(q): Query<CallbackQuery>,
) -> Response {
    let Some(o) = st.cfg.oidc.clone() else { return fail("Single sign-on is not set up") };
    // the flow saved at /start, in our signed short-lived cookie; `state` must
    // match it (CSRF / login-injection check)
    let flow: Option<Flow> = jar
        .get(FLOW_COOKIE)
        .and_then(|c| verify(&st, c.value(), "oidc"))
        .and_then(|s| serde_json::from_str::<Flow>(&s).ok())
        .filter(|f| q.state.as_deref() == Some(f.state.as_str()));
    let jar = jar.remove(Cookie::build(FLOW_COOKIE).path("/api/auth/oidc"));
    if let Some(e) = q.error {
        tracing::warn!("oidc error from provider: {e} {}", q.error_description.unwrap_or_default());
        return (jar, fail("Sign-in was cancelled or refused")).into_response();
    }
    let Some(flow) = flow else { return (jar, fail("Sign-in expired. Please try again.")).into_response() };
    let Some(code) = q.code else { return (jar, fail("Sign-in failed")).into_response() };

    let result: anyhow::Result<IdClaims> = async {
        let d = discover(&o).await?;
        let mut form = vec![
            ("grant_type", "authorization_code".to_string()),
            ("code", code),
            ("redirect_uri", o.redirect_url.clone()),
            ("client_id", o.client_id.clone()),
            ("code_verifier", flow.verifier.clone()),
        ];
        if !o.client_secret.is_empty() {
            form.push(("client_secret", o.client_secret.clone()));
        }
        let tok: Value = client().post(&d.token_endpoint).form(&form).send().await?.error_for_status()?.json().await?;
        let id_token = tok["id_token"].as_str().ok_or_else(|| anyhow::anyhow!("no id_token"))?;
        verify_id_token(&o, &d, id_token, &flow.nonce).await
    }
    .await;
    let claims = match result {
        Ok(c) => c,
        Err(e) => {
            tracing::error!("oidc callback: {e:#}");
            audit_at(&st.db, None, "auth.sso_failed", json!({ "reason": e.to_string() }), None, ip.as_deref()).await;
            return (jar, fail("Sign-in failed. Please try again.")).into_response();
        }
    };
    match sign_in_user(&st, &o, &claims).await {
        Ok(uid) => {
            audit_at(&st.db, Some(&uid), "auth.signin", json!({ "sso": true }), None, ip.as_deref()).await;
            let Ok(token) = sign(&st, &uid, "session", crate::auth::SESSION_SECS) else {
                return (jar, fail("Sign-in failed")).into_response();
            };
            (jar.add(session_cookie(&st, token)), Redirect::to(&flow.next)).into_response()
        }
        Err(msg) => (jar, fail(&msg)).into_response(),
    }
}

/// Find or create the account for this identity (shared with SAML, sso.rs).
async fn sign_in_user(st: &AppState, o: &OidcConfig, c: &IdClaims) -> Result<String, String> {
    let identity = crate::sso::Identity {
        provider: crate::sso::Provider::Oidc,
        sub: Some(c.sub.clone()),
        email: c.email.clone(),
        email_verified: c.email_verified,
        name: c.name.clone().or_else(|| c.preferred_username.clone()),
    };
    crate::sso::sign_in(st, &identity, o.workspace.as_deref()).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn next_is_same_site_only() {
        assert_eq!(safe_next(Some("/workspace/ws_main")), "/workspace/ws_main");
        assert_eq!(safe_next(Some("//evil.example")), "/");
        assert_eq!(safe_next(Some("https://evil.example")), "/");
        assert_eq!(safe_next(Some("/\\evil.example")), "/");
        assert_eq!(safe_next(None), "/");
    }
}
