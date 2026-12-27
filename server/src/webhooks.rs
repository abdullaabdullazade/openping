//! Slack-compatible incoming webhooks: `POST /api/hooks/{token}` with
//! `{"text": "..."}` posts a message into the webhook's channel, shown under
//! the app's name. The token is a 256-bit secret; only its SHA-256 is stored.

use axum::{
    extract::{Path, State},
    http::StatusCode,
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::{
    realtime::{Change, Part, Scope, To},
    util::{delta_text, new_id, now_ms},
    AppState,
};

pub fn new_token() -> String {
    use rand::RngCore;
    let mut b = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut b);
    b.iter().map(|x| format!("{x:02x}")).collect()
}

pub fn hash(token: &str) -> String {
    Sha256::digest(token.as_bytes()).iter().map(|x| format!("{x:02x}")).collect()
}

#[derive(Deserialize)]
pub struct Payload {
    text: Option<String>,
}

const MAX_TEXT: usize = 4000;

/// Slack mrkdwn subset -> Quill delta ops: *bold*, _italic_, ~strike~,
/// `code`, <url|label> / <url> links. Everything else is plain text.
pub fn mrkdwn_to_delta(text: &str) -> Value {
    let mut ops: Vec<Value> = vec![];
    let push = |ops: &mut Vec<Value>, s: &str, attrs: Option<Value>| {
        if s.is_empty() {
            return;
        }
        match attrs {
            Some(a) => ops.push(json!({ "insert": s, "attributes": a })),
            None => ops.push(json!({ "insert": s })),
        }
    };
    let chars: Vec<char> = text.chars().collect();
    let mut plain = String::new();
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        // <url|label> or <url>
        if ch == '<' {
            if let Some(end) = chars[i + 1..].iter().position(|&c| c == '>') {
                let inner: String = chars[i + 1..i + 1 + end].iter().collect();
                let (url, label) = inner.split_once('|').unwrap_or((&inner, &inner));
                if url.starts_with("https://") || url.starts_with("http://") || url.starts_with("mailto:") {
                    push(&mut ops, &plain, None);
                    plain.clear();
                    push(&mut ops, label, Some(json!({ "link": url })));
                    i += end + 2;
                    continue;
                }
            }
        }
        let attr = match ch {
            '*' => Some("bold"),
            '_' => Some("italic"),
            '~' => Some("strike"),
            '`' => Some("code"),
            _ => None,
        };
        // a marker opens only at a word start and needs a closing marker on the same line
        let at_start = i == 0 || !chars[i - 1].is_alphanumeric();
        if let (Some(attr), true) = (attr, at_start) {
            if let Some(end) = chars[i + 1..].iter().position(|&c| c == ch || c == '\n') {
                let close = i + 1 + end;
                if chars[close] == ch && end > 0 && !chars[i + 1].is_whitespace() {
                    push(&mut ops, &plain, None);
                    plain.clear();
                    let inner: String = chars[i + 1..close].iter().collect();
                    push(&mut ops, &inner, Some(json!({ attr: true })));
                    i = close + 1;
                    continue;
                }
            }
        }
        plain.push(ch);
        i += 1;
    }
    plain.push('\n');
    push(&mut ops, &plain, None);
    json!({ "ops": ops })
}

pub async fn post(
    State(st): State<AppState>,
    Path(token): Path<String>,
    Json(p): Json<Payload>,
) -> (StatusCode, &'static str) {
    let text = p.text.unwrap_or_default();
    let text = text.trim_end();
    if text.trim().is_empty() {
        return (StatusCode::BAD_REQUEST, "no_text");
    }
    if text.chars().count() > MAX_TEXT {
        return (StatusCode::BAD_REQUEST, "msg_too_long");
    }
    // (id, workspace, channel, name, created_by, archived)
    let hook: Option<(String, String, String, String, String, bool)> = match sqlx::query_as(
        "SELECT w.id, w.workspace_id, w.channel_id, w.name, w.created_by, c.archived_at IS NOT NULL
         FROM webhooks w JOIN channels c ON c.id = w.channel_id WHERE w.token_hash = $1",
    )
    .bind(hash(&token))
    .fetch_optional(&st.db)
    .await
    {
        Ok(h) => h,
        Err(e) => {
            tracing::error!("webhook lookup: {e}");
            return (StatusCode::INTERNAL_SERVER_ERROR, "error");
        }
    };
    let Some((hook_id, ws, channel, name, by, archived)) = hook else {
        return (StatusCode::NOT_FOUND, "no_service");
    };
    if archived {
        return (StatusCode::GONE, "channel_is_archived");
    }
    let id = new_id();
    let body = mrkdwn_to_delta(text).to_string();
    let now = now_ms();
    let res = sqlx::query(
        "INSERT INTO messages (id, created_at, body, member_id, workspace_id, channel_id, text, app_name) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
    )
    .bind(&id).bind(now).bind(&body).bind(&by).bind(&ws).bind(&channel).bind(delta_text(&body)).bind(&name)
    .execute(&st.db)
    .await;
    if let Err(e) = res {
        tracing::error!("webhook post: {e}");
        return (StatusCode::INTERNAL_SERVER_ERROR, "error");
    }
    let _ = sqlx::query("UPDATE webhooks SET last_used_at = $2 WHERE id = $1").bind(&hook_id).bind(now).execute(&st.db).await;
    // only the queries a new message changes, for people who can see the channel
    let mut readers = vec!["messages.get", "messages.getById", "search.messages"];
    if delta_text(&body).contains('@') {
        readers.push("activity.get");
    }
    let members: Vec<&str> = readers.iter().copied().chain(["unread.get", "unread.messages", "channels.get"]).collect();
    let change = Change {
        ws,
        scope: Some(Scope { channel_id: Some(channel.clone()), message_id: Some(id), ..Default::default() }),
        parts: vec![Part::new(To::Channel(channel.clone()), &members), Part::new(To::Readers(channel), &readers)],
        ..Default::default()
    };
    st.hub.publish_change(&st.db, &change).await;
    (StatusCode::OK, "ok")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mrkdwn() {
        let d = mrkdwn_to_delta("Deploy *done* in `prod` <https://ci.company.example/1|build 1> a*b");
        let ops = d["ops"].as_array().unwrap();
        assert_eq!(ops[1], json!({ "insert": "done", "attributes": { "bold": true } }));
        assert_eq!(ops[3], json!({ "insert": "prod", "attributes": { "code": true } }));
        assert_eq!(ops[5], json!({ "insert": "build 1", "attributes": { "link": "https://ci.company.example/1" } }));
        assert_eq!(ops.last().unwrap()["insert"], " a*b\n");
        // javascript: links stay plain text
        let d = mrkdwn_to_delta("<javascript:alert(1)|x>");
        assert_eq!(d["ops"][0]["insert"], "<javascript:alert(1)|x>\n");
    }

    #[test]
    fn tokens() {
        let t = new_token();
        assert_eq!(t.len(), 64);
        assert_ne!(t, new_token());
        assert_eq!(hash(&t).len(), 64);
    }
}
