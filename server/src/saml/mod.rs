//! Direct SAML 2.0 single sign-on (service provider), for identity providers
//! that only speak SAML (ADFS, Entra ID, Keycloak, Shibboleth) without an
//! OIDC broker in between. SP-initiated only: HTTP-Redirect binding for the
//! AuthnRequest, HTTP-POST binding for the Response.
//!
//! Env: SAML_SP_ENTITY_ID (our entity id), SAML_ACS_URL (public URL of
//! /api/auth/saml/acs), SAML_IDP_METADATA_URL or SAML_IDP_METADATA_FILE,
//! optional SAML_IDP_CERT_FILE (PEM: pin the signing certificate instead of
//! trusting the metadata's), SAML_IDP_ENTITY_ID (pick one IdP from an
//! aggregate), SAML_LABEL, SAML_ONLY=true (no passwords), SAML_WORKSPACE,
//! SAML_NAMEID_FORMAT, SAML_ATTR_EMAIL / SAML_ATTR_NAME.
//!
//! Signature checking lives in xmldsig.rs, response rules in response.rs.

pub mod response;
pub mod xmldsig;

use std::{
    io::Write,
    sync::OnceLock,
    time::{Duration, Instant},
};

use axum::{
    extract::{Query, State},
    http::header,
    response::{IntoResponse, Redirect, Response},
    Form, Json,
};
use axum_extra::extract::cookie::{Cookie, CookieJar, SameSite};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{
    auth::{audit_at, session_cookie, sign, verify, ClientIp},
    util::now_ms,
    AppState,
};
use xmldsig::{child, elements, is};

const NS_MD: &str = "urn:oasis:names:tc:SAML:2.0:metadata";
const NS_PROTO_ENUM: &str = "urn:oasis:names:tc:SAML:2.0:protocol";
const BINDING_REDIRECT: &str = "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect";
const BINDING_POST: &str = "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST";
const FLOW_COOKIE: &str = "os_saml";
const FLOW_PATH: &str = "/api/auth/saml";
const FLOW_SECS: i64 = 10 * 60;
/// Largest SAMLResponse we read (base64); real ones are a few KB.
const MAX_RESPONSE_B64: usize = 512 * 1024;
const METADATA_TTL: Duration = Duration::from_secs(3600);

#[derive(Clone, Debug)]
pub struct SamlConfig {
    pub sp_entity_id: String,
    pub acs_url: String,
    pub idp_metadata_url: Option<String>,
    pub idp_metadata_file: Option<String>,
    pub idp_cert_file: Option<String>,
    pub idp_entity_id: Option<String>,
    pub label: String,
    pub only: bool,
    pub workspace: Option<String>,
    pub nameid_format: Option<String>,
    pub attr_email: Option<String>,
    pub attr_name: Option<String>,
}

impl SamlConfig {
    pub fn from_env() -> Option<Self> {
        let get = |k: &str| std::env::var(k).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
        let url = get("SAML_IDP_METADATA_URL");
        let file = get("SAML_IDP_METADATA_FILE");
        if url.is_none() && file.is_none() {
            return None;
        }
        Some(SamlConfig {
            sp_entity_id: get("SAML_SP_ENTITY_ID")?,
            acs_url: get("SAML_ACS_URL")?,
            idp_metadata_url: url,
            idp_metadata_file: file,
            idp_cert_file: get("SAML_IDP_CERT_FILE"),
            idp_entity_id: get("SAML_IDP_ENTITY_ID"),
            label: get("SAML_LABEL").unwrap_or_else(|| "Sign in with SAML".into()),
            only: get("SAML_ONLY").is_some_and(|v| v == "true"),
            workspace: get("SAML_WORKSPACE"),
            nameid_format: get("SAML_NAMEID_FORMAT"),
            attr_email: get("SAML_ATTR_EMAIL"),
            attr_name: get("SAML_ATTR_NAME"),
        })
    }
}

// ---- identity provider metadata ------------------------------------------------------

#[derive(Clone, Debug, PartialEq)]
pub struct IdpMeta {
    pub entity_id: String,
    /// SingleSignOnService location for the HTTP-Redirect binding
    pub sso_url: String,
    /// signing certificates (DER); several during a key rollover
    pub certs: Vec<Vec<u8>>,
}

/// Read IdP metadata: the EntityDescriptor with an IDPSSODescriptor (the one
/// named `want` when the file is an aggregate).
pub fn parse_metadata(xml: &str, want: Option<&str>) -> Result<IdpMeta, String> {
    let doc = xmldsig::parse(xml)?;
    let entity = doc
        .descendants()
        .filter(|n| is(*n, NS_MD, "EntityDescriptor"))
        .filter(|n| want.is_none() || n.attribute("entityID") == want)
        .find(|n| child(*n, NS_MD, "IDPSSODescriptor").is_some())
        .ok_or("no identity provider in the metadata")?;
    let idp = child(entity, NS_MD, "IDPSSODescriptor").ok_or("no IDPSSODescriptor")?;
    if !idp.attribute("protocolSupportEnumeration").unwrap_or("").split_whitespace().any(|p| p == NS_PROTO_ENUM) {
        return Err("identity provider does not support SAML 2.0".into());
    }
    let sso_url = elements(idp)
        .filter(|n| is(*n, NS_MD, "SingleSignOnService"))
        .find(|n| n.attribute("Binding") == Some(BINDING_REDIRECT))
        .and_then(|n| n.attribute("Location"))
        .ok_or("identity provider has no HTTP-Redirect sign-in endpoint")?
        .to_string();
    let certs: Vec<Vec<u8>> = elements(idp)
        .filter(|n| is(*n, NS_MD, "KeyDescriptor"))
        .filter(|n| matches!(n.attribute("use"), None | Some("signing")))
        .flat_map(|k| k.descendants().filter(|n| is(*n, xmldsig::NS_DS, "X509Certificate")))
        .filter_map(|c| xmldsig::b64(c.text().unwrap_or("")).ok())
        .collect();
    if certs.is_empty() {
        return Err("identity provider metadata has no signing certificate".into());
    }
    Ok(IdpMeta { entity_id: entity.attribute("entityID").unwrap_or("").to_string(), sso_url, certs })
}

static META: OnceLock<tokio::sync::Mutex<Option<(Instant, IdpMeta)>>> = OnceLock::new();

async fn load_metadata(c: &SamlConfig) -> anyhow::Result<IdpMeta> {
    let xml = match (&c.idp_metadata_file, &c.idp_metadata_url) {
        (Some(f), _) => tokio::fs::read_to_string(f).await?,
        (None, Some(u)) => reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .build()?
            .get(u)
            .send()
            .await?
            .error_for_status()?
            .text()
            .await?,
        _ => anyhow::bail!("no metadata source"),
    };
    let mut meta = parse_metadata(&xml, c.idp_entity_id.as_deref()).map_err(|e| anyhow::anyhow!(e))?;
    if let Some(f) = &c.idp_cert_file {
        let pinned = xmldsig::pem_certs(&tokio::fs::read_to_string(f).await?);
        anyhow::ensure!(!pinned.is_empty(), "SAML_IDP_CERT_FILE has no certificate");
        meta.certs = pinned;
    }
    Ok(meta)
}

/// IdP metadata, cached for an hour. If a refresh fails the last good copy is
/// kept (the IdP being briefly unreachable shouldn't lock everyone out).
async fn idp(c: &SamlConfig) -> anyhow::Result<IdpMeta> {
    let cell = META.get_or_init(Default::default);
    let mut guard = cell.lock().await;
    if let Some((at, m)) = guard.as_ref() {
        if at.elapsed() < METADATA_TTL {
            return Ok(m.clone());
        }
    }
    match load_metadata(c).await {
        Ok(m) => {
            *guard = Some((Instant::now(), m.clone()));
            Ok(m)
        }
        Err(e) => match guard.as_ref() {
            Some((_, m)) => {
                tracing::warn!("saml metadata refresh failed, using the cached copy: {e:#}");
                Ok(m.clone())
            }
            None => Err(e),
        },
    }
}

// ---- routes ---------------------------------------------------------------------------

fn fail(msg: &str) -> Response {
    let mut url = String::from("/auth?sso_error=");
    url.push_str(&crate::files::pct(msg));
    Redirect::to(&url).into_response()
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

/// What the sign-in page shows.
pub async fn config(State(st): State<AppState>) -> Json<Value> {
    let password = !crate::auth::sso_only(&st);
    Json(match &st.cfg.saml {
        Some(s) => json!({ "enabled": true, "label": s.label, "passwordLogin": password }),
        None => json!({ "enabled": false, "passwordLogin": password }),
    })
}

/// Our service provider metadata, for the IdP administrator.
pub async fn metadata(State(st): State<AppState>) -> Response {
    let Some(c) = &st.cfg.saml else { return (axum::http::StatusCode::NOT_FOUND, "SAML is not set up").into_response() };
    let nameid = c.nameid_format.as_deref().map(|f| format!("<md:NameIDFormat>{}</md:NameIDFormat>", xml_escape(f))).unwrap_or_default();
    let xml = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<md:EntityDescriptor xmlns:md="{NS_MD}" entityID="{entity}">
  <md:SPSSODescriptor AuthnRequestsSigned="false" WantAssertionsSigned="true" protocolSupportEnumeration="{NS_PROTO_ENUM}">
    {nameid}<md:AssertionConsumerService Binding="{BINDING_POST}" Location="{acs}" index="0" isDefault="true"/>
  </md:SPSSODescriptor>
</md:EntityDescriptor>
"#,
        entity = xml_escape(&c.sp_entity_id),
        acs = xml_escape(&c.acs_url),
    );
    ([(header::CONTENT_TYPE, "application/samlmetadata+xml")], xml).into_response()
}

#[derive(Serialize, Deserialize)]
struct Flow {
    /// our AuthnRequest ID: the response must answer exactly this request
    request_id: String,
    next: String,
}

#[derive(Deserialize)]
pub struct LoginQuery {
    next: Option<String>,
}

fn authn_request(c: &SamlConfig, meta: &IdpMeta, id: &str, now: i64) -> String {
    let policy = c
        .nameid_format
        .as_deref()
        .map(|f| format!(r#"<samlp:NameIDPolicy Format="{}" AllowCreate="true"/>"#, xml_escape(f)))
        .unwrap_or_default();
    format!(
        r#"<samlp:AuthnRequest xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="{id}" Version="2.0" IssueInstant="{at}" Destination="{dest}" AssertionConsumerServiceURL="{acs}" ProtocolBinding="{BINDING_POST}"><saml:Issuer>{issuer}</saml:Issuer>{policy}</samlp:AuthnRequest>"#,
        at = response::format_time(now),
        dest = xml_escape(&meta.sso_url),
        acs = xml_escape(&c.acs_url),
        issuer = xml_escape(&c.sp_entity_id),
    )
}

/// HTTP-Redirect binding: raw DEFLATE, then base64 (SAML bindings §3.4.4.1).
fn redirect_url(sso_url: &str, request_xml: &str) -> anyhow::Result<String> {
    let mut enc = flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::default());
    enc.write_all(request_xml.as_bytes())?;
    let encoded = data_encoding::BASE64.encode(&enc.finish()?);
    let mut url = reqwest::Url::parse(sso_url)?;
    url.query_pairs_mut().append_pair("SAMLRequest", &encoded);
    Ok(url.to_string())
}

fn flow_cookie(st: &AppState, value: String, max_age: i64) -> Cookie<'static> {
    Cookie::build((FLOW_COOKIE, value))
        .http_only(true)
        .secure(st.cfg.cookie_secure)
        // the IdP posts the response back from its own site: over HTTPS the
        // cookie must be SameSite=None to come along (it is signed, short-lived
        // and only names our request id); plain-HTTP dev setups are same-site
        .same_site(if st.cfg.cookie_secure { SameSite::None } else { SameSite::Lax })
        .path(FLOW_PATH)
        .max_age(time::Duration::seconds(max_age))
        .build()
}

pub async fn login(State(st): State<AppState>, jar: CookieJar, Query(q): Query<LoginQuery>) -> Response {
    let Some(c) = st.cfg.saml.clone() else { return fail("SAML sign-in is not set up") };
    let meta = match idp(&c).await {
        Ok(m) => m,
        Err(e) => {
            tracing::error!("saml metadata: {e:#}");
            return fail("The sign-in service is not reachable. Try again in a moment.");
        }
    };
    let request_id = format!("_{}", crate::util::new_id());
    let flow = Flow { request_id: request_id.clone(), next: crate::oidc::safe_next(q.next.as_deref()) };
    let Ok(token) = sign(&st, &serde_json::to_string(&flow).unwrap_or_default(), "saml", FLOW_SECS) else {
        return fail("Couldn't start sign-in");
    };
    match redirect_url(&meta.sso_url, &authn_request(&c, &meta, &request_id, now_ms())) {
        Ok(url) => (jar.add(flow_cookie(&st, token, FLOW_SECS)), Redirect::to(&url)).into_response(),
        Err(e) => {
            tracing::error!("saml request: {e:#}");
            fail("Couldn't start sign-in")
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct AcsForm {
    #[serde(rename = "SAMLResponse")]
    saml_response: Option<String>,
}

pub async fn acs(State(st): State<AppState>, ClientIp(ip): ClientIp, jar: CookieJar, Form(form): Form<AcsForm>) -> Response {
    let Some(c) = st.cfg.saml.clone() else { return fail("SAML sign-in is not set up") };
    let flow: Option<Flow> = jar
        .get(FLOW_COOKIE)
        .and_then(|k| verify(&st, k.value(), "saml"))
        .and_then(|s| serde_json::from_str(&s).ok());
    let jar = jar.remove(Cookie::build(FLOW_COOKIE).path(FLOW_PATH));
    // no flow cookie: expired, another browser, or an unsolicited (IdP-initiated) post
    let Some(flow) = flow else { return (jar, fail("Sign-in expired. Please try again.")).into_response() };
    let Some(b64) = form.saml_response.filter(|r| r.len() <= MAX_RESPONSE_B64) else {
        return (jar, fail("Sign-in failed")).into_response();
    };

    let result: anyhow::Result<response::SamlIdentity> = async {
        let xml = String::from_utf8(xmldsig::b64(&b64).map_err(|e| anyhow::anyhow!(e))?)?;
        let meta = idp(&c).await?;
        let expect = response::Expect {
            idp_entity_id: &meta.entity_id,
            sp_entity_id: &c.sp_entity_id,
            acs_url: &c.acs_url,
            request_id: &flow.request_id,
            certs: &meta.certs,
            now_ms: now_ms(),
            attr_email: c.attr_email.as_deref(),
            attr_name: c.attr_name.as_deref(),
        };
        let identity = response::validate(&xml, &expect).map_err(|e| anyhow::anyhow!(e))?;
        remember_assertion(&st.db, &identity).await?;
        Ok(identity)
    }
    .await;
    let identity = match result {
        Ok(i) => i,
        Err(e) => {
            tracing::warn!("saml response refused: {e:#}");
            audit_at(&st.db, None, "auth.sso_failed", json!({ "sso": "saml", "reason": e.to_string() }), None, ip.as_deref()).await;
            return (jar, fail("Sign-in failed. Please try again.")).into_response();
        }
    };
    let who = crate::sso::Identity {
        provider: crate::sso::Provider::Saml,
        sub: identity.subject.clone(),
        email: identity.email.clone(),
        email_verified: None,
        name: identity.name.clone(),
    };
    match crate::sso::sign_in(&st, &who, c.workspace.as_deref()).await {
        Ok(uid) => {
            audit_at(&st.db, Some(&uid), "auth.signin", json!({ "sso": "saml" }), None, ip.as_deref()).await;
            let Ok(token) = sign(&st, &uid, "session", crate::auth::SESSION_SECS) else {
                return (jar, fail("Sign-in failed")).into_response();
            };
            (jar.add(session_cookie(&st, token)), Redirect::to(&flow.next)).into_response()
        }
        Err(msg) => (jar, fail(&msg)).into_response(),
    }
}

/// Replay protection: each assertion id is accepted once while it is valid.
async fn remember_assertion(db: &sqlx::PgPool, i: &response::SamlIdentity) -> anyhow::Result<()> {
    let now = now_ms();
    sqlx::query("DELETE FROM saml_used_assertions WHERE expires_at < $1").bind(now).execute(db).await?;
    // keep at least the skew window even if the IdP gave no expiry
    let until = i.expires_at_ms.min(now + 24 * 3600 * 1000).max(now) + response::SKEW_MS;
    let fresh = sqlx::query("INSERT INTO saml_used_assertions (id, expires_at) VALUES ($1,$2) ON CONFLICT DO NOTHING")
        .bind(&i.assertion_id)
        .bind(until)
        .execute(db)
        .await?
        .rows_affected();
    anyhow::ensure!(fresh == 1, "assertion {} was already used (replay)", i.assertion_id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const META: &str = r#"<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="https://idp.example/realms/x">
      <md:IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">
        <md:KeyDescriptor use="encryption"><ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#"><ds:X509Data><ds:X509Certificate>AAAA</ds:X509Certificate></ds:X509Data></ds:KeyInfo></md:KeyDescriptor>
        <md:KeyDescriptor use="signing"><ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#"><ds:X509Data><ds:X509Certificate>
          AQID
        </ds:X509Certificate></ds:X509Data></ds:KeyInfo></md:KeyDescriptor>
        <md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="https://idp.example/post"/>
        <md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="https://idp.example/redirect"/>
      </md:IDPSSODescriptor></md:EntityDescriptor>"#;

    #[test]
    fn reads_metadata() {
        let m = parse_metadata(META, None).unwrap();
        assert_eq!(m.entity_id, "https://idp.example/realms/x");
        assert_eq!(m.sso_url, "https://idp.example/redirect");
        // the encryption key is not trusted for signatures
        assert_eq!(m.certs, vec![vec![1u8, 2, 3]]);
        assert!(parse_metadata(META, Some("https://other")).is_err());
    }

    #[test]
    fn authn_request_redirect_roundtrip() {
        use std::io::Read;
        let c = SamlConfig {
            sp_entity_id: "openping & co".into(),
            acs_url: "https://chat.company.example/api/auth/saml/acs".into(),
            idp_metadata_url: None,
            idp_metadata_file: None,
            idp_cert_file: None,
            idp_entity_id: None,
            label: String::new(),
            only: false,
            workspace: None,
            nameid_format: None,
            attr_email: None,
            attr_name: None,
        };
        let meta = parse_metadata(META, None).unwrap();
        let xml = authn_request(&c, &meta, "_abc", 0);
        assert!(xml.contains(r#"ID="_abc""#) && xml.contains("openping &amp; co") && xml.contains("1970-01-01T00:00:00Z"));
        let url = reqwest::Url::parse(&redirect_url(&meta.sso_url, &xml).unwrap()).unwrap();
        let (_, v) = url.query_pairs().find(|(k, _)| k == "SAMLRequest").unwrap();
        let raw = data_encoding::BASE64.decode(v.as_bytes()).unwrap();
        let mut out = String::new();
        flate2::read::DeflateDecoder::new(&raw[..]).read_to_string(&mut out).unwrap();
        assert_eq!(out, xml);
        xmldsig::parse(&out).unwrap();
    }
}
