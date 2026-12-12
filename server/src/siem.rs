//! Ship the audit trail to the org's SIEM (Splunk, QRadar, ELK, ArcSight...)
//! as RFC 5424 syslog with a JSON body. SIEM_SYSLOG_ADDR=host:514 turns it on;
//! SIEM_SYSLOG_PROTO=udp (default) or tcp (octet-counted framing, RFC 6587).
//! Sending never blocks a request: events go through a queue, and are dropped
//! (with a warning) if the collector is down - the database copy stays.

use serde_json::{json, Value};
use std::sync::OnceLock;
use tokio::io::AsyncWriteExt;
use tokio::sync::mpsc;

static TX: OnceLock<mpsc::Sender<String>> = OnceLock::new();

pub fn start() {
    let Some(addr) = std::env::var("SIEM_SYSLOG_ADDR").ok().filter(|a| !a.trim().is_empty()) else { return };
    let tcp = std::env::var("SIEM_SYSLOG_PROTO").is_ok_and(|p| p.eq_ignore_ascii_case("tcp"));
    let (tx, mut rx) = mpsc::channel::<String>(10_000);
    if TX.set(tx).is_err() {
        return;
    }
    tracing::info!("audit events shipped to SIEM at {addr} over {}", if tcp { "tcp" } else { "udp" });
    tokio::spawn(async move {
        let mut stream: Option<tokio::net::TcpStream> = None;
        let udp = match tokio::net::UdpSocket::bind("0.0.0.0:0").await {
            Ok(s) => Some(s),
            Err(e) => {
                tracing::error!("siem: {e}");
                None
            }
        };
        while let Some(line) = rx.recv().await {
            let sent = if tcp {
                if stream.is_none() {
                    stream = tokio::net::TcpStream::connect(&addr).await.ok();
                }
                match stream.as_mut() {
                    Some(s) => {
                        let ok = s.write_all(format!("{} {line}", line.len()).as_bytes()).await.is_ok();
                        if !ok {
                            stream = None;
                        }
                        ok
                    }
                    None => false,
                }
            } else {
                match &udp {
                    Some(s) => s.send_to(line.as_bytes(), &addr).await.is_ok(),
                    None => false,
                }
            };
            if !sent {
                tracing::warn!("siem: collector unreachable, event dropped");
            }
        }
    });
}

fn host() -> &'static str {
    static H: OnceLock<String> = OnceLock::new();
    H.get_or_init(|| {
        std::env::var("COMPUTERNAME")
            .or_else(|_| std::env::var("HOSTNAME"))
            .unwrap_or_else(|_| "openping".into())
            .replace(' ', "_")
    })
}

/// One syslog line. Facility 13 (log audit), severity 6 (info) or 4 (warning).
fn format(action: &str, user: Option<&str>, workspace: Option<&str>, ip: Option<&str>, details: &Value, at_ms: i64) -> String {
    let warn = action.contains("failed") || action.contains("blocked") || action.contains("locked");
    let pri = 13 * 8 + if warn { 4 } else { 6 };
    let ts = time::OffsetDateTime::from_unix_timestamp_nanos(at_ms as i128 * 1_000_000)
        .ok()
        .and_then(|t| t.format(&time::format_description::well_known::Rfc3339).ok())
        .unwrap_or_else(|| "-".into());
    let body = json!({ "action": action, "user": user, "workspace": workspace, "ip": ip, "details": details });
    format!("<{pri}>1 {ts} {} openping - audit - {body}", host())
}

/// Queue an audit event (no-op unless SIEM_SYSLOG_ADDR is set).
pub fn emit(action: &str, user: Option<&str>, workspace: Option<&str>, ip: Option<&str>, details: &Value, at_ms: i64) {
    if let Some(tx) = TX.get() {
        if tx.try_send(format(action, user, workspace, ip, details, at_ms)).is_err() {
            tracing::warn!("siem: queue full, event dropped");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn line() {
        let l = format("auth.signin", Some("u1"), None, Some("10.0.0.5"), &json!({ "sso": true }), 0);
        assert!(l.starts_with("<110>1 1970-01-01T00:00:00Z "), "{l}");
        assert!(l.contains(r#""action":"auth.signin""#) && l.contains(r#""ip":"10.0.0.5""#));
        assert!(format("files.blocked", None, None, None, &json!({}), 0).starts_with("<108>1 "));
    }
}
