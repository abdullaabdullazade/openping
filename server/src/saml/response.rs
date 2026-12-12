//! Checking a SAML 2.0 Response (HTTP-POST binding) before we believe it.
//!
//! Only data from the verified element is used: either the signed Response
//! (and its single Assertion child) or the signed Assertion itself. A
//! response with several assertions, encrypted assertions, or any unsigned
//! path to an assertion is refused.

use roxmltree::Node;

use super::xmldsig::{self, child, elements, id_of, is, NS_DS};

pub const NS_PROTO: &str = "urn:oasis:names:tc:SAML:2.0:protocol";
pub const NS_ASSERT: &str = "urn:oasis:names:tc:SAML:2.0:assertion";
const SUCCESS: &str = "urn:oasis:names:tc:SAML:2.0:status:Success";
const BEARER: &str = "urn:oasis:names:tc:SAML:2.0:cm:bearer";
const TRANSIENT: &str = "urn:oasis:names:tc:SAML:2.0:nameid-format:transient";
const EMAIL_FORMAT: &str = "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress";
/// Allowed clock difference between us and the identity provider.
pub const SKEW_MS: i64 = 60_000;

/// What the response must match.
pub struct Expect<'a> {
    pub idp_entity_id: &'a str,
    pub sp_entity_id: &'a str,
    pub acs_url: &'a str,
    /// the ID of the AuthnRequest we sent (from our signed cookie)
    pub request_id: &'a str,
    pub certs: &'a [Vec<u8>],
    pub now_ms: i64,
    /// attribute names that override the built-in email / name lists
    pub attr_email: Option<&'a str>,
    pub attr_name: Option<&'a str>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SamlIdentity {
    /// NameID, unless it is transient (changes every login)
    pub subject: Option<String>,
    pub email: Option<String>,
    pub name: Option<String>,
    pub assertion_id: String,
    /// after this the assertion is dead (replay cache can forget it)
    pub expires_at_ms: i64,
}

/// All the text directly inside `n`, trimmed. Every text node counts: a
/// comment is invisible to the signature (canonical form drops it), so
/// "leyla@acmecorp.example<!---->.evil.com" must read as the whole signed value, not
/// the part before the comment (CVE-2017-11427 class).
fn text(n: Option<Node>) -> Option<String> {
    let n = n?;
    let s: String = n.children().filter(|c| c.is_text()).filter_map(|c| c.text()).collect();
    Some(s.trim().to_string()).filter(|s| !s.is_empty())
}

pub fn validate(xml: &str, e: &Expect) -> Result<SamlIdentity, String> {
    let doc = xmldsig::parse(xml)?;
    let resp = doc.root_element();
    if !is(resp, NS_PROTO, "Response") {
        return Err("not a SAML Response".into());
    }
    if resp.attribute("Version") != Some("2.0") {
        return Err("not SAML 2.0".into());
    }
    if let Some(d) = resp.attribute("Destination") {
        if d != e.acs_url {
            return Err(format!("response is for another destination: {d}"));
        }
    }
    if let Some(irt) = resp.attribute("InResponseTo") {
        if irt != e.request_id {
            return Err("response is not for our sign-in request".into());
        }
    }
    if let Some(iss) = text(child(resp, NS_ASSERT, "Issuer")) {
        if iss != e.idp_entity_id {
            return Err(format!("unexpected issuer {iss}"));
        }
    }
    let status = child(resp, NS_PROTO, "Status")
        .and_then(|s| child(s, NS_PROTO, "StatusCode"))
        .and_then(|c| c.attribute("Value"))
        .unwrap_or("");
    if status != SUCCESS {
        return Err(format!("identity provider refused: {status}"));
    }

    // exactly one assertion anywhere in the document, as a direct child
    if doc.descendants().any(|n| is(n, NS_ASSERT, "EncryptedAssertion")) {
        return Err("encrypted assertions are not supported; turn assertion encryption off at the IdP".into());
    }
    if doc.descendants().filter(|n| is(*n, NS_ASSERT, "Assertion")).count() != 1 {
        return Err("expected exactly one assertion".into());
    }
    let assertion = child(resp, NS_ASSERT, "Assertion").ok_or("assertion is not a child of the response")?;

    // every signature present on the response / assertion must verify, and
    // at least one of them must exist
    let resp_sigs: Vec<Node> = elements(resp).filter(|c| is(*c, NS_DS, "Signature")).collect();
    let asr_sigs: Vec<Node> = elements(assertion).filter(|c| is(*c, NS_DS, "Signature")).collect();
    if resp_sigs.len() > 1 || asr_sigs.len() > 1 {
        return Err("more than one signature".into());
    }
    if resp_sigs.is_empty() && asr_sigs.is_empty() {
        return Err("response is not signed".into());
    }
    for s in resp_sigs.iter().chain(asr_sigs.iter()) {
        let signed = xmldsig::verify_enveloped(*s, e.certs)?;
        // by construction the signed node is the parent; keep the invariant explicit
        if signed != resp && signed != assertion {
            return Err("signature covers an unexpected element".into());
        }
    }

    read_assertion(assertion, e)
}

fn read_assertion(a: Node, e: &Expect) -> Result<SamlIdentity, String> {
    if a.attribute("Version") != Some("2.0") {
        return Err("assertion is not SAML 2.0".into());
    }
    let assertion_id = id_of(a).ok_or("assertion has no ID")?.to_string();
    if text(child(a, NS_ASSERT, "Issuer")).as_deref() != Some(e.idp_entity_id) {
        return Err("assertion issuer is not our identity provider".into());
    }

    // Conditions: time window and audience
    let cond = child(a, NS_ASSERT, "Conditions").ok_or("assertion has no Conditions")?;
    let mut expires = i64::MAX;
    if let Some(nb) = cond.attribute("NotBefore") {
        if e.now_ms + SKEW_MS < parse_time(nb)? {
            return Err("assertion is not valid yet (check clocks)".into());
        }
    }
    if let Some(na) = cond.attribute("NotOnOrAfter") {
        let t = parse_time(na)?;
        if e.now_ms - SKEW_MS >= t {
            return Err("assertion has expired".into());
        }
        expires = expires.min(t);
    }
    let restrictions: Vec<Node> = elements(cond).filter(|c| is(*c, NS_ASSERT, "AudienceRestriction")).collect();
    if restrictions.is_empty() {
        return Err("assertion has no audience restriction".into());
    }
    for r in restrictions {
        let ok = elements(r).any(|x| is(x, NS_ASSERT, "Audience") && text(Some(x)).as_deref() == Some(e.sp_entity_id));
        if !ok {
            return Err("assertion is meant for another service".into());
        }
    }

    // Subject: a bearer confirmation for our ACS URL and our request
    let subject = child(a, NS_ASSERT, "Subject").ok_or("assertion has no Subject")?;
    let name_id = child(subject, NS_ASSERT, "NameID").ok_or("assertion has no NameID")?;
    let name_id_value = text(Some(name_id)).ok_or("empty NameID")?;
    let mut confirmed = None;
    for sc in elements(subject).filter(|c| is(*c, NS_ASSERT, "SubjectConfirmation")) {
        if sc.attribute("Method") != Some(BEARER) {
            continue;
        }
        let Some(d) = child(sc, NS_ASSERT, "SubjectConfirmationData") else { continue };
        let Some(na) = d.attribute("NotOnOrAfter") else { continue };
        let na = parse_time(na)?;
        let fresh = e.now_ms - SKEW_MS < na;
        let not_before_ok = match d.attribute("NotBefore") {
            Some(nb) => e.now_ms + SKEW_MS >= parse_time(nb)?,
            None => true,
        };
        if fresh
            && not_before_ok
            && d.attribute("Recipient") == Some(e.acs_url)
            && d.attribute("InResponseTo") == Some(e.request_id)
        {
            confirmed = Some(na);
            break;
        }
    }
    let confirmed = confirmed.ok_or("no valid bearer subject confirmation (recipient, request or time mismatch)")?;
    expires = expires.min(confirmed);

    let authn = child(a, NS_ASSERT, "AuthnStatement").ok_or("assertion has no AuthnStatement")?;
    if let Some(s) = authn.attribute("SessionNotOnOrAfter") {
        if e.now_ms - SKEW_MS >= parse_time(s)? {
            return Err("identity provider session has ended".into());
        }
    }

    let attrs = attributes(a);
    let find = |custom: Option<&str>, names: &[&str]| -> Option<String> {
        let names: Vec<&str> = match custom {
            Some(c) => vec![c],
            None => names.to_vec(),
        };
        attrs.iter().find(|(n, f, _)| names.iter().any(|w| w.eq_ignore_ascii_case(n) || f.eq_ignore_ascii_case(w))).map(|(_, _, v)| v.clone())
    };
    let format = name_id.attribute("Format").unwrap_or("");
    let email = find(e.attr_email, EMAIL_NAMES)
        .or_else(|| (format == EMAIL_FORMAT).then(|| name_id_value.clone()))
        .map(|s| s.trim().to_lowercase());
    let name = find(e.attr_name, DISPLAY_NAMES).or_else(|| {
        let given = find(None, GIVEN_NAMES)?;
        Some(match find(None, SURNAMES) {
            Some(s) => format!("{given} {s}"),
            None => given,
        })
    });
    Ok(SamlIdentity {
        subject: (format != TRANSIENT).then_some(name_id_value),
        email,
        name,
        assertion_id,
        expires_at_ms: expires,
    })
}

const EMAIL_NAMES: &[&str] = &[
    "email",
    "mail",
    "emailaddress",
    "urn:oid:0.9.2342.19200300.100.1.3",
    "urn:oid:1.2.840.113549.1.9.1",
    "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress",
];
const DISPLAY_NAMES: &[&str] = &[
    "displayName",
    "name",
    "cn",
    "urn:oid:2.16.840.1.113730.3.1.241",
    "urn:oid:2.5.4.3",
    "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name",
];
const GIVEN_NAMES: &[&str] =
    &["givenName", "firstName", "urn:oid:2.5.4.42", "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/givenname"];
const SURNAMES: &[&str] =
    &["sn", "surname", "lastName", "urn:oid:2.5.4.4", "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/surname"];

/// (Name, FriendlyName, first value) of each attribute in the assertion.
fn attributes(a: Node) -> Vec<(String, String, String)> {
    elements(a)
        .filter(|s| is(*s, NS_ASSERT, "AttributeStatement"))
        .flat_map(elements)
        .filter(|x| is(*x, NS_ASSERT, "Attribute"))
        .filter_map(|x| {
            let v = elements(x).find(|v| is(*v, NS_ASSERT, "AttributeValue")).and_then(|v| text(Some(v)))?;
            Some((x.attribute("Name").unwrap_or("").into(), x.attribute("FriendlyName").unwrap_or("").into(), v))
        })
        .collect()
}

// ---- xs:dateTime -------------------------------------------------------------------

/// Days since 1970-01-01 of a proleptic Gregorian date (Howard Hinnant).
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + i64::from(m <= 2), m, d)
}

/// "2026-12-05T10:00:00Z", optional fraction, "Z" or "+04:00" → epoch ms.
pub fn parse_time(s: &str) -> Result<i64, String> {
    let bad = || format!("bad time {s:?}");
    let b = s.trim().as_bytes();
    if b.len() < 20 || b[4] != b'-' || b[7] != b'-' || b[10] != b'T' || b[13] != b':' || b[16] != b':' {
        return Err(bad());
    }
    let num = |r: std::ops::Range<usize>| -> Result<i64, String> {
        std::str::from_utf8(&b[r]).ok().filter(|t| t.bytes().all(|c| c.is_ascii_digit())).and_then(|t| t.parse().ok()).ok_or_else(bad)
    };
    let (y, mo, d, h, mi, sec) = (num(0..4)?, num(5..7)?, num(8..10)?, num(11..13)?, num(14..16)?, num(17..19)?);
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) || h > 23 || mi > 59 || sec > 60 {
        return Err(bad());
    }
    let mut i = 19;
    let mut ms = 0i64;
    if b.get(i) == Some(&b'.') {
        i += 1;
        let start = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        if i == start {
            return Err(bad());
        }
        let frac = &s.trim()[start..i];
        ms = format!("{:0<3}", &frac[..frac.len().min(3)]).parse().map_err(|_| bad())?;
    }
    let offset_min = match &b[i..] {
        b"Z" => 0,
        [sign @ (b'+' | b'-'), h1, h2, b':', m1, m2] => {
            let v = |x: &u8, y: &u8| -> Result<i64, String> {
                if x.is_ascii_digit() && y.is_ascii_digit() { Ok(((x - b'0') * 10 + (y - b'0')) as i64) } else { Err(bad()) }
            };
            let m = v(h1, h2)? * 60 + v(m1, m2)?;
            if *sign == b'+' { m } else { -m }
        }
        _ => return Err(bad()),
    };
    let secs = days_from_civil(y, mo, d) * 86_400 + h * 3600 + mi * 60 + sec - offset_min * 60;
    Ok(secs * 1000 + ms)
}

/// epoch ms → "2026-12-05T10:00:00Z"
pub fn format_time(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let (y, m, d) = civil_from_days(secs.div_euclid(86_400));
    let t = secs.rem_euclid(86_400);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", t / 3600, t % 3600 / 60, t % 60)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn times() {
        assert_eq!(parse_time("1970-01-01T00:00:00Z"), Ok(0));
        assert_eq!(parse_time("2026-12-05T10:00:00.5Z"), Ok(1_796_464_800_500));
        assert_eq!(parse_time("2026-12-05T14:00:00+04:00"), parse_time("2026-12-05T10:00:00Z"));
        assert_eq!(parse_time("2000-02-29T23:59:59.999999Z"), Ok(951_868_799_999));
        assert!(parse_time("2026-12-05 10:00:00Z").is_err());
        assert!(parse_time("2026-12-05T10:00:00").is_err());
        assert!(parse_time("2026-13-05T10:00:00Z").is_err());
        assert!(parse_time("2026-12-05T10:00:00.Z").is_err());
        for t in [0, 951_868_799_000, 1_796_464_800_000, 4_102_444_800_000] {
            assert_eq!(parse_time(&format_time(t)), Ok(t));
        }
    }

    // ---- real Keycloak responses (signed by Apache Santuario, independent of
    // our canonicalization), checked at the moment they were issued

    const BOTH: &str = include_str!("testdata/keycloak-both-signed.xml");
    const ASSERTION_ONLY: &str = include_str!("testdata/keycloak-assertion-signed.xml");
    const RESPONSE_ONLY: &str = include_str!("testdata/keycloak-response-signed.xml");
    const UNSIGNED: &str = include_str!("testdata/keycloak-unsigned.xml");
    const EMAIL: &str = "leyla@openping.local";

    fn idp_certs() -> Vec<Vec<u8>> {
        xmldsig::pem_certs(include_str!("testdata/keycloak-idp.crt.pem"))
    }

    /// value of the first `name="..."` attribute in the text
    fn first_attr<'a>(xml: &'a str, name: &str) -> &'a str {
        let start = xml.find(&format!(" {name}=\"")).unwrap() + name.len() + 3;
        &xml[start..start + xml[start..].find('"').unwrap()]
    }

    fn expect<'a>(xml: &'a str, certs: &'a [Vec<u8>]) -> Expect<'a> {
        Expect {
            idp_entity_id: "http://localhost:4290/realms/acmecorp",
            sp_entity_id: "openping-saml",
            acs_url: "http://localhost:4232/api/auth/saml/acs",
            request_id: first_attr(xml, "InResponseTo"),
            certs,
            now_ms: parse_time(first_attr(xml, "IssueInstant")).unwrap() + 2_000,
            attr_email: None,
            attr_name: None,
        }
    }

    fn check(xml: &str) -> Result<SamlIdentity, String> {
        let certs = idp_certs();
        validate(xml, &expect(xml, &certs))
    }

    fn signed_assertion(xml: &str) -> &str {
        let start = xml.find("<saml:Assertion").unwrap();
        let end = xml.find("</saml:Assertion>").unwrap() + "</saml:Assertion>".len();
        &xml[start..end]
    }

    #[test]
    fn accepts_every_keycloak_signing_mode() {
        for xml in [BOTH, ASSERTION_ONLY, RESPONSE_ONLY] {
            let id = check(xml).unwrap();
            assert_eq!(id.email.as_deref(), Some(EMAIL));
            assert_eq!(id.name.as_deref(), Some("Leyla Quliyeva"));
            assert!(id.subject.as_deref().is_some_and(|s| !s.is_empty()));
            assert!(id.assertion_id.starts_with("ID_"));
            assert!(id.expires_at_ms > parse_time(first_attr(xml, "IssueInstant")).unwrap());
        }
    }

    #[test]
    fn rejects_unsigned() {
        assert_eq!(check(UNSIGNED).unwrap_err(), "response is not signed");
    }

    #[test]
    fn rejects_wrong_context() {
        let certs = idp_certs();
        for xml in [BOTH, ASSERTION_ONLY, RESPONSE_ONLY] {
            let ok = expect(xml, &certs);
            assert!(validate(xml, &Expect { request_id: "_other", ..expect(xml, &certs) }).is_err());
            assert!(validate(xml, &Expect { sp_entity_id: "someone-else", ..expect(xml, &certs) }).is_err());
            assert!(validate(xml, &Expect { acs_url: "https://evil/acs", ..expect(xml, &certs) }).is_err());
            assert!(validate(xml, &Expect { idp_entity_id: "https://other-idp", ..expect(xml, &certs) }).is_err());
            // a day later it has expired; an hour early it isn't valid yet
            assert!(validate(xml, &Expect { now_ms: ok.now_ms + 86_400_000, ..expect(xml, &certs) }).is_err());
            assert!(validate(xml, &Expect { now_ms: ok.now_ms - 3_600_000, ..expect(xml, &certs) }).is_err());
            // just inside the clock skew still works
            assert!(validate(xml, &Expect { now_ms: ok.now_ms - 2_000 - SKEW_MS + 1_000, ..expect(xml, &certs) }).is_ok());
        }
    }

    #[test]
    fn rejects_other_certificate() {
        let attacker = xmldsig::pem_certs(include_str!("testdata/attacker.crt.pem"));
        for xml in [BOTH, ASSERTION_ONLY, RESPONSE_ONLY] {
            assert!(validate(xml, &expect(xml, &attacker)).unwrap_err().contains("does not verify"));
        }
    }

    #[test]
    fn rejects_changed_content() {
        for xml in [BOTH, ASSERTION_ONLY, RESPONSE_ONLY] {
            let forged = xml.replace(EMAIL, "demo@openping.local");
            assert!(check(&forged).unwrap_err().contains("digest mismatch"));
            // whitespace inside a signed element counts too
            let forged = xml.replacen("<saml:Subject>", "<saml:Subject> ", 1);
            assert!(check(&forged).is_err());
        }
    }

    #[test]
    fn comment_inside_signed_value_does_not_truncate_it() {
        // comments are outside the signature (exclusive c14n drops them), so
        // this still verifies - and must read as the full address
        for xml in [ASSERTION_ONLY, RESPONSE_ONLY] {
            let injected = xml.replace(&format!(">{EMAIL}<"), ">leyla@<!-- x -->openping.local<");
            assert_ne!(injected, xml);
            assert_eq!(check(&injected).unwrap().email.as_deref(), Some(EMAIL));
        }
    }

    #[test]
    fn rejects_signature_wrapping() {
        let evil = |a: &str| {
            let unsigned = match (a.find("<dsig:Signature"), a.find("</dsig:Signature>")) {
                (Some(start), Some(end)) => format!("{}{}", &a[..start], &a[end + "</dsig:Signature>".len()..]),
                _ => a.to_string(),
            };
            unsigned.replace(EMAIL, "admin@openping.local")
        };
        // signed response + an extra forged assertion, before or after the real one
        let real = signed_assertion(RESPONSE_ONLY);
        let fake = evil(real).replace("ID=\"ID_", "ID=\"FAKE_");
        let before = RESPONSE_ONLY.replacen(real, &format!("{fake}{real}"), 1);
        assert!(check(&before).is_err());
        let after = RESPONSE_ONLY.replacen(real, &format!("{real}{fake}"), 1);
        assert!(check(&after).is_err());

        // signed assertion moved out of the way (into Extensions), forged one in its place
        let real = signed_assertion(ASSERTION_ONLY);
        let fake = evil(real);
        let moved = ASSERTION_ONLY.replacen(real, &fake, 1).replacen(
            "<saml:Issuer>",
            &format!("<samlp:Extensions>{real}</samlp:Extensions><saml:Issuer>"),
            1,
        );
        assert!(check(&moved).is_err());
        // ... or nested inside the forged assertion
        let nested = ASSERTION_ONLY.replacen(real, &fake.replacen("</saml:Assertion>", &format!("{real}</saml:Assertion>"), 1), 1);
        assert!(check(&nested).is_err());
        // forged assertion with a fresh ID, the real signature moved into it
        let sig_start = real.find("<dsig:Signature").unwrap();
        let sig_end = real.find("</dsig:Signature>").unwrap() + "</dsig:Signature>".len();
        let with_sig = fake.replace("ID=\"ID_", "ID=\"X_").replacen("<saml:Subject>", &format!("{}<saml:Subject>", &real[sig_start..sig_end]), 1);
        assert!(check(&ASSERTION_ONLY.replacen(real, &with_sig, 1)).is_err());
    }

    #[test]
    fn rejects_bad_references_and_transforms() {
        let id = first_attr(signed_assertion(ASSERTION_ONLY), "ID");
        // the whole document, or another element, instead of the parent
        let whole = ASSERTION_ONLY.replace(&format!("URI=\"#{id}\""), "URI=\"\"");
        assert!(check(&whole).unwrap_err().contains("reference"));
        let resp_id = first_attr(ASSERTION_ONLY, "ID");
        let other = ASSERTION_ONLY.replace(&format!("URI=\"#{id}\""), &format!("URI=\"#{resp_id}\""));
        assert!(check(&other).unwrap_err().contains("reference"));
        // enveloped-signature transform dropped
        let t = ASSERTION_ONLY.replace(r#"<dsig:Transform Algorithm="http://www.w3.org/2000/09/xmldsig#enveloped-signature"/>"#, "");
        assert!(check(&t).unwrap_err().contains("transforms"));
        // SHA-1 is not accepted
        let sha1 = ASSERTION_ONLY.replace("http://www.w3.org/2001/04/xmldsig-more#rsa-sha256", "http://www.w3.org/2000/09/xmldsig#rsa-sha1");
        assert!(check(&sha1).unwrap_err().contains("not allowed"));
        // a second Reference
        let two = ASSERTION_ONLY.replacen("</dsig:Reference>", "</dsig:Reference><dsig:Reference URI=\"#x\"/>", 1);
        assert!(check(&two).is_err());
    }

    #[test]
    fn rejects_dtd_and_encrypted_and_failure_status() {
        let dtd = format!("<!DOCTYPE samlp:Response [<!ENTITY e \"x\">]>{ASSERTION_ONLY}");
        assert!(check(&dtd).unwrap_err().contains("malformed"));
        let enc = ASSERTION_ONLY.replacen("<saml:Issuer>", "<saml:EncryptedAssertion/><saml:Issuer>", 1);
        assert!(check(&enc).unwrap_err().contains("encrypted"));
        let failed = ASSERTION_ONLY.replace("urn:oasis:names:tc:SAML:2.0:status:Success", "urn:oasis:names:tc:SAML:2.0:status:Requester");
        assert!(check(&failed).unwrap_err().contains("refused"));
    }

    /// Re-sign the assertion with our own key: proves our canonical form and
    /// signing round-trip, and that a valid signature by anyone but the IdP
    /// (with their own cert in KeyInfo) is still refused.
    #[test]
    fn signature_by_another_key_is_refused() {
        use ring::{rand::SystemRandom, signature::{RsaKeyPair, RSA_PKCS1_SHA256}};
        use sha2::{Digest, Sha256};
        let pem = include_str!("testdata/attacker.key.pem");
        let body: String = pem.lines().filter(|l| !l.starts_with("-----")).collect();
        let key = RsaKeyPair::from_pkcs8(&xmldsig::b64(&body).unwrap()).unwrap();
        let attacker_cert = include_str!("testdata/attacker.crt.pem");
        let cert_b64: String = attacker_cert.lines().filter(|l| !l.starts_with("-----")).collect();

        let tag = |xml: &str, name: &str| -> (usize, usize) {
            let open = format!("<dsig:{name}>");
            let s = xml.find(&open).unwrap() + open.len();
            (s, s + xml[s..].find('<').unwrap())
        };
        let mut xml = ASSERTION_ONLY.replace(EMAIL, "admin@openping.local");
        let (s, e) = tag(&xml, "X509Certificate");
        xml.replace_range(s..e, &cert_b64);
        // digest of the changed assertion
        let digest = {
            let doc = xmldsig::parse(&xml).unwrap();
            let a = doc.descendants().find(|n| is(*n, NS_ASSERT, "Assertion")).unwrap();
            let sig = child(a, NS_DS, "Signature").unwrap();
            data_encoding::BASE64.encode(&Sha256::digest(xmldsig::exc_c14n(a, Some(sig.id()), &[]).as_bytes()))
        };
        let (s, e) = tag(&xml, "DigestValue");
        xml.replace_range(s..e, &digest);
        let signature = {
            let doc = xmldsig::parse(&xml).unwrap();
            let si = doc.descendants().find(|n| is(*n, NS_DS, "SignedInfo")).unwrap();
            let mut out = vec![0u8; key.public().modulus_len()];
            key.sign(&RSA_PKCS1_SHA256, &SystemRandom::new(), xmldsig::exc_c14n(si, None, &[]).as_bytes(), &mut out).unwrap();
            data_encoding::BASE64.encode(&out)
        };
        let (s, e) = tag(&xml, "SignatureValue");
        xml.replace_range(s..e, &signature);

        assert!(check(&xml).unwrap_err().contains("does not verify"));
        let theirs = xmldsig::pem_certs(attacker_cert);
        assert_eq!(validate(&xml, &expect(&xml, &theirs)).unwrap().email.as_deref(), Some("admin@openping.local"));
    }

    /// Re-signs testdata/keycloak-*.xml with testdata/idp-key.pem (not checked in - a
    /// throwaway RSA key, regenerate it any time; only the cert it signs is a committed
    /// fixture). Run this whenever the fixtures need to change and a live Keycloak isn't
    /// available:
    ///
    /// ```sh
    /// cd server/src/saml/testdata
    /// openssl genrsa 2048 2>/dev/null | openssl pkcs8 -topk8 -nocrypt > idp-key.pem
    /// openssl req -new -x509 -key idp-key.pem -out keycloak-idp.crt.pem -days 3650 -subj "/CN=acmecorp"
    /// cd ../../../.. && cargo test --manifest-path server/Cargo.toml saml::response::tests::regen_fixtures -- --ignored --nocapture
    /// ```
    #[test]
    #[ignore]
    fn regen_fixtures() {
        use ring::{rand::SystemRandom, signature::{RsaKeyPair, RSA_PKCS1_SHA256}};
        use sha2::{Digest, Sha256};

        let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/src/saml/testdata");
        let key_pem = std::fs::read_to_string(format!("{dir}/idp-key.pem")).expect("generate idp-key.pem first, see this test's doc comment");
        let key_body: String = key_pem.lines().filter(|l| !l.starts_with("-----")).collect();
        let key = RsaKeyPair::from_pkcs8(&xmldsig::b64(&key_body).unwrap()).unwrap();
        let cert_pem = std::fs::read_to_string(format!("{dir}/keycloak-idp.crt.pem")).unwrap();
        let cert_b64: String = cert_pem.lines().filter(|l| !l.starts_with("-----")).collect();

        let sign_element = |xml: &mut String, el_ns: &str, el_local: &str, el_tag: &str| {
            let tag = |xml: &str, name: &str, from: usize| -> (usize, usize) {
                let open = format!("<dsig:{name}>");
                let s = from + xml[from..].find(&open).unwrap() + open.len();
                (s, s + xml[s..].find('<').unwrap())
            };
            // locate this element's own <dsig:Signature> (the first one at or after its start tag)
            let el_start = xml.find(el_tag).unwrap();
            let sig_start = el_start + xml[el_start..].find("<dsig:Signature").unwrap();

            // 1. digest the element (its own Signature is excluded by the enveloped transform)
            let digest = {
                let doc = xmldsig::parse(xml).unwrap();
                let el = doc.descendants().find(|n| is(*n, el_ns, el_local)).unwrap();
                let sig = child(el, NS_DS, "Signature").unwrap();
                data_encoding::BASE64.encode(&Sha256::digest(xmldsig::exc_c14n(el, Some(sig.id()), &[]).as_bytes()))
            };
            let (s, e) = tag(xml, "X509Certificate", sig_start);
            xml.replace_range(s..e, &cert_b64);
            let (s, e) = tag(xml, "DigestValue", sig_start);
            xml.replace_range(s..e, &digest);

            // 2. only now (DigestValue updated) sign SignedInfo
            let sig_info_c14n = {
                let doc = xmldsig::parse(xml).unwrap();
                let el = doc.descendants().find(|n| is(*n, el_ns, el_local)).unwrap();
                let sig = child(el, NS_DS, "Signature").unwrap();
                let si = child(sig, NS_DS, "SignedInfo").unwrap();
                xmldsig::exc_c14n(si, None, &[])
            };
            let mut out = vec![0u8; key.public().modulus_len()];
            key.sign(&RSA_PKCS1_SHA256, &SystemRandom::new(), sig_info_c14n.as_bytes(), &mut out).unwrap();
            let signature = data_encoding::BASE64.encode(&out);
            let (s, e) = tag(xml, "SignatureValue", sig_start);
            xml.replace_range(s..e, &signature);
        };

        let rebrand = |xml: &str| -> String {
            xml.replace("expressbank", "acmecorp").replace("leyla@openslack.local", EMAIL).replace("openslack-saml", "openping-saml")
        };

        for (file, which) in [
            ("keycloak-assertion-signed.xml", &[(NS_ASSERT, "Assertion", "<saml:Assertion ")][..]),
            ("keycloak-response-signed.xml", &[(NS_PROTO, "Response", "<samlp:Response ")][..]),
            (
                "keycloak-both-signed.xml",
                &[(NS_ASSERT, "Assertion", "<saml:Assertion "), (NS_PROTO, "Response", "<samlp:Response ")][..],
            ),
        ] {
            let mut xml = rebrand(&std::fs::read_to_string(format!("{dir}/{file}")).unwrap());
            for (ns, local, el_tag) in which {
                sign_element(&mut xml, ns, local, el_tag);
            }
            std::fs::write(format!("{dir}/{file}"), &xml).unwrap();
            // sanity check: the file we just wrote must validate
            check(&xml).unwrap_or_else(|e| panic!("{file} failed to re-validate after signing: {e}"));
        }

        let unsigned = rebrand(&std::fs::read_to_string(format!("{dir}/keycloak-unsigned.xml")).unwrap());
        std::fs::write(format!("{dir}/keycloak-unsigned.xml"), &unsigned).unwrap();

        println!("fixtures regenerated");
    }
}
