//! The small part of XML Signature that SAML needs, implemented strictly:
//! enveloped signatures, Exclusive XML Canonicalization 1.0 (without
//! comments), RSA / ECDSA with SHA-256 or stronger.
//!
//! Security rules (XML signature wrapping defence):
//! - a signature only ever vouches for its own parent element, and the single
//!   Reference must point at that parent's ID;
//! - IDs must be unique in the whole document;
//! - the caller gets back the verified node itself and reads data only from
//!   it (never looks an element up again by ID);
//! - the key comes from configuration (IdP metadata), never from KeyInfo;
//! - anything unexpected (other transforms, several references, SHA-1, DTDs)
//!   is refused rather than interpreted.

use std::collections::BTreeSet;

use roxmltree::{Document, Node, NodeId};
use sha2::{Digest, Sha256, Sha512};

pub const NS_DS: &str = "http://www.w3.org/2000/09/xmldsig#";
const NS_EXC: &str = "http://www.w3.org/2001/10/xml-exc-c14n#";
const ALG_EXC_C14N: &str = "http://www.w3.org/2001/10/xml-exc-c14n#";
const ALG_ENVELOPED: &str = "http://www.w3.org/2000/09/xmldsig#enveloped-signature";

/// Parse untrusted XML: no DTDs (no entity expansion / XXE), bounded size.
pub fn parse(xml: &str) -> Result<Document<'_>, String> {
    let opts = roxmltree::ParsingOptions { allow_dtd: false, nodes_limit: 100_000, entity_resolver: None };
    Document::parse_with_options(xml, opts).map_err(|e| format!("malformed XML: {e}"))
}

// ---- Exclusive XML Canonicalization 1.0 ------------------------------------------

/// The element's qualified name exactly as written (roxmltree resolves
/// namespaces but canonical form keeps the original prefix).
fn elem_qname<'a>(n: Node<'a, '_>) -> &'a str {
    let text = n.document().input_text();
    let rest = &text[n.range().start + 1..];
    let end = rest.find(|c: char| c.is_ascii_whitespace() || c == '/' || c == '>').unwrap_or(rest.len());
    &rest[..end]
}

fn prefix_of(qname: &str) -> &str {
    qname.split_once(':').map(|(p, _)| p).unwrap_or("")
}

fn ns_uri<'a>(n: Node<'a, '_>, prefix: &str) -> &'a str {
    if prefix.is_empty() {
        n.default_namespace().unwrap_or("")
    } else {
        n.lookup_namespace_uri(Some(prefix)).unwrap_or("")
    }
}

fn escape_text(s: &str, out: &mut String) {
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '\r' => out.push_str("&#xD;"),
            c => out.push(c),
        }
    }
}

fn escape_attr(s: &str, out: &mut String) {
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '"' => out.push_str("&quot;"),
            '\t' => out.push_str("&#x9;"),
            '\n' => out.push_str("&#xA;"),
            '\r' => out.push_str("&#xD;"),
            c => out.push(c),
        }
    }
}

/// Exclusive canonical form of the subtree at `node`, leaving out the
/// element `exclude` (the enveloped signature) and everything inside it.
/// `inclusive` is the InclusiveNamespaces PrefixList ("#default" = xmlns).
pub fn exc_c14n(node: Node, exclude: Option<NodeId>, inclusive: &[String]) -> String {
    let mut out = String::new();
    write_element(node, exclude, inclusive, &[], &mut out);
    out
}

/// `rendered`: namespace declarations (prefix, uri) already output by
/// ancestors in the canonical form, innermost last. "" = default namespace.
fn write_element(n: Node, exclude: Option<NodeId>, inclusive: &[String], rendered: &[(String, String)], out: &mut String) {
    let doc_text = n.document().input_text();
    let qname = elem_qname(n);

    // namespaces this element visibly uses, plus PrefixList ones in scope
    let mut wanted: BTreeSet<&str> = BTreeSet::new();
    wanted.insert(prefix_of(qname));
    for a in n.attributes() {
        let p = prefix_of(&doc_text[a.range_qname()]);
        if !p.is_empty() {
            wanted.insert(p);
        }
    }
    for p in inclusive {
        let p = if p == "#default" { "" } else { p.as_str() };
        if p.is_empty() || n.lookup_namespace_uri(Some(p)).is_some() {
            wanted.insert(p);
        }
    }

    out.push('<');
    out.push_str(qname);
    let mut mine: Vec<(String, String)> = Vec::new();
    // BTreeSet order: default namespace ("") first, then prefixes A-Z
    for p in wanted {
        if p == "xml" || p == "xmlns" {
            continue;
        }
        let uri = ns_uri(n, p);
        let current = rendered.iter().rev().find(|(rp, _)| rp == p).map(|(_, u)| u.as_str());
        let emit = if p.is_empty() { uri != current.unwrap_or("") } else { current != Some(uri) };
        if !emit {
            continue;
        }
        if p.is_empty() {
            out.push_str(" xmlns=\"");
        } else {
            out.push_str(" xmlns:");
            out.push_str(p);
            out.push_str("=\"");
        }
        escape_attr(uri, out);
        out.push('"');
        mine.push((p.to_string(), uri.to_string()));
    }

    // attributes sorted by (namespace URI, local name); no namespace first
    let mut attrs: Vec<(&str, &str, &str, &str)> = n
        .attributes()
        .map(|a| (a.namespace().unwrap_or(""), a.name(), &doc_text[a.range_qname()], a.value()))
        .collect();
    attrs.sort_by(|x, y| (x.0, x.1).cmp(&(y.0, y.1)));
    for (_, _, q, v) in attrs {
        out.push(' ');
        out.push_str(q);
        out.push_str("=\"");
        escape_attr(v, out);
        out.push('"');
    }
    out.push('>');

    let mut scope: Vec<(String, String)>;
    let inner: &[(String, String)] = if mine.is_empty() {
        rendered
    } else {
        scope = rendered.to_vec();
        scope.append(&mut mine);
        &scope
    };
    for child in n.children() {
        if child.is_element() {
            if Some(child.id()) != exclude {
                write_element(child, exclude, inclusive, inner, out);
            }
        } else if child.is_text() {
            escape_text(child.text().unwrap_or(""), out);
        } else if let Some(pi) = child.pi() {
            out.push_str("<?");
            out.push_str(pi.target);
            if let Some(v) = pi.value.filter(|v| !v.is_empty()) {
                out.push(' ');
                out.push_str(v);
            }
            out.push_str("?>");
        }
        // comments are dropped (canonicalization without comments)
    }
    out.push_str("</");
    out.push_str(qname);
    out.push('>');
}

// ---- signature verification ------------------------------------------------------

pub fn is(n: Node, ns: &str, local: &str) -> bool {
    n.is_element() && n.tag_name().namespace() == Some(ns) && n.tag_name().name() == local
}

/// The element children of `n`, ignoring whitespace and comments.
pub fn elements<'a, 'i>(n: Node<'a, 'i>) -> impl Iterator<Item = Node<'a, 'i>> {
    n.children().filter(|c| c.is_element())
}

pub fn child<'a, 'i>(n: Node<'a, 'i>, ns: &str, local: &str) -> Option<Node<'a, 'i>> {
    elements(n).find(|c| is(*c, ns, local))
}

/// InclusiveNamespaces PrefixList of a CanonicalizationMethod / Transform.
fn prefix_list(method: Node) -> Vec<String> {
    child(method, NS_EXC, "InclusiveNamespaces")
        .and_then(|i| i.attribute("PrefixList"))
        .map(|l| l.split_ascii_whitespace().map(String::from).collect())
        .unwrap_or_default()
}

pub fn b64(text: &str) -> Result<Vec<u8>, String> {
    let clean: String = text.chars().filter(|c| !c.is_ascii_whitespace()).collect();
    data_encoding::BASE64.decode(clean.as_bytes()).map_err(|_| "bad base64".to_string())
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum SigAlg {
    RsaSha256,
    RsaSha512,
    EcdsaSha256,
    EcdsaSha384,
}

fn sig_alg(uri: &str) -> Result<SigAlg, String> {
    Ok(match uri {
        "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256" => SigAlg::RsaSha256,
        "http://www.w3.org/2001/04/xmldsig-more#rsa-sha512" => SigAlg::RsaSha512,
        "http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256" => SigAlg::EcdsaSha256,
        "http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha384" => SigAlg::EcdsaSha384,
        other => return Err(format!("signature algorithm not allowed: {other}")),
    })
}

fn digest(uri: &str, data: &[u8]) -> Result<Vec<u8>, String> {
    Ok(match uri {
        "http://www.w3.org/2001/04/xmlenc#sha256" => Sha256::digest(data).to_vec(),
        "http://www.w3.org/2001/04/xmlenc#sha512" => Sha512::digest(data).to_vec(),
        other => return Err(format!("digest algorithm not allowed: {other}")),
    })
}

/// The ID attribute of a SAML element (SAML 2.0 uses "ID").
pub fn id_of<'a>(n: Node<'a, '_>) -> Option<&'a str> {
    n.attribute("ID").filter(|v| !v.is_empty())
}

/// How many elements in the document carry this id in an ID-like attribute.
fn id_count(doc: &Document, id: &str) -> usize {
    doc.descendants()
        .filter(|n| n.is_element())
        .filter(|n| ["ID", "Id", "id"].iter().any(|a| n.attribute(*a) == Some(id)))
        .count()
}

/// Verify the enveloped signature `sig` with one of the trusted certificates
/// (DER). Returns the element it signs: `sig`'s parent. Every check must pass.
pub fn verify_enveloped<'a, 'i>(sig: Node<'a, 'i>, certs: &[Vec<u8>]) -> Result<Node<'a, 'i>, String> {
    if !is(sig, NS_DS, "Signature") {
        return Err("not a ds:Signature".into());
    }
    let signed = sig.parent_element().ok_or("signature has no parent")?;
    let mut kids = elements(sig);
    let signed_info = kids.next().filter(|n| is(*n, NS_DS, "SignedInfo")).ok_or("SignedInfo missing")?;
    let sig_value = kids.next().filter(|n| is(*n, NS_DS, "SignatureValue")).ok_or("SignatureValue missing")?;

    // SignedInfo: CanonicalizationMethod, SignatureMethod, exactly one Reference
    let mut si = elements(signed_info);
    let c14n = si.next().filter(|n| is(*n, NS_DS, "CanonicalizationMethod")).ok_or("CanonicalizationMethod missing")?;
    if c14n.attribute("Algorithm") != Some(ALG_EXC_C14N) {
        return Err("only exclusive canonicalization is accepted".into());
    }
    let method = si.next().filter(|n| is(*n, NS_DS, "SignatureMethod")).ok_or("SignatureMethod missing")?;
    let alg = sig_alg(method.attribute("Algorithm").unwrap_or(""))?;
    let reference = si.next().filter(|n| is(*n, NS_DS, "Reference")).ok_or("Reference missing")?;
    if si.next().is_some() {
        return Err("exactly one Reference is accepted".into());
    }

    // the reference must point at the signature's own parent, by a unique id
    let id = id_of(signed).ok_or("signed element has no ID")?;
    if reference.attribute("URI") != Some(&format!("#{id}")) {
        return Err("signature does not reference its parent element".into());
    }
    if id_count(sig.document(), id) != 1 {
        return Err("duplicate ID in document".into());
    }

    // Transforms: enveloped-signature then exclusive c14n, nothing else
    let mut r = elements(reference);
    let transforms = r.next().filter(|n| is(*n, NS_DS, "Transforms")).ok_or("Transforms missing")?;
    let t: Vec<Node> = elements(transforms).collect();
    let ok_transforms = t.len() == 2
        && t.iter().all(|x| is(*x, NS_DS, "Transform"))
        && t[0].attribute("Algorithm") == Some(ALG_ENVELOPED)
        && t[1].attribute("Algorithm") == Some(ALG_EXC_C14N);
    if !ok_transforms {
        return Err("unsupported reference transforms".into());
    }
    let digest_method = r.next().filter(|n| is(*n, NS_DS, "DigestMethod")).ok_or("DigestMethod missing")?;
    let digest_value = r.next().filter(|n| is(*n, NS_DS, "DigestValue")).ok_or("DigestValue missing")?;

    let canonical = exc_c14n(signed, Some(sig.id()), &prefix_list(t[1]));
    let actual = digest(digest_method.attribute("Algorithm").unwrap_or(""), canonical.as_bytes())?;
    let expected = b64(digest_value.text().unwrap_or(""))?;
    if actual != expected {
        return Err("digest mismatch (signed content was changed)".into());
    }

    let signed_info_c14n = exc_c14n(signed_info, None, &prefix_list(c14n));
    let signature = b64(sig_value.text().unwrap_or(""))?;
    if certs.iter().any(|c| verify_with_cert(c, alg, signed_info_c14n.as_bytes(), &signature).is_ok()) {
        Ok(signed)
    } else {
        Err("signature value does not verify with the identity provider's certificate".into())
    }
}

fn verify_with_cert(cert_der: &[u8], alg: SigAlg, msg: &[u8], sig: &[u8]) -> Result<(), String> {
    use ring::signature as rs;
    let key = spki_of_cert(cert_der)?;
    let verifier: &dyn rs::VerificationAlgorithm = match (alg, key.kind) {
        (SigAlg::RsaSha256, KeyKind::Rsa) => &rs::RSA_PKCS1_2048_8192_SHA256,
        (SigAlg::RsaSha512, KeyKind::Rsa) => &rs::RSA_PKCS1_2048_8192_SHA512,
        (SigAlg::EcdsaSha256, KeyKind::P256) => &rs::ECDSA_P256_SHA256_FIXED,
        (SigAlg::EcdsaSha384, KeyKind::P384) => &rs::ECDSA_P384_SHA384_FIXED,
        _ => return Err("key type does not match the signature algorithm".into()),
    };
    rs::UnparsedPublicKey::new(verifier, key.bits).verify(msg, sig).map_err(|_| "bad signature".into())
}

// ---- minimal X.509 reading (just the public key) -------------------------------

#[derive(Clone, Copy, Debug, PartialEq)]
enum KeyKind {
    Rsa,
    P256,
    P384,
}

struct PublicKey<'a> {
    kind: KeyKind,
    /// RSAPublicKey DER for RSA, the uncompressed point for EC (ring's formats)
    bits: &'a [u8],
}

/// One DER TLV: (tag, contents, rest).
fn der(input: &[u8]) -> Result<(u8, &[u8], &[u8]), String> {
    let bad = || "malformed certificate".to_string();
    let (&tag, rest) = input.split_first().ok_or_else(bad)?;
    let (&first, rest) = rest.split_first().ok_or_else(bad)?;
    let (len, rest) = if first < 0x80 {
        (first as usize, rest)
    } else {
        let n = (first & 0x7f) as usize;
        if n == 0 || n > 4 || rest.len() < n {
            return Err(bad());
        }
        let len = rest[..n].iter().fold(0usize, |acc, b| (acc << 8) | *b as usize);
        (len, &rest[n..])
    };
    if rest.len() < len {
        return Err(bad());
    }
    Ok((tag, &rest[..len], &rest[len..]))
}

const OID_RSA: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01];
const OID_EC: &[u8] = &[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01];
const OID_P256: &[u8] = &[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07];
const OID_P384: &[u8] = &[0x2b, 0x81, 0x04, 0x00, 0x22];

fn spki_of_cert(cert: &[u8]) -> Result<PublicKey<'_>, String> {
    let bad = || "unsupported certificate".to_string();
    let (_, cert_body, _) = der(cert)?; // Certificate SEQUENCE
    let (_, mut tbs, _) = der(cert_body)?; // tbsCertificate SEQUENCE
    // [0] version (optional), serial, signature alg, issuer, validity, subject
    let (tag, _, rest) = der(tbs)?;
    if tag == 0xa0 {
        tbs = rest;
    }
    for _ in 0..5 {
        tbs = der(tbs)?.2;
    }
    let (tag, spki, _) = der(tbs)?;
    if tag != 0x30 {
        return Err(bad());
    }
    let (_, alg, rest) = der(spki)?;
    let (tag, bits, _) = der(rest)?;
    if tag != 0x03 || bits.first() != Some(&0) {
        return Err(bad());
    }
    let bits = &bits[1..];
    let (_, oid, params) = der(alg)?;
    let kind = if oid == OID_RSA {
        KeyKind::Rsa
    } else if oid == OID_EC {
        match der(params)?.1 {
            p if p == OID_P256 => KeyKind::P256,
            p if p == OID_P384 => KeyKind::P384,
            _ => return Err(bad()),
        }
    } else {
        return Err(bad());
    };
    Ok(PublicKey { kind, bits })
}

/// DER certificates from PEM text (several allowed, for key rollover).
pub fn pem_certs(pem: &str) -> Vec<Vec<u8>> {
    let mut out = Vec::new();
    let mut rest = pem;
    while let Some(start) = rest.find("-----BEGIN CERTIFICATE-----") {
        let body = &rest[start + 27..];
        let Some(end) = body.find("-----END CERTIFICATE-----") else { break };
        if let Ok(der) = b64(&body[..end]) {
            out.push(der);
        }
        rest = &body[end..];
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn c14n_of(xml: &str, path: &[&str]) -> String {
        let doc = parse(xml).unwrap();
        let mut n = doc.root_element();
        for p in path {
            n = elements(n).find(|c| c.tag_name().name() == *p).unwrap();
        }
        exc_c14n(n, None, &[])
    }

    #[test]
    fn c14n_basics() {
        // empty elements expanded, attributes sorted, whitespace kept, comments and PIs
        let xml = "<?xml version=\"1.0\"?><a  b=\"2\"   a='1'><!-- c --><e/>\n <?pi  data?></a>";
        assert_eq!(c14n_of(xml, &[]), "<a a=\"1\" b=\"2\"><e></e>\n <?pi data?></a>");
    }

    #[test]
    fn c14n_escaping() {
        let xml = "<a t=\"&lt;&amp;&quot;&#9;&#10;&#13;'&gt;\">x &lt; &amp; &gt; &#13; \" '<![CDATA[<y>]]></a>";
        assert_eq!(c14n_of(xml, &[]), "<a t=\"&lt;&amp;&quot;&#x9;&#xA;&#xD;'>\">x &lt; &amp; &gt; &#xD; \" '&lt;y&gt;</a>");
    }

    #[test]
    fn c14n_attribute_value_normalization() {
        // literal tab/newline in an attribute value is normalized to a space
        let xml = "<a t=\"x\ty\nz\"/>";
        assert_eq!(c14n_of(xml, &[]), "<a t=\"x y z\"></a>");
    }

    #[test]
    fn c14n_line_endings() {
        let xml = "<a>1\r\n2\r3</a>";
        assert_eq!(c14n_of(xml, &[]), "<a>1\n2\n3</a>");
    }

    #[test]
    fn exclusive_namespaces() {
        // unused namespaces dropped; used ones pulled down from ancestors;
        // not repeated when an output ancestor already declared them
        let xml = r#"<r xmlns:a="urn:a" xmlns:b="urn:b" xmlns="urn:d"><a:x b:attr="1" plain="2"><a:y><z/></a:y></a:x></r>"#;
        assert_eq!(
            c14n_of(xml, &["x"]),
            r#"<a:x xmlns:a="urn:a" xmlns:b="urn:b" plain="2" b:attr="1"><a:y><z xmlns="urn:d"></z></a:y></a:x>"#
        );
    }

    #[test]
    fn exclusive_default_namespace_undeclared() {
        let xml = r#"<r xmlns="urn:d"><x><y xmlns=""><z/></y></x></r>"#;
        assert_eq!(c14n_of(xml, &["x"]), r#"<x xmlns="urn:d"><y xmlns=""><z></z></y></x>"#);
        // at the apex an empty default namespace is not written
        assert_eq!(c14n_of("<r><x/></r>", &["x"]), "<x></x>");
    }

    #[test]
    fn attribute_sort_by_namespace_uri_not_prefix() {
        let xml = r#"<x xmlns:z="urn:a" xmlns:a="urn:z" a:k="1" z:k="2" k="0"/>"#;
        assert_eq!(c14n_of(xml, &[]), r#"<x xmlns:a="urn:z" xmlns:z="urn:a" k="0" z:k="2" a:k="1"></x>"#);
    }

    #[test]
    fn inclusive_prefix_list() {
        let xml = r#"<r xmlns:xs="urn:xs" xmlns:u="urn:u"><x/></r>"#;
        let doc = parse(xml).unwrap();
        let x = elements(doc.root_element()).next().unwrap();
        assert_eq!(exc_c14n(x, None, &["xs".into()]), r#"<x xmlns:xs="urn:xs"></x>"#);
    }

    #[test]
    fn rejects_dtd() {
        let xml = r#"<!DOCTYPE a [<!ENTITY x "boom">]><a>&x;</a>"#;
        assert!(parse(xml).is_err());
    }

    #[test]
    fn der_reader_rejects_truncated() {
        assert!(spki_of_cert(&[0x30, 0x82, 0x01]).is_err());
        assert!(spki_of_cert(&[]).is_err());
    }
}
