//! Compliance export (Slack Enterprise "Export data"): every message in a
//! workspace for a date range — channels, private channels, DMs and threads —
//! plus the edit history and deleted messages kept for compliance. Admins only.

use axum::{
    extract::{Query, State},
    http::header,
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::{
    auth::{audit_at, AuthUser, ClientIp},
    error::{ApiError, ApiResult},
    util::{delta_text, now_ms},
    AppState,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportQuery {
    workspace_id: String,
    /// ms since epoch, inclusive
    from: Option<i64>,
    /// ms since epoch, exclusive
    to: Option<i64>,
    /// "json" (default) or "csv"
    format: Option<String>,
}

/// One row of the export.
struct Row {
    at: i64,
    kind: &'static str, // message | edit | deleted
    message_id: String,
    location: String,
    thread_of: Option<String>,
    author: String,
    email: String,
    text: String,
    edited_at: Option<i64>,
    file: Option<String>,
}

fn iso(ms: i64) -> String {
    time::OffsetDateTime::from_unix_timestamp_nanos(ms as i128 * 1_000_000)
        .ok()
        .and_then(|t| t.format(&time::format_description::well_known::Rfc3339).ok())
        .unwrap_or_default()
}

pub async fn export(
    State(st): State<AppState>,
    AuthUser(uid): AuthUser,
    ClientIp(ip): ClientIp,
    Query(q): Query<ExportQuery>,
) -> ApiResult<Response> {
    // export_data permission (admins, or a custom role such as "Compliance officer");
    // pending terms of service block it like every other workspace action
    let me: Option<(String, String, bool)> = sqlx::query_as(
        "SELECT m.id, m.role,
                (w.terms_version = 0 OR EXISTS (SELECT 1 FROM terms_acceptances x
                    WHERE x.workspace_id = w.id AND x.user_id = m.user_id AND x.version = w.terms_version))
           FROM members m JOIN workspaces w ON w.id = m.workspace_id WHERE m.workspace_id = $1 AND m.user_id = $2",
    )
    .bind(&q.workspace_id)
    .bind(&uid)
    .fetch_optional(&st.db)
    .await?;
    let Some((member_id, role, terms_ok)) = me else {
        return Err(ApiError::Forbidden("Only people allowed to export data can do that".into()));
    };
    if !terms_ok {
        return Err(ApiError::TermsRequired);
    }
    if !crate::perms::load(&st.db, &member_id, &q.workspace_id, &role).await?.has(crate::perms::Perm::ExportData) {
        return Err(ApiError::Forbidden("Only people allowed to export data can do that".into()));
    }
    let from = q.from.unwrap_or(0);
    let to = q.to.unwrap_or(i64::MAX);
    let csv = q.format.as_deref() == Some("csv");

    // live messages; location = #channel or "DM: a, b"
    type M = (i64, String, Option<String>, Option<String>, String, String, String, Option<i64>, Option<String>);
    let msgs: Vec<M> = sqlx::query_as(
        r#"SELECT m.created_at, m.id,
                  CASE WHEN ch.id IS NOT NULL THEN '#' || ch.name
                       WHEN cv.id IS NOT NULL THEN 'DM: ' || u1.name || ', ' || u2.name END,
                  m.parent_message_id, u.name, u.email, m.body, m.updated_at, f.name
             FROM messages m
             JOIN members mm ON mm.id = m.member_id JOIN users u ON u.id = mm.user_id
             LEFT JOIN messages p ON p.id = m.parent_message_id
             LEFT JOIN channels ch ON ch.id = COALESCE(m.channel_id, p.channel_id)
             LEFT JOIN conversations cv ON cv.id = COALESCE(m.conversation_id, p.conversation_id)
             LEFT JOIN members c1 ON c1.id = cv.member_one_id LEFT JOIN users u1 ON u1.id = c1.user_id
             LEFT JOIN members c2 ON c2.id = cv.member_two_id LEFT JOIN users u2 ON u2.id = c2.user_id
             LEFT JOIN files f ON f.id = m.image
            WHERE m.workspace_id = $1 AND m.created_at >= $2 AND m.created_at < $3
            ORDER BY m.created_at, m.id"#,
    )
    .bind(&q.workspace_id)
    .bind(from)
    .bind(to)
    .fetch_all(&st.db)
    .await?;

    // edit history + deleted messages (message_edits keeps the text before each change)
    type E = (i64, String, String, Option<String>, Option<String>, bool);
    let edits: Vec<E> = sqlx::query_as(
        r#"SELECT e.edited_at, e.message_id, e.old_body, u.name, u.email,
                  NOT EXISTS (SELECT 1 FROM messages x WHERE x.id = e.message_id) AND
                  e.id = (SELECT max(id) FROM message_edits z WHERE z.message_id = e.message_id)
             FROM message_edits e LEFT JOIN users u ON u.id = e.edited_by
            WHERE e.workspace_id = $1 AND e.edited_at >= $2 AND e.edited_at < $3
            ORDER BY e.edited_at, e.id"#,
    )
    .bind(&q.workspace_id)
    .bind(from)
    .bind(to)
    .fetch_all(&st.db)
    .await?;

    let mut rows: Vec<Row> = msgs
        .into_iter()
        .map(|(at, id, loc, parent, name, email, body, upd, file)| Row {
            at,
            kind: "message",
            message_id: id,
            location: loc.unwrap_or_default(),
            thread_of: parent,
            author: name,
            email,
            text: delta_text(&body),
            edited_at: upd,
            file,
        })
        .collect();
    rows.extend(edits.into_iter().map(|(at, id, old, name, email, deleted)| Row {
        at,
        kind: if deleted { "deleted" } else { "edit" },
        message_id: id,
        location: String::new(),
        thread_of: None,
        author: name.unwrap_or_default(),
        email: email.unwrap_or_default(),
        text: delta_text(&old),
        edited_at: None,
        file: None,
    }));
    rows.sort_by_key(|r| r.at);

    audit_at(
        &st.db,
        Some(&uid),
        "admin.export",
        json!({ "from": q.from, "to": q.to, "format": if csv { "csv" } else { "json" }, "rows": rows.len() }),
        Some(&q.workspace_id),
        ip.as_deref(),
    )
    .await;

    let stamp = iso(now_ms()).replace(':', "-");
    let (body, ctype, ext) = if csv {
        let esc = |s: &str| format!("\"{}\"", s.replace('"', "\"\""));
        let mut out = String::from("\u{feff}time,type,message_id,location,thread_of,author,email,text,edited_at,file\n");
        for r in &rows {
            out.push_str(
                &[
                    iso(r.at),
                    r.kind.to_string(),
                    r.message_id.clone(),
                    esc(&r.location),
                    r.thread_of.clone().unwrap_or_default(),
                    esc(&r.author),
                    esc(&r.email),
                    esc(&r.text),
                    r.edited_at.map(iso).unwrap_or_default(),
                    esc(r.file.as_deref().unwrap_or("")),
                ]
                .join(","),
            );
            out.push('\n');
        }
        (out, "text/csv; charset=utf-8", "csv")
    } else {
        let items: Vec<Value> = rows
            .iter()
            .map(|r| {
                json!({
                    "time": iso(r.at), "type": r.kind, "messageId": r.message_id, "location": r.location,
                    "threadOf": r.thread_of, "author": r.author, "email": r.email, "text": r.text,
                    "editedAt": r.edited_at.map(iso), "file": r.file,
                })
            })
            .collect();
        let doc = json!({
            "workspaceId": q.workspace_id, "exportedAt": iso(now_ms()),
            "from": q.from.map(iso), "to": q.to.map(iso), "count": items.len(), "items": items,
        });
        (serde_json::to_string_pretty(&doc).unwrap_or_default(), "application/json", "json")
    };
    Ok((
        [
            (header::CONTENT_TYPE, ctype.to_string()),
            (header::CONTENT_DISPOSITION, format!("attachment; filename=\"openping-export-{stamp}.{ext}\"")),
            (header::CACHE_CONTROL, "no-store".to_string()),
        ],
        body,
    )
        .into_response())
}
