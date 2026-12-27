//! Link previews (Slack "unfurl"): fetch a page's OpenGraph tags, cache them.
//!
//! SSRF-safe by default: only http(s), the resolved address is pinned for the
//! request, and private/loopback/link-local targets are refused unless
//! `UNFURL_ALLOW_PRIVATE=1` (e.g. to unfurl intranet pages). Redirects are
//! followed by hand (max 3) so every hop is checked.

use std::{net::IpAddr, time::Duration};

use futures::StreamExt;
use serde::Serialize;
use serde_json::Value;
use sqlx::PgPool;

use crate::util::now_ms;

const TTL_MS: i64 = 24 * 60 * 60 * 1000;
const MAX_BODY: usize = 512 * 1024;

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    pub url: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    pub site_name: String,
}

/// Cached preview for `url` (fetches on miss / after 24h). None = no card.
pub async fn preview(db: &PgPool, url: &str) -> Option<Value> {
    if let Ok(Some((data, at))) = sqlx::query_as::<_, (Option<Value>, i64)>(
        "SELECT data, fetched_at FROM link_previews WHERE url = $1",
    )
    .bind(url)
    .fetch_optional(db)
    .await
    {
        if now_ms() - at < TTL_MS {
            return data;
        }
    }
    let data = fetch(url).await.and_then(|p| serde_json::to_value(p).ok());
    let _ = sqlx::query(
        "INSERT INTO link_previews (url, data, fetched_at) VALUES ($1, $2, $3)
         ON CONFLICT (url) DO UPDATE SET data = EXCLUDED.data, fetched_at = EXCLUDED.fetched_at",
    )
    .bind(url)
    .bind(&data)
    .bind(now_ms())
    .execute(db)
    .await;
    data
}

fn allow_private() -> bool {
    std::env::var("UNFURL_ALLOW_PRIVATE").map(|v| v == "1").unwrap_or(false)
}

fn public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => {
            let o = v.octets();
            !(v.is_private()
                || v.is_loopback()
                || v.is_link_local()
                || v.is_unspecified()
                || v.is_broadcast()
                || v.is_multicast()
                || v.is_documentation()
                || o[0] == 0
                || (o[0] == 100 && (o[1] & 0xc0) == 64) // 100.64/10 CGNAT
                || (o[0] == 192 && o[1] == 0 && o[2] == 0) // IETF protocol assignments
                || (o[0] == 198 && (o[1] & 0xfe) == 18) // benchmarking
                || o[0] >= 240) // reserved
        }
        IpAddr::V6(v) => {
            if let Some(v4) = v.to_ipv4_mapped() {
                return public_ip(IpAddr::V4(v4));
            }
            let s = v.segments();
            // an IPv4 address behind NAT64 (64:ff9b::/96)
            if s[..6] == [0x64, 0xff9b, 0, 0, 0, 0] {
                let o = v.octets();
                return public_ip(IpAddr::V4([o[12], o[13], o[14], o[15]].into()));
            }
            !(v.is_loopback()
                || v.is_unspecified()
                || v.is_multicast()
                || (s[0] & 0xfe00) == 0xfc00 // unique local
                || (s[0] & 0xffc0) == 0xfe80) // link local
        }
    }
}

async fn fetch(start: &str) -> Option<Preview> {
    let mut url = reqwest::Url::parse(start).ok()?;
    for _ in 0..4 {
        if !matches!(url.scheme(), "http" | "https") {
            return None;
        }
        let host = url.host_str()?.to_string();
        let port = url.port_or_known_default()?;
        let addr = tokio::time::timeout(Duration::from_secs(3), tokio::net::lookup_host((host.as_str(), port)))
            .await
            .ok()?
            .ok()?
            .next()?;
        if !allow_private() && !public_ip(addr.ip()) {
            return None;
        }
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy() // a proxy would resolve the name again, past the check above
            .timeout(Duration::from_secs(5))
            .user_agent("Mozilla/5.0 (compatible; OpenPingBot/1.0; +link-preview)")
            .resolve(&host, addr)
            .build()
            .ok()?;
        let res = client.get(url.clone()).header("accept", "text/html").send().await.ok()?;
        if res.status().is_redirection() {
            let loc = res.headers().get("location")?.to_str().ok()?;
            url = url.join(loc).ok()?;
            continue;
        }
        if !res.status().is_success() {
            return None;
        }
        let ct = res.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("");
        if !ct.contains("text/html") {
            return None;
        }
        let mut body = Vec::new();
        let mut stream = res.bytes_stream();
        while let Some(chunk) = stream.next().await {
            body.extend_from_slice(&chunk.ok()?);
            if body.len() >= MAX_BODY {
                break;
            }
        }
        return parse(&String::from_utf8_lossy(&body), &url);
    }
    None
}

fn decode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(i) = rest.find('&') {
        out.push_str(&rest[..i]);
        rest = &rest[i..];
        // bytes: a fixed cut could land inside a multi-byte character
        let Some(end) = rest.bytes().take(10).position(|b| b == b';') else {
            out.push('&');
            rest = &rest[1..];
            continue;
        };
        let ent = &rest[1..end];
        let ch = match ent {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            "nbsp" => Some(' '),
            _ if ent.starts_with("#x") || ent.starts_with("#X") => {
                u32::from_str_radix(&ent[2..], 16).ok().and_then(char::from_u32)
            }
            _ if ent.starts_with('#') => ent[1..].parse().ok().and_then(char::from_u32),
            _ => None,
        };
        match ch {
            Some(c) => {
                out.push(c);
                rest = &rest[end + 1..];
            }
            None => {
                out.push('&');
                rest = &rest[1..];
            }
        }
    }
    out.push_str(rest);
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// attribute value from a tag's text, e.g. `content="..."`
fn attr(tag: &str, lower: &str, name: &str) -> Option<String> {
    let mut from = 0;
    while let Some(i) = lower[from..].find(name) {
        let at = from + i;
        from = at + name.len();
        let before_ok = at == 0 || lower.as_bytes()[at - 1].is_ascii_whitespace();
        let after = lower[from..].trim_start();
        if !before_ok || !after.starts_with('=') {
            continue;
        }
        let vstart = from + (lower[from..].len() - after.len()) + 1;
        let v = tag[vstart..].trim_start();
        let (q, body) = match v.chars().next()? {
            c @ ('"' | '\'') => (c, &v[1..]),
            _ => (' ', v),
        };
        let end = body.find(|c: char| c == q || (q == ' ' && (c == '>' || c.is_whitespace()))).unwrap_or(body.len());
        return Some(decode(&body[..end]));
    }
    None
}

fn clip(s: String, n: usize) -> String {
    if s.chars().count() <= n {
        return s;
    }
    let mut t: String = s.chars().take(n).collect();
    t = t.trim_end().to_string();
    t.push('…');
    t
}

pub fn parse(html: &str, url: &reqwest::Url) -> Option<Preview> {
    let lower = html.to_ascii_lowercase();
    let mut meta = std::collections::HashMap::<String, String>::new();
    let mut from = 0;
    while let Some(i) = lower[from..].find("<meta") {
        let s = from + i;
        let e = lower[s..].find('>').map(|e| s + e).unwrap_or(lower.len());
        from = e;
        let (tag, ltag) = (&html[s..e], &lower[s..e]);
        let key = attr(tag, ltag, "property").or_else(|| attr(tag, ltag, "name"));
        if let (Some(k), Some(v)) = (key, attr(tag, ltag, "content")) {
            if !v.is_empty() {
                meta.entry(k.to_ascii_lowercase()).or_insert(v);
            }
        }
    }
    let get = |keys: &[&str]| keys.iter().find_map(|k| meta.get(*k).cloned());
    let title = get(&["og:title", "twitter:title"]).or_else(|| {
        let s = lower.find("<title")?;
        let s = s + lower[s..].find('>')? + 1;
        let e = s + lower[s..].find("</title")?;
        Some(decode(&html[s..e]))
    })?;
    if title.is_empty() {
        return None;
    }
    let image = get(&["og:image:secure_url", "og:image", "twitter:image", "twitter:image:src"])
        .and_then(|i| url.join(&i).ok())
        .filter(|u| matches!(u.scheme(), "http" | "https"))
        .map(|u| u.to_string());
    let host = url.host_str().unwrap_or("").trim_start_matches("www.").to_string();
    Some(Preview {
        url: url.to_string(),
        title: clip(title, 150),
        description: get(&["og:description", "twitter:description", "description"]).map(|d| clip(d, 300)),
        image,
        site_name: get(&["og:site_name"]).unwrap_or(host),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_og_tags() {
        let html = r#"<html><head><title>Fallback</title>
            <meta property="og:title" content="Acme &amp; Co">
            <meta name="description" content='Short  desc'>
            <meta property="og:image" content="/img/a.png" />
            <meta property="og:site_name" content="Acmecorp"></head></html>"#;
        let u = reqwest::Url::parse("https://www.acmecorp.example/news/1").unwrap();
        let p = parse(html, &u).unwrap();
        assert_eq!(p.title, "Acme & Co");
        assert_eq!(p.description.as_deref(), Some("Short desc"));
        assert_eq!(p.image.as_deref(), Some("https://www.acmecorp.example/img/a.png"));
        assert_eq!(p.site_name, "Acmecorp");
    }

    #[test]
    fn title_fallback_and_host() {
        let u = reqwest::Url::parse("https://www.example.com/").unwrap();
        let p = parse("<title> Hello &#39;x&#39; </title>", &u).unwrap();
        assert_eq!(p.title, "Hello 'x'");
        assert_eq!(p.site_name, "example.com");
        assert!(parse("<p>no title</p>", &u).is_none());
    }

    #[test]
    fn ampersand_before_multibyte_text() {
        assert_eq!(decode("R&əəəəəəəə"), "R&əəəəəəəə");
        assert_eq!(decode("a & Şəkil &amp; söz &#601;"), "a & Şəkil & söz ə");
    }

    #[test]
    fn blocks_private() {
        for ip in ["127.0.0.1", "10.1.2.3", "192.168.0.1", "169.254.169.254", "100.64.0.1", "::1", "fd00::1", "::ffff:10.0.0.1", "64:ff9b::a00:1", "198.18.0.1", "240.0.0.1"] {
            assert!(!public_ip(ip.parse().unwrap()), "{ip}");
        }
        assert!(public_ip("8.8.8.8".parse().unwrap()));
    }
}
