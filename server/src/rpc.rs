//! RPC endpoint: POST /api/rpc/{namespace.function} with JSON args.
//! Names and response shapes match the UI's src/lib/backend/api.ts, so the
//! frontend only swaps its transport. Every function enforces membership
//! and role rules server-side.

use std::collections::HashMap;

use axum::{
    extract::{Path, State},
    http::{header, HeaderMap, HeaderName, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{FromRow, PgPool};

use crate::{
    auth::{audit, audit_at, ClientIp, MaybeUser},
    error::{forbidden, ApiError, ApiResult},
    livekit,
    util::{delta_text, join_code, new_id, now_ms},
    AppState,
};
use crate::perms::Perm;
use crate::realtime::{Change, Delta, Obj, Part, Scope, To};

mod governance;

// ---- rows ----------------------------------------------------------------------

#[derive(FromRow, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct UserRow {
    #[serde(rename = "_id")]
    id: String,
    #[serde(rename = "_creationTime")]
    created_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    email: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    image: Option<String>,
    /// IANA zone, e.g. "Asia/Baku" (profile "Local time")
    #[sqlx(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    timezone: Option<String>,
}
const USER_COLS: &str = "id, created_at, name, email, image, timezone";

#[derive(FromRow, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct WorkspaceRow {
    #[serde(rename = "_id")]
    id: String,
    #[serde(rename = "_creationTime")]
    created_at: i64,
    name: String,
    user_id: String,
    join_code: String,
}

#[derive(FromRow, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct MemberRow {
    #[serde(rename = "_id")]
    id: String,
    #[serde(rename = "_creationTime")]
    created_at: i64,
    user_id: String,
    workspace_id: String,
    role: String,
    title: String,
    status_emoji: String,
    status_text: String,
    status_expires_at: Option<i64>,
    away: bool,
}

impl MemberRow {
    /// Custom statuses clear themselves when they expire (Slack "Clear after").
    fn fresh(mut self) -> Self {
        if self.status_expires_at.is_some_and(|t| t <= now_ms()) {
            self.status_emoji.clear();
            self.status_text.clear();
            self.status_expires_at = None;
        }
        self
    }
}

#[derive(FromRow, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ChannelRow {
    #[serde(rename = "_id")]
    id: String,
    #[serde(rename = "_creationTime")]
    created_at: i64,
    name: String,
    workspace_id: String,
    is_private: bool,
    topic: String,
    description: String,
    created_by: Option<String>,
    /// set when the channel is archived (read-only)
    #[sqlx(default)]
    archived_at: Option<i64>,
    /// who can post: "everyone" or "admins"
    #[sqlx(default)]
    posting: String,
    /// admins-only channels: may everyone still reply in threads?
    #[sqlx(default)]
    thread_replies: bool,
    /// classification label (banner), if any
    #[sqlx(default)]
    classification_id: Option<String>,
    /// per-channel overrides: actions turned off for people without manage_channels
    #[sqlx(default)]
    denied_actions: Vec<String>,
}

/// "@handle" appears as a whole word (not "@backend-team" for "backend").
fn mention_named(lower_text: &str, handle: &str) -> bool {
    let needle = format!("@{}", handle.to_lowercase());
    let mut from = 0;
    while let Some(i) = lower_text[from..].find(&needle) {
        let end = from + i + needle.len();
        let next = lower_text[end..].chars().next();
        if !next.is_some_and(|c| c.is_alphanumeric() || c == '_' || c == '-') {
            return true;
        }
        from = end;
    }
    false
}

/// If a daily do-not-disturb window (local minutes start..end, wrapping past
/// midnight when start > end) covers `now`, the time (ms) it ends.
fn dnd_window_until(start: i32, end: i32, tz_offset: i32, now: i64) -> Option<i64> {
    if start == end {
        return None;
    }
    let local = ((now / 60_000 - tz_offset as i64).rem_euclid(1440)) as i32;
    let inside = if start < end { local >= start && local < end } else { local >= start || local < end };
    if !inside {
        return None;
    }
    let mins_left = (end - local).rem_euclid(1440) as i64;
    Some(now - now.rem_euclid(60_000) + mins_left * 60_000)
}

#[cfg(test)]
mod mention_tests {
    use super::mention_named;
    #[test]
    fn whole_word() {
        assert!(mention_named("ping @backend please", "backend"));
        assert!(mention_named("@backend, bax", "backend"));
        assert!(!mention_named("ping @backend-team", "backend"));
        assert!(!mention_named("email@backendx", "backend"));
        assert!(mention_named("@risk-team", "risk-team"));
    }
}

#[cfg(test)]
mod dnd_tests {
    use super::dnd_window_until;
    const MIN: i64 = 60_000;
    #[test]
    fn windows() {
        // UTC clock (offset 0): 22:00-08:00 window
        let at = |h: i64, m: i64| (h * 60 + m) * MIN;
        assert_eq!(dnd_window_until(22 * 60, 8 * 60, 0, at(23, 0)), Some(at(24 + 8, 0)));
        assert_eq!(dnd_window_until(22 * 60, 8 * 60, 0, at(3, 30)), Some(at(8, 0)));
        assert_eq!(dnd_window_until(22 * 60, 8 * 60, 0, at(12, 0)), None);
        // same-day window 13:00-14:00
        assert_eq!(dnd_window_until(13 * 60, 14 * 60, 0, at(13, 15)), Some(at(14, 0)));
        // Baku is UTC+4: getTimezoneOffset() = -240; 19:00 UTC = 23:00 local
        assert_eq!(dnd_window_until(22 * 60, 8 * 60, -240, at(19, 0)), Some(at(24 + 4, 0)));
        assert_eq!(dnd_window_until(600, 600, 0, at(10, 0)), None);
    }
}

/// Member ids following thread `$1` (root message id).
const THREAD_FOLLOWERS_SQL: &str = r#"
    SELECT x FROM (
        SELECT member_id x FROM messages WHERE id = $1
        UNION SELECT member_id FROM messages WHERE parent_message_id = $1
        UNION SELECT member_id FROM thread_follows WHERE message_id = $1 AND following
    ) s
    WHERE x NOT IN (SELECT member_id FROM thread_follows WHERE message_id = $1 AND NOT following)"#;

/// Channel visible to member `$N`: public, or private and they're in it.
/// Use with `ch` aliased to channels.
pub(crate) fn visible_channel_sql(member_param: &str) -> String {
    format!(
        "((NOT ch.is_private AND (SELECT role FROM members WHERE id = {member_param}) <> 'guest')
          OR EXISTS (SELECT 1 FROM channel_members cmv WHERE cmv.channel_id = ch.id AND cmv.member_id = {member_param}))"
    )
}

#[derive(FromRow, Clone)]
struct ConversationRow {
    member_one_id: String,
    member_two_id: String,
}

#[derive(FromRow, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct MessageRow {
    #[serde(rename = "_id")]
    id: String,
    #[serde(rename = "_creationTime")]
    created_at: i64,
    body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    image: Option<String>,
    member_id: String,
    workspace_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    channel_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    parent_message_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    conversation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    updated_at: Option<i64>,
    /// "Also send to #channel": the thread this channel copy came from
    #[sqlx(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    broadcast_of: Option<String>,
    /// posted by an app (incoming webhook): shown under this name with an APP tag
    #[sqlx(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    app_name: Option<String>,
}
const MSG_COLS: &str =
    "id, created_at, body, image, member_id, workspace_id, channel_id, parent_message_id, conversation_id, updated_at, broadcast_of, app_name";

/// (id, created_at, workspace_id, channel_id, conversation_id)
type HuddleRow = (String, i64, String, Option<String>, Option<String>);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PageOpts {
    num_items: i64,
    /// messages older than this one (the previous page's `continueCursor`)
    cursor: Option<String>,
    /// stop at this message, included: a page that keeps its older edge while
    /// new messages arrive
    end_cursor: Option<String>,
}

/// Most messages one `messages.get` returns (src/lib/backend/pages.ts).
const PAGE_MAX: i64 = 200;

/// Position in a newest-first message list: "<created_at>_<id>".
fn parse_cursor(s: &str) -> ApiResult<(i64, String)> {
    s.split_once('_')
        .and_then(|(at, id)| Some((at.parse().ok()?, id.to_string())))
        .ok_or_else(|| bad("Invalid cursor"))
}

// ---- context / helpers -----------------------------------------------------------

struct Ctx<'a> {
    db: &'a PgPool,
    st: &'a AppState,
    uid: Option<String>,
    /// caller's address (None for background jobs): checked against IP allowlists
    ip: Option<String>,
}

/// Result of a call. `ws` is set for mutations: who to notify.
struct Out {
    value: Value,
    /// Desktop/browser notification for specific users (DMs, mentions, replies).
    notify: Option<Value>,
    ws: Option<String>,
    extra: Vec<String>,
    /// Hot paths (messages, reactions, pins): notify only who's affected and
    /// refetch only the matching queries, instead of the whole workspace.
    scoped: Option<Change>,
}

fn q(value: impl Serialize) -> ApiResult<Out> {
    Ok(Out { scoped: None, notify: None, value: serde_json::to_value(value)?, ws: None, extra: vec![] })
}
fn m(value: impl Serialize, ws: &str) -> ApiResult<Out> {
    Ok(Out { scoped: None, notify: None, value: serde_json::to_value(value)?, ws: Some(ws.to_string()), extra: vec![] })
}
/// A mutation only these people see (their own reminders, a new DM, ...).
fn for_users(value: impl Serialize, ws: &str, users: Vec<String>, only: &[&str]) -> ApiResult<Out> {
    scoped(value, ws, Some(Change::for_users(ws, users, only)))
}
/// The guests of a workspace. They see only the people they share a channel
/// with, so they are never sent facts about someone: they ask.
async fn guests_of(db: &PgPool, ws: &str) -> ApiResult<Vec<String>> {
    Ok(sqlx::query_scalar("SELECT user_id FROM members WHERE workspace_id = $1 AND role = 'guest'").bind(ws).fetch_all(db).await?)
}

/// Every query that shows people's names, photos or statuses.
const PEOPLE_QUERIES: &[&str] = &[
    "members.get", "members.getById", "members.current", "users.current", "messages.get", "messages.getById", "messages.sent",
    "threads.list", "activity.get", "dms.list", "saved.list", "files.get", "pins.list", "unread.messages", "search.messages",
    "huddles.get",
];

/// A mutation of a member's own fields (names as the client sees them): delta
/// clients change them wherever they show, without refetching anything.
async fn person_changed(db: &PgPool, member_id: &str, ws: &str, member: &[&str], user: &[&str]) -> ApiResult<Out> {
    let row: MemberRow = sqlx::query_as("SELECT * FROM members WHERE id = $1").bind(member_id).fetch_one(db).await?;
    let of: UserRow = sqlx::query_as(&format!("SELECT {USER_COLS} FROM users WHERE id = $1")).bind(&row.user_id).fetch_one(db).await?;
    let user_id = row.user_id.clone();
    // a missing field (no photo) is sent as null
    let pick = |v: Value, fields: &[&str]| Obj::new(&fields.iter().map(|f| (f.to_string(), v[*f].clone())).collect::<serde_json::Map<_, _>>().into());
    let person = Delta::Person {
        member_id: member_id.to_string(),
        user_id,
        member: pick(json!(row.fresh()), member),
        user: pick(json!(of), user),
    };
    let change = Change {
        ws: ws.to_string(),
        parts: vec![
            Part::with_facts(To::NonGuests, PEOPLE_QUERIES, person),
            Part::new(To::Users(guests_of(db, ws).await?), PEOPLE_QUERIES),
        ],
        author_covered: PEOPLE_QUERIES.iter().map(|q| q.to_string()).collect(),
        ..Default::default()
    };
    scoped(member_id, ws, Some(change))
}

/// Someone joined the workspace: they refetch everything, the others add them
/// to their lists. `None` for a guest, who isn't in everyone's lists.
pub async fn member_joined(db: &PgPool, ws: &str, member_id: &str) -> ApiResult<Option<Change>> {
    let row: MemberRow = sqlx::query_as("SELECT * FROM members WHERE id = $1").bind(member_id).fetch_one(db).await?;
    if row.role == "guest" {
        return Ok(None);
    }
    let user: UserRow = sqlx::query_as(&format!("SELECT {USER_COLS} FROM users WHERE id = $1")).bind(&row.user_id).fetch_one(db).await?;
    let channels: Vec<(String, i64)> = sqlx::query_as(
        "SELECT cm.channel_id, (SELECT count(*) FROM channel_members x WHERE x.channel_id = cm.channel_id)
           FROM channel_members cm WHERE cm.member_id = $1",
    )
    .bind(member_id).fetch_all(db).await?;
    let guests = guests_of(db, ws).await?;
    let lists = ["members.get", "dms.list", "channels.get", "channels.getById", "channels.members"];
    let refresh_users = vec![row.user_id.clone()];
    let mut member = json!(row.fresh());
    member["user"] = json!(user);
    Ok(Some(Change {
        ws: ws.to_string(),
        parts: vec![
            Part::with_facts(To::NonGuests, &lists, Delta::Joined { member: Obj::new(&member), channels }),
            Part::new(To::Users(guests), &lists),
        ],
        members_changed: true,
        refresh_users,
        ..Default::default()
    }))
}

/// A mutation everyone sees, in just these queries.
fn for_workspace(value: impl Serialize, ws: &str, only: &[&str]) -> ApiResult<Out> {
    scoped(value, ws, Some(Change::for_workspace(ws, only)))
}
/// A mutation whose realtime event is scoped (see realtime.rs).
fn scoped(value: impl Serialize, ws: &str, change: Option<Change>) -> ApiResult<Out> {
    Ok(Out { scoped: change, ..m(value, ws)? })
}

fn args<T: DeserializeOwned>(v: Value) -> ApiResult<T> {
    Ok(serde_json::from_value(v)?)
}

const WRONG_CODE: &str = "That code didn't work. Check your authenticator app and try again.";
/// Name shown in authenticator apps next to the account.
const MFA_ISSUER: &str = "OpenPing";

fn bad(msg: &str) -> ApiError {
    ApiError::BadRequest(msg.into())
}

impl Ctx<'_> {
    fn user(&self) -> ApiResult<&str> {
        self.uid.as_deref().ok_or(ApiError::Unauthorized)
    }

    /// Member row + whether they accepted the workspace's current terms of service.
    async fn member_access(&self, ws: &str) -> ApiResult<Option<(MemberRow, bool)>> {
        #[derive(FromRow)]
        struct Access {
            #[sqlx(flatten)]
            m: MemberRow,
            terms_ok: bool,
        }
        let Some(uid) = &self.uid else { return Ok(None) };
        // a workspace that requires 2FA treats people without it as locked out
        let r: Option<Access> = sqlx::query_as(
            "SELECT m.*, (w.terms_version = 0 OR EXISTS (SELECT 1 FROM terms_acceptances x
                          WHERE x.workspace_id = w.id AND x.user_id = m.user_id AND x.version = w.terms_version)) terms_ok
               FROM members m JOIN workspaces w ON w.id = m.workspace_id JOIN users u ON u.id = m.user_id
              WHERE m.workspace_id = $1 AND m.user_id = $2
                AND (NOT w.require_mfa OR u.totp_secret IS NOT NULL OR ($4 AND u.oidc_sub IS NOT NULL))
                AND ($3::inet IS NULL OR cardinality(w.ip_allowlist) = 0 OR $3::inet <<= ANY(w.ip_allowlist))",
        )
            .bind(ws)
            .bind(uid)
            .bind(&self.ip)
            // SSO-only with MFA at the identity provider counts as two-factor
            .bind(crate::oidc::idp_mfa_counts(self.st))
            .fetch_optional(self.db)
            .await?;
        Ok(r.map(|a| (a.m, a.terms_ok)))
    }

    /// The caller's membership. Until they accept the workspace's current terms
    /// of service every workspace call fails with `TermsRequired`.
    async fn member_of(&self, ws: &str) -> ApiResult<Option<MemberRow>> {
        match self.member_access(ws).await? {
            Some((_, false)) => Err(ApiError::TermsRequired),
            other => Ok(other.map(|(mm, _)| mm)),
        }
    }

    /// Membership without the terms check: only for what someone needs in order
    /// to read and accept the terms (workspace name, own member row, the terms,
    /// the banner) and for joining.
    async fn member_lax(&self, ws: &str) -> ApiResult<Option<MemberRow>> {
        Ok(self.member_access(ws).await?.map(|(mm, _)| mm))
    }

    async fn require_member(&self, ws: &str) -> ApiResult<MemberRow> {
        self.user()?;
        self.member_of(ws).await?.ok_or_else(forbidden)
    }

    /// Members and admins, not guests. Prefer `require(ws, Perm::…)` (rpc/governance.rs).
    #[allow(dead_code)]
    async fn require_full_member(&self, ws: &str) -> ApiResult<MemberRow> {
        let mm = self.require_member(ws).await?;
        if mm.role == "guest" {
            return Err(ApiError::Forbidden("Guests can't do that".into()));
        }
        Ok(mm)
    }

    /// Base-role admins only (not delegable to custom roles). Prefer
    /// `require(ws, Perm::…)` (rpc/governance.rs) for anything new.
    #[allow(dead_code)]
    async fn require_admin(&self, ws: &str) -> ApiResult<MemberRow> {
        let mm = self.require_member(ws).await?;
        if mm.role != "admin" {
            return Err(forbidden());
        }
        Ok(mm)
    }

    async fn message(&self, id: &str) -> ApiResult<Option<MessageRow>> {
        Ok(sqlx::query_as(&format!("SELECT {MSG_COLS} FROM messages WHERE id = $1"))
            .bind(id)
            .fetch_optional(self.db)
            .await?)
    }

    /// (channel, DM) a message lives in; a reply may name only its thread.
    async fn place_of(&self, msg: &MessageRow) -> ApiResult<(Option<String>, Option<String>)> {
        if msg.channel_id.is_some() || msg.conversation_id.is_some() {
            return Ok((msg.channel_id.clone(), msg.conversation_id.clone()));
        }
        Ok(match &msg.parent_message_id {
            Some(p) => self.message(p).await?.map(|r| (r.channel_id, r.conversation_id)).unwrap_or_default(),
            None => (None, None),
        })
    }

    async fn user_id_of(&self, member_id: &str) -> ApiResult<Option<String>> {
        Ok(sqlx::query_scalar("SELECT user_id FROM members WHERE id = $1").bind(member_id).fetch_optional(self.db).await?)
    }

    /// A scoped realtime change for something in a channel or DM.
    /// `members`: queries refetched by the channel's members / the DM's two
    /// people; `readers`: by everyone else who can open the channel (public
    /// channels). `None` (nowhere known) falls back to a workspace refresh.
    async fn change_in(
        &self,
        ws: &str,
        (channel, conv): (Option<String>, Option<String>),
        scope: Scope,
        members: &[&str],
        readers: &[&str],
    ) -> ApiResult<Option<Change>> {
        let mut parts = vec![];
        let scope = Scope { channel_id: channel.clone(), conversation_id: conv.clone(), ..scope };
        if let Some(ch) = channel {
            parts.push(Part::new(To::Channel(ch.clone()), members));
            parts.push(Part::new(To::Readers(ch), readers));
        } else if let Some(cv) = conv {
            let users: Vec<String> = sqlx::query_scalar(
                "SELECT m.user_id FROM conversations c JOIN members m ON m.id IN (c.member_one_id, c.member_two_id) WHERE c.id = $1",
            )
            .bind(&cv)
            .fetch_all(self.db)
            .await?;
            parts.push(Part::new(To::Users(users), members));
        } else {
            return Ok(None);
        }
        Ok(Some(Change { ws: ws.to_string(), scope: Some(scope), parts, ..Default::default() }))
    }

    /// A new top-level message for whoever is in the channel / DM (`change`
    /// comes from `change_in`): delta clients add it to the list they show.
    async fn posted_part(&self, change: &mut Change, id: &str) -> ApiResult<()> {
        /// bigger ones are fetched by who shows them, not sent to every member
        const MAX: usize = 16_000;
        let Some(to) = change.parts.first().map(|p| p.to.clone()) else { return Ok(()) };
        let Some(row) = self.message(id).await? else { return Ok(()) };
        let (at, target) = (row.created_at, row.channel_id.clone().or(row.conversation_id.clone()));
        let (Some(target), Some(message)) = (target, self.populate(vec![row]).await?.pop()) else { return Ok(()) };
        let message = Obj::new(&message);
        if message.size() <= MAX {
            change.parts.push(Part::with_facts(to, &["messages.get"], Delta::Posted { target, id: id.to_string(), at, message }));
            change.author_covered.push("messages.get".into());
        }
        Ok(())
    }

    async fn bookmarks_changed(&self, value: impl Serialize, ws: &str, channel: Option<String>, conv: Option<String>) -> ApiResult<Out> {
        let only = ["bookmarks.list"];
        // the same precedence as target_access: a channel wins
        let conv = conv.filter(|_| channel.is_none());
        scoped(value, ws, self.change_in(ws, (channel, conv), Scope::default(), &only, &only).await?)
    }

    /// `members` joined, left, were added to or removed from a channel: they
    /// refetch everything, everyone else only what shows who is in it.
    async fn membership_changed(&self, value: impl Serialize, ch: &ChannelRow, members: &[String]) -> ApiResult<Out> {
        let refresh_users: Vec<String> = sqlx::query_scalar("SELECT user_id FROM members WHERE id = ANY($1) AND workspace_id = $2")
            .bind(members).bind(&ch.workspace_id).fetch_all(self.db).await?;
        // guests see only the people they share a channel with
        let guests: Vec<String> = sqlx::query_scalar(
            "SELECT m.user_id FROM channel_members cm JOIN members m ON m.id = cm.member_id WHERE cm.channel_id = $1 AND m.role = 'guest'",
        )
        .bind(&ch.id).fetch_all(self.db).await?;
        let change = Change {
            ws: ch.workspace_id.clone(),
            scope: Some(Scope { channel_id: Some(ch.id.clone()), ..Default::default() }),
            parts: vec![
                Part::new(To::Workspace, &["channels.get", "channels.getById", "channels.members"]),
                Part::new(To::Users(guests), &["members.get"]),
            ],
            members_changed: true,
            refresh_users,
            ..Default::default()
        };
        scoped(value, &ch.workspace_id, Some(change))
    }

    /// The unread.get / channels.get side of a new top-level message
    /// (`counted`: id, time, channel, DM), added to `change` (built by
    /// `change_in`, so its first part reaches the channel's members / the
    /// DM's two people). Delta clients apply the facts; everyone else
    /// refetches as before. The "mentioned" flag is computed with exactly
    /// the rule unread.get counts mentions with (same SQL), per recipient.
    async fn unread_parts(
        &self,
        change: &mut Change,
        me: &MemberRow,
        text: &str,
        (id, at, channel, conv): (String, i64, Option<String>, Option<String>),
        read_at: Option<(String, i64)>,
    ) -> ApiResult<()> {
        let Some(target) = channel.clone().or(conv) else { return Ok(()) };
        let Some(members) = change.parts.first().map(|p| p.to.clone()) else { return Ok(()) };
        debug_assert!(matches!((&members, &channel), (To::Channel(_), Some(_)) | (To::Users(_), None)));
        let me_user = vec![me.user_id.clone()];
        let msg = |mention| vec![Delta::Message { target: target.clone(), id: id.clone(), at, mention }];
        // every DM message counts as a mention (unread.get: kind = 'd')
        let (mut everyone, mut named) = (channel.is_none(), Vec::<String>::new());
        if let (Some(ch), true) = (&channel, text.contains('@')) {
            // unread.get's mention test, evaluated once for every member
            let (all, users): (bool, Vec<String>) = sqlx::query_as(
                r#"SELECT coalesce(lower($2) LIKE '%@channel%' OR lower($2) LIKE '%@here%', FALSE),
                          coalesce((SELECT array_agg(m.user_id) FROM channel_members cm
                                      JOIN members m ON m.id = cm.member_id
                                      JOIN users u ON u.id = m.user_id
                                    WHERE cm.channel_id = $1
                                      AND ((coalesce(split_part(lower(u.name), ' ', 1), '') <> ''
                                            AND lower($2) LIKE '%@' || coalesce(split_part(lower(u.name), ' ', 1), '') || '%')
                                        OR EXISTS (SELECT 1 FROM user_group_members gm JOIN user_groups g ON g.id = gm.group_id
                                                   WHERE gm.member_id = m.id AND lower($2) LIKE '%@' || g.handle || '%'))), '{}')"#,
            )
            .bind(ch).bind(text).fetch_one(self.db).await?;
            everyone |= all;
            named = users;
        }
        let unread = ["unread.get"];
        change.parts.push(Part::with_delta(members, &[], &unread, msg(everyone), me_user.clone()));
        if !everyone && !named.is_empty() {
            change.parts.push(Part::with_delta(To::Users(named), &[], &unread, msg(true), me_user.clone()));
        }
        if let Some(ch) = channel {
            let activity = vec![Delta::Activity { channel_id: ch.clone(), at }];
            change.parts.push(Part::with_delta(To::Channel(ch), &[], &["channels.get"], activity, vec![]));
        }
        // the author: their message marked the channel / DM read
        if let Some((t, r)) = read_at {
            change.parts.push(Part::with_delta(To::Users(me_user), &[], &unread, vec![Delta::Read { target: t, at: r }], vec![]));
            // a top-level post needs membership, so the author hears both deltas
            change.author_covered = vec!["unread.get".into(), "channels.get".into()];
        } else {
            // a thread reply's channel copy: the author's unread state doesn't move
            change.author_covered = vec!["unread.get".into()];
        }
        Ok(())
    }

    async fn channel(&self, id: &str) -> ApiResult<Option<ChannelRow>> {
        Ok(sqlx::query_as("SELECT * FROM channels WHERE id = $1").bind(id).fetch_optional(self.db).await?)
    }

    async fn in_channel(&self, channel_id: &str, member_id: &str) -> ApiResult<bool> {
        Ok(sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM channel_members WHERE channel_id = $1 AND member_id = $2)")
            .bind(channel_id)
            .bind(member_id)
            .fetch_one(self.db)
            .await?)
    }

    /// Public channels are readable by the whole workspace; private ones only by their members.
    async fn can_see_channel(&self, ch: &ChannelRow, me: &MemberRow) -> ApiResult<bool> {
        // guests: only channels they were added to, public or not
        Ok(ch.workspace_id == me.workspace_id
            && ((!ch.is_private && me.role != "guest") || self.in_channel(&ch.id, &me.id).await?))
    }

    /// Channel as the client sees it: row + whether I'm in it + member count.
    async fn channel_view(&self, ch: ChannelRow, me: &MemberRow) -> ApiResult<Value> {
        let (is_member, count): (bool, i64) = sqlx::query_as(
            "SELECT EXISTS (SELECT 1 FROM channel_members WHERE channel_id = $1 AND member_id = $2), (SELECT count(*) FROM channel_members WHERE channel_id = $1)",
        )
        .bind(&ch.id)
        .bind(&me.id)
        .fetch_one(self.db)
        .await?;
        let mut v = serde_json::to_value(ch)?;
        v["isMember"] = json!(is_member);
        v["memberCount"] = json!(count);
        Ok(v)
    }

    /// The workspace + caller for a channel or DM the caller can see.
    /// `write`: channels also need membership and must not be archived.
    async fn target_access(&self, channel_id: &Option<String>, conversation_id: &Option<String>, write: bool)
        -> ApiResult<(String, MemberRow)>
    {
        if let Some(chid) = channel_id {
            let Some(ch) = self.channel(chid).await? else { return Err(ApiError::NotFound("Channel not found".into())) };
            let me = self.require_member(&ch.workspace_id).await?;
            if !self.can_see_channel(&ch, &me).await? {
                return Err(forbidden());
            }
            if write && (ch.archived_at.is_some() || !self.in_channel(&ch.id, &me.id).await?) {
                return Err(forbidden());
            }
            return Ok((ch.workspace_id, me));
        }
        if let Some(cv) = conversation_id {
            let ws: Option<String> = sqlx::query_scalar("SELECT workspace_id FROM conversations WHERE id = $1")
                .bind(cv).fetch_optional(self.db).await?;
            let Some(ws) = ws else { return Err(ApiError::NotFound("Conversation not found".into())) };
            let me = self.require_member(&ws).await?;
            let ok = self.conversation(cv).await?.is_some_and(|x| x.member_one_id == me.id || x.member_two_id == me.id);
            if !ok {
                return Err(forbidden());
            }
            return Ok((ws, me));
        }
        Err(bad("channelId or conversationId required"))
    }

    async fn conversation(&self, id: &str) -> ApiResult<Option<ConversationRow>> {
        Ok(sqlx::query_as("SELECT member_one_id, member_two_id FROM conversations WHERE id = $1")
            .bind(id)
            .fetch_optional(self.db)
            .await?)
    }

    async fn user_of_member(&self, member_id: &str) -> ApiResult<Option<UserRow>> {
        Ok(sqlx::query_as(&format!(
            "SELECT u.{} FROM users u JOIN members m ON m.user_id = u.id WHERE m.id = $1",
            USER_COLS.replace(", ", ", u.")
        ))
        .bind(member_id)
        .fetch_optional(self.db)
        .await?)
    }

    /// Can this member read a message? Channel messages: any workspace member.
    /// DM messages: only the two participants.
    async fn can_read(&self, msg: &MessageRow, me: &MemberRow) -> ApiResult<bool> {
        if msg.workspace_id != me.workspace_id {
            return Ok(false);
        }
        let root = match &msg.parent_message_id {
            Some(p) => self.message(p).await?,
            None => None,
        };
        let conv_id = msg.conversation_id.clone().or_else(|| root.as_ref().and_then(|r| r.conversation_id.clone()));
        let channel_id = msg.channel_id.clone().or_else(|| root.as_ref().and_then(|r| r.channel_id.clone()));
        if let Some(c) = conv_id {
            return Ok(self
                .conversation(&c)
                .await?
                .is_some_and(|c| c.member_one_id == me.id || c.member_two_id == me.id));
        }
        match channel_id {
            Some(ch) => match self.channel(&ch).await? {
                Some(ch) => self.can_see_channel(&ch, me).await,
                None => Ok(false),
            },
            None => Ok(true),
        }
    }

    /// Attach author, reactions, thread summary and image URL (one query each).
    async fn populate(&self, rows: Vec<MessageRow>) -> ApiResult<Vec<Value>> {
        if rows.is_empty() {
            return Ok(vec![]);
        }
        let ids: Vec<String> = rows.iter().map(|r| r.id.clone()).collect();
        let member_ids: Vec<String> = rows.iter().map(|r| r.member_id.clone()).collect();

        #[derive(FromRow)]
        struct MU {
            m_id: String,
            m_created_at: i64,
            m_user_id: String,
            m_workspace_id: String,
            m_role: String,
            m_title: String,
            m_status_emoji: String,
            m_status_text: String,
            m_status_expires_at: Option<i64>,
            m_away: bool,
            id: String,
            created_at: i64,
            name: Option<String>,
            email: String,
            image: Option<String>,
        }
        let mus: Vec<MU> = sqlx::query_as(
            r#"SELECT m.id m_id, m.created_at m_created_at, m.user_id m_user_id, m.workspace_id m_workspace_id,
                      m.role m_role, m.title m_title, m.status_emoji m_status_emoji, m.status_text m_status_text,
                      m.status_expires_at m_status_expires_at, m.away m_away,
                      u.id, u.created_at, u.name, u.email, u.image
               FROM members m JOIN users u ON u.id = m.user_id WHERE m.id = ANY($1)"#,
        )
        .bind(&member_ids)
        .fetch_all(self.db)
        .await?;
        let authors: HashMap<String, (MemberRow, UserRow)> = mus
            .into_iter()
            .map(|x| {
                (
                    x.m_id.clone(),
                    (
                        MemberRow {
                            id: x.m_id,
                            created_at: x.m_created_at,
                            user_id: x.m_user_id,
                            workspace_id: x.m_workspace_id,
                            role: x.m_role,
                            title: x.m_title,
                            status_emoji: x.m_status_emoji,
                            status_text: x.m_status_text,
                            status_expires_at: x.m_status_expires_at,
                            away: x.m_away,
                        }
                        .fresh(),
                        UserRow { id: x.id, created_at: x.created_at, name: x.name, email: x.email, image: x.image, timezone: None },
                    ),
                )
            })
            .collect();

        #[derive(FromRow)]
        struct Rx {
            message_id: String,
            value: String,
            id: String,
            created_at: i64,
            workspace_id: String,
            member_ids: Vec<String>,
        }
        let rs: Vec<Rx> = sqlx::query_as(
            r#"SELECT message_id, value, min(id) id, min(created_at) created_at, workspace_id,
                      array_agg(member_id ORDER BY created_at) member_ids
               FROM reactions WHERE message_id = ANY($1)
               GROUP BY message_id, value, workspace_id ORDER BY min(created_at)"#,
        )
        .bind(&ids)
        .fetch_all(self.db)
        .await?;
        let mut reactions: HashMap<String, Vec<Value>> = HashMap::new();
        for r in rs {
            reactions.entry(r.message_id.clone()).or_default().push(json!({
                "_id": r.id, "_creationTime": r.created_at, "workspaceId": r.workspace_id,
                "messageId": r.message_id, "value": r.value,
                "count": r.member_ids.len(), "memberIds": r.member_ids,
            }));
        }

        #[derive(FromRow)]
        struct T {
            parent_message_id: String,
            created_at: i64,
            name: Option<String>,
            image: Option<String>,
            cnt: i64,
        }
        let ts: Vec<T> = sqlx::query_as(
            r#"SELECT DISTINCT ON (m.parent_message_id) m.parent_message_id, m.created_at, u.name, u.image,
                      count(*) OVER (PARTITION BY m.parent_message_id) cnt
               FROM messages m JOIN members mm ON mm.id = m.member_id JOIN users u ON u.id = mm.user_id
               WHERE m.parent_message_id = ANY($1)
               ORDER BY m.parent_message_id, m.created_at DESC, m.id DESC"#,
        )
        .bind(&ids)
        .fetch_all(self.db)
        .await?;
        let threads: HashMap<String, T> = ts.into_iter().map(|t| (t.parent_message_id.clone(), t)).collect();

        // "replied to a thread: …" — a snippet of the thread's first message
        let bids: Vec<String> = rows.iter().filter_map(|r| r.broadcast_of.clone()).collect();
        let broadcast_roots: HashMap<String, String> = if bids.is_empty() {
            HashMap::new()
        } else {
            sqlx::query_as::<_, (String, String)>("SELECT id, body FROM messages WHERE id = ANY($1)")
                .bind(&bids)
                .fetch_all(self.db)
                .await?
                .into_iter()
                .map(|(id, body)| (id, delta_text(&body).chars().take(80).collect()))
                .collect()
        };

        // pins: who pinned it ("Pinned by Aysel")
        let pins: HashMap<String, (String, String)> = sqlx::query_as::<_, (String, String, String)>(
            r#"SELECT p.message_id, coalesce(u.name, ''), p.member_id
               FROM pins p JOIN members mm ON mm.id = p.member_id JOIN users u ON u.id = mm.user_id
               WHERE p.message_id = ANY($1)"#,
        )
        .bind(&ids)
        .fetch_all(self.db)
        .await?
        .into_iter()
        .map(|(mid, name, member)| (mid, (name, member)))
        .collect();

        // attachments: images render inline, anything else as a file card
        let file_ids: Vec<String> = rows.iter().filter_map(|r| r.image.clone()).collect();
        let files: HashMap<String, (String, String, i64)> = if file_ids.is_empty() {
            HashMap::new()
        } else {
            sqlx::query_as::<_, (String, String, String, i64)>(
                "SELECT id, content_type, name, size_bytes FROM files WHERE id = ANY($1)",
            )
            .bind(&file_ids)
            .fetch_all(self.db)
            .await?
            .into_iter()
            .map(|(id, ct, name, size)| (id, (ct, name, size)))
            .collect()
        };

        Ok(rows
            .into_iter()
            .filter_map(|r| {
                let (member, user) = authors.get(&r.member_id)?.clone();
                let mut v = serde_json::to_value(&r).ok()?;
                let t = threads.get(&r.id);
                let o = v.as_object_mut()?;
                if let Some(fid) = &r.image {
                    let url = format!("/api/files/{fid}");
                    match files.get(fid) {
                        Some((ct, name, size)) if !ct.starts_with("image/") => {
                            o.remove("image");
                            o.insert("file".into(), json!({ "url": url, "name": name, "contentType": ct, "size": size }));
                        }
                        _ => {
                            o.insert("image".into(), json!(url));
                        }
                    }
                }
                o.insert("member".into(), serde_json::to_value(member).ok()?);
                o.insert("user".into(), serde_json::to_value(user).ok()?);
                if let Some(app) = &r.app_name {
                    // Slack shows the app, not the person who set it up
                    if let Some(u) = o.get_mut("user").and_then(Value::as_object_mut) {
                        u.insert("name".into(), json!(app));
                        u.remove("image");
                    }
                }
                o.insert("reactions".into(), json!(reactions.remove(&r.id).unwrap_or_default()));
                if let Some(b) = &r.broadcast_of {
                    o.insert("broadcastRoot".into(), json!({ "id": b, "text": broadcast_roots.get(b).cloned().unwrap_or_default() }));
                }
                if let Some((name, member)) = pins.get(&r.id) {
                    o.insert("pinnedBy".into(), json!({ "name": name, "memberId": member }));
                }
                o.insert("threadCount".into(), json!(t.map(|t| t.cnt).unwrap_or(0)));
                o.insert("threadImage".into(), json!(t.and_then(|t| t.image.clone())));
                o.insert("threadName".into(), json!(t.and_then(|t| t.name.clone()).unwrap_or_default()));
                o.insert("threadTimestamp".into(), json!(t.map(|t| t.created_at).unwrap_or(0)));
                Some(v)
            })
            .collect())
    }

    /// `can_read` + `location` for a whole list, in at most three queries:
    /// message id -> (readable by `me`, where it lives).
    async fn places(&self, msgs: &[MessageRow], me: &MemberRow) -> ApiResult<HashMap<String, (bool, Value)>> {
        type Place = (Option<String>, Option<String>);
        let parents: Vec<&str> = msgs.iter().filter_map(|m| m.parent_message_id.as_deref()).collect();
        let roots: HashMap<String, Place> = if parents.is_empty() {
            HashMap::new()
        } else {
            sqlx::query_as::<_, (String, Option<String>, Option<String>)>(
                "SELECT id, channel_id, conversation_id FROM messages WHERE id = ANY($1)",
            )
            .bind(&parents).fetch_all(self.db).await?
            .into_iter().map(|(id, ch, cv)| (id, (ch, cv))).collect()
        };
        // a reply may name only its thread
        let place = |m: &MessageRow| -> Place {
            let root = m.parent_message_id.as_ref().and_then(|p| roots.get(p));
            (
                m.channel_id.clone().or_else(|| root.and_then(|r| r.0.clone())),
                m.conversation_id.clone().or_else(|| root.and_then(|r| r.1.clone())),
            )
        };
        let placed: Vec<(&MessageRow, Place)> = msgs.iter().map(|m| (m, place(m))).collect();
        let ch_ids: Vec<&str> = placed.iter().filter_map(|(_, p)| p.0.as_deref()).collect();
        let cv_ids: Vec<&str> = placed.iter().filter_map(|(_, p)| p.1.as_deref()).collect();

        // id -> (name, workspace, private, am I in it)
        let channels: HashMap<String, (String, String, bool, bool)> = if ch_ids.is_empty() {
            HashMap::new()
        } else {
            sqlx::query_as::<_, (String, String, String, bool, bool)>(
                "SELECT ch.id, ch.name, ch.workspace_id, ch.is_private,
                        EXISTS (SELECT 1 FROM channel_members x WHERE x.channel_id = ch.id AND x.member_id = $2)
                   FROM channels ch WHERE ch.id = ANY($1)",
            )
            .bind(&ch_ids).bind(&me.id).fetch_all(self.db).await?
            .into_iter().map(|(id, name, ws, private, mine)| (id, (name, ws, private, mine))).collect()
        };
        // id -> (am I one of the two, the other member, their name)
        let convs: HashMap<String, (bool, String, Option<String>)> = if cv_ids.is_empty() {
            HashMap::new()
        } else {
            sqlx::query_as::<_, (String, bool, String, Option<String>)>(
                "SELECT c.id, $2 IN (c.member_one_id, c.member_two_id), o.id, u.name
                   FROM conversations c
                   JOIN members o ON o.id = CASE WHEN c.member_one_id = $2 THEN c.member_two_id ELSE c.member_one_id END
                   JOIN users u ON u.id = o.user_id
                  WHERE c.id = ANY($1)",
            )
            .bind(&cv_ids).bind(&me.id).fetch_all(self.db).await?
            .into_iter().map(|(id, mine, other, name)| (id, (mine, other, name))).collect()
        };

        Ok(placed
            .into_iter()
            .map(|(m, (ch, cv))| {
                let readable = m.workspace_id == me.workspace_id
                    && match (&cv, &ch) {
                        (Some(cv), _) => convs.get(cv).is_some_and(|c| c.0),
                        (None, Some(ch)) => channels
                            .get(ch)
                            .is_some_and(|(_, ws, private, mine)| *ws == me.workspace_id && ((!private && me.role != "guest") || *mine)),
                        (None, None) => true,
                    };
                let location = if let Some(ch) = ch {
                    let label = channels.get(&ch).map(|c| format!("#{}", c.0)).unwrap_or_else(|| "#deleted".into());
                    json!({ "kind": "channel", "channelId": ch, "label": label })
                } else if let Some(cv) = cv {
                    let other = convs.get(&cv);
                    let label = other.and_then(|c| c.2.clone()).unwrap_or_else(|| "Direct message".into());
                    json!({ "kind": "dm", "memberId": other.map(|c| &c.1), "label": label })
                } else {
                    json!({ "kind": "unknown", "label": "" })
                };
                (m.id.clone(), (readable, location))
            })
            .collect())
    }

    /// `populate` by message id; the same message may be listed twice.
    async fn populate_map(&self, mut rows: Vec<MessageRow>) -> ApiResult<HashMap<String, Value>> {
        let mut seen = std::collections::HashSet::new();
        rows.retain(|r| seen.insert(r.id.clone()));
        Ok(self
            .populate(rows)
            .await?
            .into_iter()
            .filter_map(|v| Some((v["_id"].as_str()?.to_string(), v)))
            .collect())
    }

    async fn messages_by_id(&self, ids: &[String]) -> ApiResult<Vec<MessageRow>> {
        Ok(sqlx::query_as(&format!("SELECT {MSG_COLS} FROM messages WHERE id = ANY($1)")).bind(ids).fetch_all(self.db).await?)
    }

    /// member id -> their user
    async fn users_of_members(&self, member_ids: &[String]) -> ApiResult<HashMap<String, UserRow>> {
        #[derive(FromRow)]
        struct MU {
            mid: String,
            #[sqlx(flatten)]
            u: UserRow,
        }
        let rows: Vec<MU> = sqlx::query_as(&format!(
            "SELECT m.id mid, u.{} FROM members m JOIN users u ON u.id = m.user_id WHERE m.id = ANY($1)",
            USER_COLS.replace(", ", ", u.")
        ))
        .bind(member_ids).fetch_all(self.db).await?;
        Ok(rows.into_iter().map(|r| (r.mid, r.u)).collect())
    }

    async fn dm_location(&self, conv_id: &str, me: &str) -> ApiResult<Value> {
        let other = self
            .conversation(conv_id)
            .await?
            .map(|c| if c.member_one_id == me { c.member_two_id } else { c.member_one_id });
        let name = match &other {
            Some(o) => self.user_of_member(o).await?.and_then(|u| u.name),
            None => None,
        };
        Ok(json!({ "kind": "dm", "memberId": other, "label": name.unwrap_or_else(|| "Direct message".into()) }))
    }

    /// Who should get a notification for a new message, and what it says.
    /// DM -> the other person; channel -> @mentioned members (@channel/@here
    /// = everyone); thread reply -> the thread starter. Never the sender.
    async fn notification(
        &self,
        me: &MemberRow,
        body: &str,
        channel_id: &Option<String>,
        conversation_id: &Option<String>,
        parent: &Option<String>,
    ) -> ApiResult<Option<Value>> {
        let text = delta_text(body);
        let lower = text.to_lowercase();
        let mut targets: Vec<String> = vec![]; // member ids
        // people named with @first: they hear it even in a muted channel (like Slack)
        let mut personal: Vec<String> = vec![];
        let mut muted_target: Option<String> = conversation_id.clone();
        if let Some(cv) = conversation_id {
            if let Some(c) = self.conversation(cv).await? {
                targets.push(if c.member_one_id == me.id { c.member_two_id } else { c.member_one_id });
            }
        } else {
            // only people in the channel are notified (@channel = channel members, like Slack)
            let ch_id = match (channel_id, parent) {
                (Some(ch), _) => Some(ch.clone()),
                (None, Some(p)) => self.message(p).await?.and_then(|r| r.channel_id),
                _ => None,
            };
            let all: Vec<(String, Option<String>)> = sqlx::query_as(
                r#"SELECT m.id, u.name FROM members m JOIN users u ON u.id = m.user_id
                   JOIN channel_members cm ON cm.member_id = m.id AND cm.channel_id = $2
                   WHERE m.workspace_id = $1"#,
            )
            .bind(&me.workspace_id)
            .bind(&ch_id)
            .fetch_all(self.db)
            .await?;
            let everyone = lower.contains("@channel") || lower.contains("@here");
            for (mid, name) in all {
                let first = name.unwrap_or_default().to_lowercase();
                let first = first.split_whitespace().next().unwrap_or("");
                let named = !first.is_empty() && lower.contains(&format!("@{first}"));
                if named {
                    personal.push(mid.clone());
                }
                if everyone || named {
                    targets.push(mid);
                }
            }
            // user groups: "@backend" names everyone in the group who is in this channel
            let groups: Vec<(String, Vec<String>)> = sqlx::query_as(
                r#"SELECT g.handle, coalesce(array_agg(gm.member_id) FILTER (WHERE gm.member_id IS NOT NULL), '{}')
                   FROM user_groups g LEFT JOIN user_group_members gm ON gm.group_id = g.id
                   WHERE g.workspace_id = $1 GROUP BY g.handle"#,
            ).bind(&me.workspace_id).fetch_all(self.db).await?;
            let in_channel: Vec<String> = sqlx::query_scalar("SELECT member_id FROM channel_members WHERE channel_id = $1")
                .bind(&ch_id).fetch_all(self.db).await?;
            for (handle, members) in groups {
                if mention_named(&lower, &handle) {
                    for m in members.into_iter().filter(|m| in_channel.contains(m)) {
                        personal.push(m.clone());
                        targets.push(m);
                    }
                }
            }
            muted_target = ch_id;
        }
        if let Some(p) = parent {
            // everyone following the thread (Slack): its author, people who
            // replied, and anyone who followed it, minus those who unfollowed
            let followers: Vec<String> = sqlx::query_scalar(THREAD_FOLLOWERS_SQL).bind(p).fetch_all(self.db).await?;
            targets.extend(followers);
            // unfollowed: only a direct @mention still reaches them
            let unfollowed: Vec<String> = sqlx::query_scalar(
                "SELECT member_id FROM thread_follows WHERE message_id = $1 AND NOT following",
            ).bind(p).fetch_all(self.db).await?;
            targets.retain(|m| !unfollowed.contains(m) || personal.contains(m));
        }
        targets.retain(|t| t != &me.id);
        targets.sort();
        targets.dedup();
        // muted channel / DM: no notification, except a direct @mention in a channel
        if let Some(t) = &muted_target {
            let muted: Vec<String> = sqlx::query_scalar(
                "SELECT member_id FROM conversation_prefs WHERE target_id = $1 AND muted AND member_id = ANY($2)",
            )
            .bind(t)
            .bind(&targets)
            .fetch_all(self.db)
            .await?;
            targets.retain(|m| !muted.contains(m) || personal.contains(m));
        }
        if targets.is_empty() {
            return Ok(None);
        }
        // people who paused notifications get nothing until the pause ends
        let users: Vec<String> = sqlx::query_scalar(
            "SELECT m.user_id FROM members m WHERE m.id = ANY($1)
               AND NOT EXISTS (SELECT 1 FROM dnd d WHERE d.user_id = m.user_id AND d.until > $2)",
        )
        .bind(&targets)
        .bind(now_ms())
        .fetch_all(self.db)
        .await?;
        // ... and people inside their daily do-not-disturb hours
        let scheduled: Vec<(String, i32, i32, i32)> = sqlx::query_as(
            "SELECT user_id, start_min, end_min, tz_offset FROM dnd_schedule WHERE user_id = ANY($1)",
        ).bind(&users).fetch_all(self.db).await?;
        let now = now_ms();
        let quiet: Vec<String> = scheduled.into_iter()
            .filter(|(_, s, e, tz)| dnd_window_until(*s, *e, *tz, now).is_some())
            .map(|(u, ..)| u).collect();
        let users: Vec<String> = users.into_iter().filter(|u| !quiet.contains(u)).collect();
        if users.is_empty() {
            return Ok(None);
        }
        let sender = self.user_of_member(&me.id).await?.and_then(|u| u.name).unwrap_or_default();
        let ws = &me.workspace_id;
        let (title, mut url) = match channel_id {
            Some(ch) => {
                let name = self.channel(ch).await?.map(|c| c.name).unwrap_or_default();
                (format!("{sender} in #{name}"), format!("/workspace/{ws}/channel/{ch}"))
            }
            None => (sender.clone(), format!("/workspace/{ws}/member/{}", me.id)),
        };
        if let Some(p) = parent {
            url.push_str(&format!("?parentMessageId={p}"));
        }
        let preview = std::env::var("NOTIFY_PREVIEW").as_deref() != Ok("false");
        let body = if preview {
            let mut t: String = text.chars().take(140).collect();
            if text.chars().count() > 140 {
                t.push('…');
            }
            if t.is_empty() { "Sent an image".into() } else { t }
        } else {
            "New message".into()
        };
        Ok(Some(json!({ "users": users, "title": title, "body": body, "url": url })))
    }

    /// Checks that `me` may post to this channel / DM / thread (and owns the
    /// attachment). Returns the DM conversation id, if any.
    async fn check_post_target(
        &self,
        me: &MemberRow,
        channel_id: &Option<String>,
        conversation_id: &Option<String>,
        parent_message_id: &Option<String>,
        image: &Option<String>,
    ) -> ApiResult<Option<String>> {
        let c = self;
        // target must belong to this workspace and be readable by the author
        if let Some(ch) = channel_id {
            let Some(ch) = c.channel(ch).await? else { return Err(forbidden()) };
            if !c.can_see_channel(&ch, me).await? {
                return Err(forbidden());
            }
            if ch.archived_at.is_some() {
                return Err(bad("This channel has been archived"));
            }
            // posting in a channel needs membership (Slack shows "Join channel" instead)
            if parent_message_id.is_none() && !c.in_channel(&ch.id, &me.id).await? {
                return Err(bad("Join the channel to send messages"));
            }
            // announcement channels: only post_in_announcement starts messages (replies if allowed)
            if ch.posting == "admins" && !c.can(me, Perm::PostInAnnouncement).await? && (parent_message_id.is_none() || !ch.thread_replies) {
                return Err(bad("Only Workspace Admins can post in this channel"));
            }
        }
        let conversation_id = c.resolve_conversation(channel_id, conversation_id, parent_message_id).await?;
        if let Some(cv) = &conversation_id {
            let ok = c.conversation(cv).await?.is_some_and(|x| x.member_one_id == me.id || x.member_two_id == me.id);
            if !ok {
                return Err(forbidden());
            }
        }
        if let Some(p) = parent_message_id {
            match c.message(p).await? {
                Some(root) if root.workspace_id == me.workspace_id && root.parent_message_id.is_none() => {
                    if !c.can_read(&root, me).await? {
                        return Err(forbidden());
                    }
                    if let Some(rc) = &root.channel_id {
                        if let Some(x) = c.channel(rc).await? {
                            if x.archived_at.is_some() {
                                return Err(bad("This channel has been archived"));
                            }
                            // also when the reply names only the thread (no channelId)
                            if x.posting == "admins" && !x.thread_replies && !c.can(me, Perm::PostInAnnouncement).await? {
                                return Err(bad("Only Workspace Admins can post in this channel"));
                            }
                            if c.channel_denies(me, Some(rc), None, "thread_replies").await? {
                                return Err(bad("Thread replies are turned off in this channel"));
                            }
                        }
                    }
                }
                _ => return Err(bad("Invalid thread")),
            }
        }
        if let Some(img) = image {
            let owner: Option<String> = sqlx::query_scalar("SELECT user_id FROM files WHERE id = $1")
                .bind(img).fetch_optional(c.db).await?;
            if owner.as_deref() != Some(me.user_id.as_str()) {
                return Err(bad("Invalid attachment"));
            }
        }
        if channel_id.is_none() && conversation_id.is_none() {
            return Err(bad("channelId or conversationId required"));
        }
        Ok(conversation_id)
    }

    /// Conversation of a thread root when replying inside a DM thread.
    async fn resolve_conversation(
        &self,
        channel_id: &Option<String>,
        conversation_id: &Option<String>,
        parent: &Option<String>,
    ) -> ApiResult<Option<String>> {
        if conversation_id.is_some() || channel_id.is_some() {
            return Ok(conversation_id.clone());
        }
        match parent {
            Some(p) => Ok(self.message(p).await?.and_then(|r| r.conversation_id)),
            None => Ok(None),
        }
    }
}

/// MSG_COLS of the table aliased `alias`.
fn msg_cols(alias: &str) -> String {
    MSG_COLS.split(", ").map(|c| format!("{alias}.{c}")).collect::<Vec<_>>().join(", ")
}

// ---- endpoint ---------------------------------------------------------------------

pub async fn handle(
    State(st): State<AppState>,
    MaybeUser(uid): MaybeUser,
    ClientIp(ip): ClientIp,
    Path(name): Path<String>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> ApiResult<Response> {
    let raw = body.map(|b| b.0).unwrap_or_else(|| json!({}));
    // only a well-formed address is compared with allowlists
    let ctx = Ctx { db: &st.db, st: &st, uid: uid.clone(), ip: ip.clone().filter(|x| x.parse::<std::net::IpAddr>().is_ok()) };
    let out = match dispatch(&ctx, &name, raw.clone()).await {
        Ok(o) => o,
        Err(e) => {
            if !matches!(e, ApiError::Internal(_)) {
                tracing::warn!(rpc = %name, "rejected: {e}");
            }
            return Err(e);
        }
    };
    // per-user state: refetch just that query for this user, not every query everywhere
    // per-user changes: refresh only that user's affected queries
    let only: Option<&[&str]> = match name.as_str() {
        // (unread.markRead publishes its own event, with the read time)
        "unread.markAllRead" => Some(&["unread.get", "unread.messages"]),
        "prefs.set" => Some(&["prefs.get"]),
        "threads.follow" => Some(&["threads.following", "threads.list"]),
        "sections.create" | "sections.rename" | "sections.remove" | "sections.move" => Some(&["sections.get"]),
        "mfa.enable" | "mfa.disable" | "mfa.recoveryCodes" => Some(&["mfa.status"]),
        _ => None,
    };
    if let (None, None, Some(have)) = (only, &out.ws, headers.get(ETAG)) {
        return tagged(&out.value, have);
    }
    let mut hint = None;
    if let Some(only) = only {
        st.hub
            .publish_direct(&st.db, &out.extra, json!({ "type": "invalidate", "only": only }))
            .await;
    } else if let Some(ws) = &out.ws {
        audit_at(&st.db, uid.as_deref(), &name, raw, Some(ws.as_str()).filter(|w| !w.is_empty()), ip.as_deref()).await;
        hint = publish_out(&st, ws, out.scoped, &out.extra, out.notify).await;
    }
    // the caller's own client refetches what the change touched right away
    // (remote.ts; without the header it refetches everything)
    let mut res = Json(out.value).into_response();
    if let Some(h) = hint.and_then(|h| HeaderValue::from_str(&h.to_string()).ok()) {
        res.headers_mut().insert(INVALIDATE, h);
    }
    Ok(res)
}

/// Sent by the client with a query: the tag of the answer it holds ("" for
/// none). The answer carries its own tag.
pub const ETAG: HeaderName = HeaderName::from_static("x-openping-etag");
/// What a mutation touched, for the caller's own client.
pub const INVALIDATE: HeaderName = HeaderName::from_static("x-openping-invalidate");

/// A query's answer, or an empty 204 when the client already holds the same
/// one: most refetches change nothing, and lists like members.get are big.
fn tagged(value: &Value, have: &HeaderValue) -> ApiResult<Response> {
    use sha2::{Digest, Sha256};
    let body = serde_json::to_vec(value)?;
    let tag: String = Sha256::digest(&body)[..12].iter().map(|b| format!("{b:02x}")).collect();
    if have.as_bytes() == tag.as_bytes() {
        return Ok(StatusCode::NO_CONTENT.into_response());
    }
    Ok(([(ETAG, tag.as_str()), (header::CONTENT_TYPE, "application/json")], body).into_response())
}

/// Realtime event for a mutation: scoped when the handler described one,
/// else "workspace changed". Returns the caller's refetch hint.
async fn publish_out(st: &AppState, ws: &str, scoped: Option<Change>, extra: &[String], notify: Option<Value>) -> Option<Value> {
    match scoped {
        Some(mut change) => {
            if !extra.is_empty() {
                // nothing scoped sets `extra` today; never drop it silently
                st.hub.publish(&st.db, ws, extra, None).await;
            }
            change.notify = notify;
            st.hub.publish_change(&st.db, &change).await;
            if !change.refresh_users.is_empty() {
                st.hub.publish_direct(&st.db, &change.refresh_users, json!({ "type": "invalidate", "workspaceId": ws })).await;
                return None;
            }
            Some(change.hint())
        }
        None => {
            st.hub.publish(&st.db, ws, extra, notify.as_ref()).await;
            None
        }
    }
}

async fn dispatch(c: &Ctx<'_>, name: &str, a: Value) -> ApiResult<Out> {
    match name {
        // ---- shared channels with other OpenPing servers (src/federation)
        n if n.starts_with("federation.") => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct W { workspace_id: String }
            let w: W = serde_json::from_value(a.clone()).map_err(|_| bad("workspaceId required"))?;
            let me = c.require_member(&w.workspace_id).await?;
            let can_manage = c.can(&me, Perm::ManageFederation).await?;
            let caller = crate::federation::Caller { member_id: &me.id, role: &me.role, can_manage, uid: c.uid.as_deref(), ip: c.ip.as_deref() };
            q(crate::federation::rpc(c.st, caller, n, a, &w.workspace_id).await?)
        }
        // ---- users
        "users.current" => {
            let Some(uid) = &c.uid else { return q(Value::Null) };
            let u: Option<UserRow> = sqlx::query_as(&format!("SELECT {USER_COLS} FROM users WHERE id = $1"))
                .bind(uid)
                .fetch_optional(c.db)
                .await?;
            q(u)
        }

        // ---- workspaces
        "workspaces.get" => {
            let Some(uid) = &c.uid else { return q(json!([])) };
            let rows: Vec<WorkspaceRow> = sqlx::query_as(
                "SELECT w.* FROM workspaces w JOIN members m ON m.workspace_id = w.id WHERE m.user_id = $1 ORDER BY w.created_at",
            )
            .bind(uid)
            .fetch_all(c.db)
            .await?;
            q(rows)
        }
        "workspaces.getById" => {
            #[derive(Deserialize)]
            struct A { id: String }
            let a: A = args(a)?;
            if c.member_lax(&a.id).await?.is_none() {
                return q(Value::Null);
            }
            let w: Option<WorkspaceRow> =
                sqlx::query_as("SELECT * FROM workspaces WHERE id = $1").bind(&a.id).fetch_optional(c.db).await?;
            q(w)
        }
        "workspaces.getInfoById" => {
            #[derive(Deserialize)]
            struct A { id: String }
            let a: A = args(a)?;
            if c.uid.is_none() {
                return q(Value::Null);
            }
            let name: Option<String> =
                sqlx::query_scalar("SELECT name FROM workspaces WHERE id = $1").bind(&a.id).fetch_optional(c.db).await?;
            q(json!({ "name": name, "isMember": c.member_lax(&a.id).await?.is_some() }))
        }
        "workspaces.create" => {
            #[derive(Deserialize)]
            struct A { name: String }
            let a: A = args(a)?;
            let uid = c.user()?;
            let name = a.name.trim();
            if name.len() < 3 || name.len() > 80 {
                return Err(bad("Workspace name must be 3-80 characters"));
            }
            let (ws, now) = (new_id(), now_ms());
            let mut tx = c.db.begin().await?;
            sqlx::query("INSERT INTO workspaces (id, created_at, name, user_id, join_code) VALUES ($1,$2,$3,$4,$5)")
                .bind(&ws).bind(now).bind(name).bind(uid).bind(join_code())
                .execute(&mut *tx).await?;
            let member = new_id();
            sqlx::query("INSERT INTO members (id, created_at, user_id, workspace_id, role) VALUES ($1,$2,$3,$4,'admin')")
                .bind(&member).bind(now).bind(uid).bind(&ws)
                .execute(&mut *tx).await?;
            let general = new_id();
            sqlx::query("INSERT INTO channels (id, created_at, name, workspace_id, created_by, description) VALUES ($1,$2,'general',$3,$4,'This is the one channel that will always include everyone.')")
                .bind(&general).bind(now).bind(&ws).bind(&member)
                .execute(&mut *tx).await?;
            sqlx::query("INSERT INTO channel_members (channel_id, member_id, joined_at) VALUES ($1,$2,$3)")
                .bind(&general).bind(&member).bind(now)
                .execute(&mut *tx).await?;
            tx.commit().await?;
            m(&ws, &ws)
        }
        // ---- email invitations (admin creates a personal link per address)
        "invites.list" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String }
            let a: A = args(a)?;
            c.require_any(&a.workspace_id, &[Perm::InviteMembers, Perm::InviteGuests]).await?;
            let rows: Vec<(String, String, i64, i64, String)> = sqlx::query_as(
                "SELECT token, email, created_at, expires_at, role FROM invites
                 WHERE workspace_id = $1 AND accepted_at IS NULL AND expires_at > $2 ORDER BY created_at DESC",
            ).bind(&a.workspace_id).bind(now_ms()).fetch_all(c.db).await?;
            q(rows.into_iter().map(|(t, e, at, exp, r)| json!({ "token": t, "email": e, "createdAt": at, "expiresAt": exp, "role": r })).collect::<Vec<_>>())
        }
        "invites.create" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String, emails: Vec<String>, role: Option<String>, channel_ids: Option<Vec<String>> }
            let a: A = args(a)?;
            let me = c.require_member(&a.workspace_id).await?;
            if a.emails.is_empty() || a.emails.len() > 50 {
                return Err(bad("Add between 1 and 50 email addresses"));
            }
            let role = a.role.unwrap_or_else(|| "member".into());
            if role != "member" && role != "guest" {
                return Err(bad("Invalid account type"));
            }
            if !c.can(&me, if role == "guest" { Perm::InviteGuests } else { Perm::InviteMembers }).await? {
                return Err(governance::no_perm());
            }
            let channel_ids = a.channel_ids.unwrap_or_default();
            if role == "guest" {
                if channel_ids.is_empty() {
                    return Err(bad("Pick at least one channel for guests"));
                }
                let ok: i64 = sqlx::query_scalar("SELECT count(*) FROM channels WHERE id = ANY($1) AND workspace_id = $2 AND archived_at IS NULL")
                    .bind(&channel_ids).bind(&a.workspace_id).fetch_one(c.db).await?;
                if ok != channel_ids.len() as i64 {
                    return Err(bad("Invalid channel"));
                }
            }
            let mut out = vec![];
            for raw in &a.emails {
                let email = raw.trim().to_lowercase();
                let valid = email.len() <= 254 && email.split_once('@').is_some_and(|(u, d)| !u.is_empty() && d.contains('.'))
                    && !email.contains(char::is_whitespace);
                if !valid {
                    return Err(bad(&format!("\"{}\" isn't a valid email address", raw.trim())));
                }
                let already: bool = sqlx::query_scalar(
                    "SELECT EXISTS (SELECT 1 FROM members m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = $1 AND u.email = $2)",
                ).bind(&a.workspace_id).bind(&email).fetch_one(c.db).await?;
                if already {
                    out.push(json!({ "email": email, "member": true }));
                    continue;
                }
                // a fresh link replaces any pending one for the same address
                sqlx::query("DELETE FROM invites WHERE workspace_id = $1 AND email = $2 AND accepted_at IS NULL")
                    .bind(&a.workspace_id).bind(&email).execute(c.db).await?;
                let token = format!("{}{}", new_id(), new_id());
                sqlx::query(
                    "INSERT INTO invites (token, workspace_id, email, invited_by, created_at, expires_at, role, channel_ids) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
                ).bind(&token).bind(&a.workspace_id).bind(&email).bind(&me.id).bind(now_ms())
                .bind(now_ms() + 7 * 24 * 3600 * 1000).bind(&role)
                .bind(if role == "guest" { channel_ids.clone() } else { vec![] }).execute(c.db).await?;
                out.push(json!({ "email": email, "token": token }));
            }
            m(out, &a.workspace_id)
        }
        "invites.revoke" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String, token: String }
            let a: A = args(a)?;
            c.require_any(&a.workspace_id, &[Perm::InviteMembers, Perm::InviteGuests]).await?;
            sqlx::query("DELETE FROM invites WHERE token = $1 AND workspace_id = $2").bind(&a.token).bind(&a.workspace_id).execute(c.db).await?;
            m(true, &a.workspace_id)
        }
        // the invite page: which workspace, for which address (signed-in user only)
        "invites.info" => {
            #[derive(Deserialize)]
            struct A { token: String }
            let a: A = args(a)?;
            c.user()?;
            let row: Option<(String, String, String, Option<i64>, i64)> = sqlx::query_as(
                "SELECT i.workspace_id, w.name, i.email, i.accepted_at, i.expires_at FROM invites i JOIN workspaces w ON w.id = i.workspace_id WHERE i.token = $1",
            ).bind(&a.token).fetch_optional(c.db).await?;
            let Some((ws, wname, email, accepted, exp)) = row else { return q(Value::Null) };
            q(json!({ "workspaceId": ws, "workspaceName": wname, "email": email,
                      "status": if accepted.is_some() { "used" } else if exp < now_ms() { "expired" } else { "ok" } }))
        }
        "invites.accept" => {
            #[derive(Deserialize)]
            struct A { token: String }
            let a: A = args(a)?;
            let uid = c.user()?.to_string();
            let row: Option<(String, String, Option<i64>, i64, String, Vec<String>)> = sqlx::query_as(
                "SELECT workspace_id, email, accepted_at, expires_at, role, channel_ids FROM invites WHERE token = $1",
            ).bind(&a.token).fetch_optional(c.db).await?;
            let Some((ws, email, accepted, exp, role, channel_ids)) = row else { return Err(bad("This invitation isn't valid")) };
            if accepted.is_some() || exp < now_ms() {
                return Err(bad("This invitation has expired or was already used"));
            }
            let my_email: String = sqlx::query_scalar("SELECT email FROM users WHERE id = $1").bind(&uid).fetch_one(c.db).await?;
            if my_email.to_lowercase() != email {
                return Err(bad(&format!("This invitation is for {email}")));
            }
            let mut joined = None;
            if c.member_lax(&ws).await?.is_none() {
                let member = new_id();
                let mut tx = c.db.begin().await?;
                sqlx::query("INSERT INTO members (id, created_at, user_id, workspace_id, role) VALUES ($1,$2,$3,$4,$5)")
                    .bind(&member).bind(now_ms()).bind(&uid).bind(&ws).bind(&role).execute(&mut *tx).await?;
                if role == "guest" {
                    // guests start in the channels they were invited to (not #general)
                    sqlx::query(
                        r#"INSERT INTO channel_members (channel_id, member_id, joined_at)
                           SELECT id, $2, $3 FROM channels WHERE workspace_id = $1 AND id = ANY($4)"#,
                    ).bind(&ws).bind(&member).bind(now_ms()).bind(&channel_ids).execute(&mut *tx).await?;
                } else {
                    sqlx::query(
                        r#"INSERT INTO channel_members (channel_id, member_id, joined_at)
                           SELECT id, $2, $3 FROM channels WHERE workspace_id = $1 AND name = 'general' AND NOT is_private"#,
                    ).bind(&ws).bind(&member).bind(now_ms()).execute(&mut *tx).await?;
                }
                tx.commit().await?;
                joined = Some(member);
            }
            sqlx::query("UPDATE invites SET accepted_at = $2 WHERE token = $1").bind(&a.token).bind(now_ms()).execute(c.db).await?;
            let change = match joined {
                Some(member) => member_joined(c.db, &ws, &member).await?,
                None => None,
            };
            scoped(&ws, &ws, change)
        }
        "workspaces.join" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { join_code: String, workspace_id: String }
            let a: A = args(a)?;
            let uid = c.user()?;
            let code: Option<String> = sqlx::query_scalar("SELECT join_code FROM workspaces WHERE id = $1")
                .bind(&a.workspace_id).fetch_optional(c.db).await?;
            let Some(code) = code else { return Err(ApiError::NotFound("Workspace not found".into())) };
            // six characters: don't let anyone try them all
            if crate::auth::JOIN_FAILURES.reached(uid, 20) {
                return Err(bad("Too many attempts. Try again in 15 minutes."));
            }
            if code != a.join_code.to_lowercase() {
                crate::auth::JOIN_FAILURES.add(uid);
                return Err(bad("Invalid join code."));
            }
            if c.member_lax(&a.workspace_id).await?.is_some() {
                return Err(bad("Already a member of this workspace."));
            }
            let member = new_id();
            let mut tx = c.db.begin().await?;
            sqlx::query("INSERT INTO members (id, created_at, user_id, workspace_id, role) VALUES ($1,$2,$3,$4,'member')")
                .bind(&member).bind(now_ms()).bind(uid).bind(&a.workspace_id)
                .execute(&mut *tx).await?;
            // new people land in #general, like Slack's default channel
            sqlx::query(
                r#"INSERT INTO channel_members (channel_id, member_id, joined_at)
                   SELECT id, $2, $3 FROM channels WHERE workspace_id = $1 AND name = 'general' AND NOT is_private"#,
            )
            .bind(&a.workspace_id).bind(&member).bind(now_ms())
            .execute(&mut *tx).await?;
            tx.commit().await?;
            scoped(&a.workspace_id, &a.workspace_id, member_joined(c.db, &a.workspace_id, &member).await?)
        }
        "workspaces.newJoinCode" => {
            #[derive(Deserialize)]
            struct A { id: String }
            let a: A = args(a)?;
            c.require(&a.id, Perm::InviteMembers).await?;
            sqlx::query("UPDATE workspaces SET join_code = $2 WHERE id = $1").bind(&a.id).bind(join_code()).execute(c.db).await?;
            m(&a.id, &a.id)
        }
        "workspaces.update" => {
            #[derive(Deserialize)]
            struct A { id: String, name: String }
            let a: A = args(a)?;
            c.require(&a.id, Perm::ManageWorkspace).await?;
            sqlx::query("UPDATE workspaces SET name = $2 WHERE id = $1").bind(&a.id).bind(a.name.trim()).execute(c.db).await?;
            m(&a.id, &a.id)
        }
        "workspaces.remove" => {
            #[derive(Deserialize)]
            struct A { id: String }
            let a: A = args(a)?;
            c.require(&a.id, Perm::DeleteWorkspace).await?;
            let users: Vec<String> = sqlx::query_scalar("SELECT user_id FROM members WHERE workspace_id = $1")
                .bind(&a.id).fetch_all(c.db).await?;
            sqlx::query("DELETE FROM workspaces WHERE id = $1").bind(&a.id).execute(c.db).await?;
            Ok(Out { scoped: None, notify: None, value: json!(a.id), ws: Some(a.id), extra: users })
        }

        // ---- channels
        "channels.get" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String }
            let a: A = args(a)?;
            let Some(me) = c.member_of(&a.workspace_id).await? else { return q(json!([])) };
            #[derive(FromRow)]
            struct Rw {
                #[sqlx(flatten)]
                ch: ChannelRow,
                is_member: bool,
                member_count: i64,
                last_at: Option<i64>,
            }
            let rows: Vec<Rw> = sqlx::query_as(&format!(
                r#"SELECT ch.*,
                          EXISTS (SELECT 1 FROM channel_members x WHERE x.channel_id = ch.id AND x.member_id = $2) is_member,
                          (SELECT count(*) FROM channel_members x WHERE x.channel_id = ch.id) member_count,
                          (SELECT max(m.created_at) FROM messages m WHERE m.channel_id = ch.id AND m.parent_message_id IS NULL) last_at
                   FROM channels ch WHERE ch.workspace_id = $1 AND {}
                   ORDER BY ch.name, ch.id"#,
                visible_channel_sql("$2")
            ))
            .bind(&a.workspace_id).bind(&me.id).fetch_all(c.db).await?;
            let out: Vec<Value> = rows
                .into_iter()
                .filter_map(|r| {
                    let created = r.ch.created_at;
                    let mut v = serde_json::to_value(r.ch).ok()?;
                    v["isMember"] = json!(r.is_member);
                    v["memberCount"] = json!(r.member_count);
                    // for "Sort by most recent activity" in the sidebar
                    v["lastActivity"] = json!(r.last_at.unwrap_or(created));
                    Some(v)
                })
                .collect();
            q(out)
        }
        "channels.getById" => {
            #[derive(Deserialize)]
            struct A { id: String }
            let a: A = args(a)?;
            let Some(ch) = c.channel(&a.id).await? else { return q(Value::Null) };
            let Some(me) = c.member_of(&ch.workspace_id).await? else { return q(Value::Null) };
            if !c.can_see_channel(&ch, &me).await? {
                return q(Value::Null);
            }
            q(c.channel_view(ch, &me).await?)
        }
        "channels.create" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { name: String, workspace_id: String, is_private: Option<bool>, description: Option<String> }
            let a: A = args(a)?;
            // like Slack's default: any member (not guests) may create channels
            let perm = if a.is_private.unwrap_or(false) { Perm::CreatePrivateChannel } else { Perm::CreatePublicChannel };
            let me = c.require(&a.workspace_id, perm).await?;
            let name = channel_name(&a.name)?;
            let taken: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM channels WHERE workspace_id = $1 AND name = $2)")
                .bind(&a.workspace_id).bind(&name).fetch_one(c.db).await?;
            if taken {
                return Err(bad("That name is already taken by a channel"));
            }
            let description = a.description.unwrap_or_default().trim().to_string();
            if description.chars().count() > 250 {
                return Err(bad("Description can be at most 250 characters"));
            }
            let (id, now) = (new_id(), now_ms());
            let mut tx = c.db.begin().await?;
            sqlx::query("INSERT INTO channels (id, created_at, name, workspace_id, is_private, description, created_by, classification_id)
                         VALUES ($1,$2,$3,$4,$5,$6,$7,(SELECT default_classification_id FROM workspaces WHERE id = $4))")
                .bind(&id).bind(now).bind(&name).bind(&a.workspace_id).bind(a.is_private.unwrap_or(false)).bind(&description).bind(&me.id)
                .execute(&mut *tx).await?;
            sqlx::query("INSERT INTO channel_members (channel_id, member_id, joined_at) VALUES ($1,$2,$3)")
                .bind(&id).bind(&me.id).bind(now)
                .execute(&mut *tx).await?;
            tx.commit().await?;
            m(&id, &a.workspace_id)
        }
        "channels.update" => {
            #[derive(Deserialize)]
            struct A { id: String, name: Option<String>, topic: Option<String>, description: Option<String> }
            let a: A = args(a)?;
            let Some(ch) = c.channel(&a.id).await? else { return Err(ApiError::NotFound("Channel not found".into())) };
            let me = c.require_member(&ch.workspace_id).await?;
            if !c.can_see_channel(&ch, &me).await? {
                return Err(forbidden());
            }
            if let Some(n) = &a.name {
                // renaming: the channel's creator and manage_channels
                if ch.created_by.as_deref() != Some(me.id.as_str()) && !c.can(&me, Perm::ManageChannels).await? {
                    return Err(forbidden());
                }
                if ch.name == "general" {
                    return Err(bad("#general can't be renamed"));
                }
                let n = channel_name(n)?;
                let taken: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM channels WHERE workspace_id = $1 AND name = $2 AND id <> $3)")
                    .bind(&ch.workspace_id).bind(&n).bind(&ch.id).fetch_one(c.db).await?;
                if taken {
                    return Err(bad("That name is already taken by a channel"));
                }
                sqlx::query("UPDATE channels SET name = $2 WHERE id = $1").bind(&a.id).bind(n).execute(c.db).await?;
            }
            // topic & description: anyone in the channel, as in Slack
            for (field, value) in [("topic", &a.topic), ("description", &a.description)] {
                let Some(v) = value else { continue };
                let v = v.trim();
                if v.chars().count() > 250 {
                    return Err(bad("Topic and description can be at most 250 characters"));
                }
                if !c.in_channel(&ch.id, &me.id).await? && !c.can(&me, Perm::ManageChannels).await? {
                    return Err(forbidden());
                }
                sqlx::query(&format!("UPDATE channels SET {field} = $2 WHERE id = $1")).bind(&a.id).bind(v).execute(c.db).await?;
            }
            m(&a.id, &ch.workspace_id)
        }
        "channels.remove" => {
            #[derive(Deserialize)]
            struct A { id: String }
            let a: A = args(a)?;
            let Some(ch) = c.channel(&a.id).await? else { return Err(ApiError::NotFound("Channel not found".into())) };
            let me = c.require_member(&ch.workspace_id).await?;
            if ch.created_by.as_deref() != Some(me.id.as_str()) && !c.can(&me, Perm::ManageChannels).await? {
                return Err(forbidden());
            }
            let held: bool = sqlx::query_scalar(
                "SELECT EXISTS (SELECT 1 FROM messages m JOIN legal_holds h ON h.member_id = m.member_id AND h.released_at IS NULL
                                 WHERE m.channel_id = $1)",
            ).bind(&ch.id).fetch_one(c.db).await?;
            if held {
                return Err(bad("This channel has messages under legal hold. Archive it instead."));
            }
            if ch.name == "general" {
                return Err(bad("#general can't be deleted"));
            }
            sqlx::query("DELETE FROM channels WHERE id = $1").bind(&a.id).execute(c.db).await?;
            m(&a.id, &ch.workspace_id)
        }
        // Slack "Change to a private / public channel": creator or admin; not #general.
        // Current members stay; once private, only members can see it.
        "channels.setPrivate" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { id: String, is_private: bool }
            let a: A = args(a)?;
            let Some(ch) = c.channel(&a.id).await? else { return Err(ApiError::NotFound("Channel not found".into())) };
            let me = c.require_member(&ch.workspace_id).await?;
            if !c.can_see_channel(&ch, &me).await? {
                return Err(forbidden());
            }
            if ch.created_by.as_deref() != Some(me.id.as_str()) && !c.can(&me, Perm::ManageChannels).await? {
                return Err(forbidden());
            }
            if ch.name == "general" {
                return Err(bad("#general is always public"));
            }
            sqlx::query("UPDATE channels SET is_private = $2 WHERE id = $1").bind(&a.id).bind(a.is_private).execute(c.db).await?;
            m(&a.id, &ch.workspace_id)
        }
        // ---- classification labels
        "classifications.list" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String }
            let a: A = args(a)?;
            c.require_member(&a.workspace_id).await?;
            let rows: Vec<(String, String, String, String)> = sqlx::query_as(
                "SELECT id, name, color, description FROM classifications WHERE workspace_id = $1 ORDER BY created_at, id",
            ).bind(&a.workspace_id).fetch_all(c.db).await?;
            let default: Option<String> = sqlx::query_scalar("SELECT default_classification_id FROM workspaces WHERE id = $1")
                .bind(&a.workspace_id).fetch_one(c.db).await?;
            q(json!({
                "items": rows.into_iter().map(|(id, n, col, d)| json!({ "id": id, "name": n, "color": col, "description": d })).collect::<Vec<_>>(),
                "defaultId": default,
            }))
        }
        "admin.classificationSave" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String, id: Option<String>, name: String, color: String, description: Option<String> }
            let a: A = args(a)?;
            c.require(&a.workspace_id, Perm::ManageClassifications).await?;
            let label = a.name.trim();
            if label.is_empty() || label.chars().count() > 40 {
                return Err(bad("Name the label (up to 40 characters)"));
            }
            let color = a.color.trim();
            if !(color.len() == 7 && color.starts_with('#') && color[1..].chars().all(|ch| ch.is_ascii_hexdigit())) {
                return Err(bad("Pick a colour"));
            }
            let desc = a.description.unwrap_or_default();
            if desc.chars().count() > 200 {
                return Err(bad("Keep the description under 200 characters"));
            }
            let id = match a.id {
                Some(id) => {
                    let r = sqlx::query("UPDATE classifications SET name = $3, color = $4, description = $5 WHERE id = $1 AND workspace_id = $2")
                        .bind(&id).bind(&a.workspace_id).bind(label).bind(color).bind(desc.trim()).execute(c.db).await?;
                    if r.rows_affected() == 0 {
                        return Err(ApiError::NotFound("Label not found".into()));
                    }
                    id
                }
                None => {
                    let id = new_id();
                    sqlx::query("INSERT INTO classifications (id, workspace_id, name, color, description, created_at) VALUES ($1,$2,$3,$4,$5,$6)")
                        .bind(&id).bind(&a.workspace_id).bind(label).bind(color).bind(desc.trim()).bind(now_ms()).execute(c.db).await?;
                    id
                }
            };
            m(&id, &a.workspace_id)
        }
        "admin.classificationRemove" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String, id: String }
            let a: A = args(a)?;
            c.require(&a.workspace_id, Perm::ManageClassifications).await?;
            sqlx::query("DELETE FROM classifications WHERE id = $1 AND workspace_id = $2").bind(&a.id).bind(&a.workspace_id).execute(c.db).await?;
            m(&a.id, &a.workspace_id)
        }
        "admin.classificationDefault" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String, id: Option<String> }
            let a: A = args(a)?;
            c.require(&a.workspace_id, Perm::ManageClassifications).await?;
            sqlx::query(
                "UPDATE workspaces SET default_classification_id = (SELECT id FROM classifications WHERE id = $2 AND workspace_id = $1) WHERE id = $1",
            ).bind(&a.workspace_id).bind(&a.id).execute(c.db).await?;
            m(true, &a.workspace_id)
        }
        "channels.setClassification" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { id: String, classification_id: Option<String> }
            let a: A = args(a)?;
            let Some(ch) = c.channel(&a.id).await? else { return Err(ApiError::NotFound("Channel not found".into())) };
            c.require(&ch.workspace_id, Perm::ManageClassifications).await?;
            if let Some(cl) = &a.classification_id {
                let ok: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM classifications WHERE id = $1 AND workspace_id = $2)")
                    .bind(cl).bind(&ch.workspace_id).fetch_one(c.db).await?;
                if !ok {
                    return Err(bad("Unknown label"));
                }
            }
            sqlx::query("UPDATE channels SET classification_id = $2 WHERE id = $1").bind(&a.id).bind(&a.classification_id).execute(c.db).await?;
            m(&a.id, &ch.workspace_id)
        }
        // Slack "Posting permissions" (admins only)
        "channels.setPosting" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { id: String, posting: String, thread_replies: bool }
            let a: A = args(a)?;
            if a.posting != "everyone" && a.posting != "admins" {
                return Err(bad("Invalid posting permission"));
            }
            let Some(ch) = c.channel(&a.id).await? else { return Err(ApiError::NotFound("Channel not found".into())) };
            c.require(&ch.workspace_id, Perm::ManageChannels).await?;
            sqlx::query("UPDATE channels SET posting = $2, thread_replies = $3 WHERE id = $1")
                .bind(&a.id).bind(&a.posting).bind(a.thread_replies).execute(c.db).await?;
            m(&a.id, &ch.workspace_id)
        }
        // Slack "Archive channel" / "Unarchive": creator or workspace admin; #general can't be archived
        "channels.archive" => {
            #[derive(Deserialize)]
            struct A { id: String, archived: bool }
            let a: A = args(a)?;
            let Some(ch) = c.channel(&a.id).await? else { return Err(ApiError::NotFound("Channel not found".into())) };
            let me = c.require_member(&ch.workspace_id).await?;
            if !c.can_see_channel(&ch, &me).await? {
                return Err(forbidden());
            }
            if ch.created_by.as_deref() != Some(me.id.as_str()) && !c.can(&me, Perm::ArchiveChannels).await? {
                return Err(forbidden());
            }
            if ch.name == "general" {
                return Err(bad("#general can't be archived"));
            }
            sqlx::query("UPDATE channels SET archived_at = $2 WHERE id = $1")
                .bind(&a.id).bind(a.archived.then(now_ms)).execute(c.db).await?;
            m(&a.id, &ch.workspace_id)
        }
        "channels.join" => {
            #[derive(Deserialize)]
            struct A { id: String }
            let a: A = args(a)?;
            let Some(ch) = c.channel(&a.id).await? else { return Err(ApiError::NotFound("Channel not found".into())) };
            let me = c.require_member(&ch.workspace_id).await?;
            if (ch.is_private || me.role == "guest") && !c.in_channel(&ch.id, &me.id).await? {
                return Err(forbidden());
            }
            if ch.archived_at.is_some() {
                return Err(bad("This channel has been archived"));
            }
            sqlx::query("INSERT INTO channel_members (channel_id, member_id, joined_at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING")
                .bind(&ch.id).bind(&me.id).bind(now_ms()).execute(c.db).await?;
            mark_read(c.db, &me.id, &ch.id).await?;
            c.membership_changed(&ch.id, &ch, &[me.id]).await
        }
        "channels.leave" => {
            #[derive(Deserialize)]
            struct A { id: String }
            let a: A = args(a)?;
            let Some(ch) = c.channel(&a.id).await? else { return Err(ApiError::NotFound("Channel not found".into())) };
            let me = c.require_member(&ch.workspace_id).await?;
            if ch.name == "general" {
                return Err(bad("Everyone stays in #general"));
            }
            sqlx::query("DELETE FROM channel_members WHERE channel_id = $1 AND member_id = $2")
                .bind(&ch.id).bind(&me.id).execute(c.db).await?;
            c.membership_changed(&ch.id, &ch, &[me.id]).await
        }
        "channels.members" => {
            #[derive(Deserialize)]
            struct A { id: String }
            let a: A = args(a)?;
            let Some(ch) = c.channel(&a.id).await? else { return q(json!([])) };
            let Some(me) = c.member_of(&ch.workspace_id).await? else { return q(json!([])) };
            if !c.can_see_channel(&ch, &me).await? {
                return q(json!([]));
            }
            let ids: Vec<String> = sqlx::query_scalar("SELECT member_id FROM channel_members WHERE channel_id = $1 ORDER BY joined_at, member_id")
                .bind(&ch.id).fetch_all(c.db).await?;
            q(ids)
        }
        "channels.addMembers" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { id: String, member_ids: Vec<String> }
            let a: A = args(a)?;
            let Some(ch) = c.channel(&a.id).await? else { return Err(ApiError::NotFound("Channel not found".into())) };
            let me = c.require_member(&ch.workspace_id).await?;
            // only people already in the channel can bring others in (guests can't);
            // manage_channels can add to any channel
            let mine = c.perms(&me).await?;
            if !(mine.has(Perm::ManageChannels) || (mine.has(Perm::AddChannelMembers) && c.in_channel(&ch.id, &me.id).await?)) {
                return Err(forbidden());
            }
            if a.member_ids.len() > 500 {
                return Err(bad("Too many members"));
            }
            let added = sqlx::query(
                r#"INSERT INTO channel_members (channel_id, member_id, joined_at)
                   SELECT $1, m.id, $4 FROM members m WHERE m.id = ANY($2) AND m.workspace_id = $3
                   ON CONFLICT DO NOTHING"#,
            )
            .bind(&ch.id).bind(&a.member_ids).bind(&ch.workspace_id).bind(now_ms())
            .execute(c.db).await?.rows_affected();
            c.membership_changed(added, &ch, &a.member_ids).await
        }
        "channels.removeMember" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { id: String, member_id: String }
            let a: A = args(a)?;
            let Some(ch) = c.channel(&a.id).await? else { return Err(ApiError::NotFound("Channel not found".into())) };
            let me = c.require_member(&ch.workspace_id).await?;
            if ch.created_by.as_deref() != Some(me.id.as_str()) && !c.can(&me, Perm::ManageChannels).await? {
                return Err(forbidden());
            }
            if ch.name == "general" {
                return Err(bad("Everyone stays in #general"));
            }
            sqlx::query("DELETE FROM channel_members WHERE channel_id = $1 AND member_id = $2")
                .bind(&ch.id).bind(&a.member_id).execute(c.db).await?;
            c.membership_changed(&ch.id, &ch, &[a.member_id]).await
        }

        // ---- members
        "members.current" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String }
            let a: A = args(a)?;
            // works before the terms are accepted: the UI needs it to show the terms dialog
            let Some((me, terms_ok)) = c.member_access(&a.workspace_id).await? else { return q(Value::Null) };
            let perms = c.perms(&me).await?;
            let roles: Vec<(String, String)> = sqlx::query_as(
                "SELECT r.id, r.name FROM member_roles mr JOIN custom_roles r ON r.id = mr.role_id WHERE mr.member_id = $1 ORDER BY r.name",
            ).bind(&me.id).fetch_all(c.db).await?;
            let mut v = serde_json::to_value(me.fresh())?;
            v["permissions"] = json!(perms.names());
            v["customRoles"] = json!(roles.into_iter().map(|(id, n)| json!({ "id": id, "name": n })).collect::<Vec<_>>());
            v["termsPending"] = json!(!terms_ok);
            q(v)
        }
        "members.setStatus" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String, emoji: String, text: String, expires_at: Option<i64> }
            let a: A = args(a)?;
            let me = c.require_member(&a.workspace_id).await?;
            let (emoji, text) = (a.emoji.trim(), a.text.trim());
            if emoji.chars().count() > 16 || text.chars().count() > 100 {
                return Err(bad("Status can be at most 100 characters"));
            }
            sqlx::query("UPDATE members SET status_emoji = $2, status_text = $3, status_expires_at = $4 WHERE id = $1")
                .bind(&me.id).bind(emoji).bind(text).bind(a.expires_at)
                .execute(c.db).await?;
            person_changed(c.db, &me.id, &a.workspace_id, &["statusEmoji", "statusText", "statusExpiresAt"], &[]).await
        }
        "members.setAway" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String, away: bool }
            let a: A = args(a)?;
            let me = c.require_member(&a.workspace_id).await?;
            sqlx::query("UPDATE members SET away = $2 WHERE id = $1").bind(&me.id).bind(a.away).execute(c.db).await?;
            crate::realtime::presence_changed(c.st, &me.user_id);
            person_changed(c.db, &me.id, &a.workspace_id, &["away"], &[]).await
        }
        // ---- Slack "Pause notifications" (do not disturb)
        "dnd.get" => {
            // { memberId: until } for everyone in the workspace who has paused notifications
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String }
            let a: A = args(a)?;
            let Some(_) = c.member_of(&a.workspace_id).await? else { return q(json!({})) };
            let rows: Vec<(String, i64)> = sqlx::query_as(
                "SELECT m.id, d.until FROM dnd d JOIN members m ON m.user_id = d.user_id WHERE m.workspace_id = $1 AND d.until > $2",
            )
            .bind(&a.workspace_id).bind(now_ms()).fetch_all(c.db).await?;
            let mut out: HashMap<String, i64> = rows.into_iter().collect();
            // daily schedules that cover right now count as paused until they end
            let sched: Vec<(String, i32, i32, i32)> = sqlx::query_as(
                "SELECT m.id, s.start_min, s.end_min, s.tz_offset FROM dnd_schedule s JOIN members m ON m.user_id = s.user_id WHERE m.workspace_id = $1",
            ).bind(&a.workspace_id).fetch_all(c.db).await?;
            let now = now_ms();
            for (mid, st, en, tz) in sched {
                if let Some(until) = dnd_window_until(st, en, tz, now) {
                    let e = out.entry(mid).or_insert(until);
                    *e = (*e).max(until);
                }
            }
            q(out)
        }
        // the browser reports its IANA time zone on load (Slack: "Local time" on profiles)
        "users.setTimezone" => {
            #[derive(Deserialize)]
            struct A { timezone: String }
            let a: A = args(a)?;
            let uid = c.user()?;
            let tz = a.timezone.trim();
            if tz.is_empty() || tz.len() > 64 || !tz.chars().all(|ch| ch.is_ascii_alphanumeric() || "/_+-".contains(ch)) {
                return Err(bad("Invalid time zone"));
            }
            sqlx::query("UPDATE users SET timezone = $2 WHERE id = $1 AND timezone IS DISTINCT FROM $2")
                .bind(uid).bind(tz).execute(c.db).await?;
            q(true)
        }
        "dnd.getSchedule" => {
            let uid = c.user()?;
            let row: Option<(i32, i32)> = sqlx::query_as("SELECT start_min, end_min FROM dnd_schedule WHERE user_id = $1")
                .bind(uid).fetch_optional(c.db).await?;
            q(row.map(|(s, e)| json!({ "startMin": s, "endMin": e })))
        }
        "dnd.setSchedule" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String, start_min: Option<i32>, end_min: Option<i32>, tz_offset: i32 }
            let a: A = args(a)?;
            let me = c.require_member(&a.workspace_id).await?;
            match (a.start_min, a.end_min) {
                (Some(st), Some(en)) => {
                    if !(0..1440).contains(&st) || !(0..1440).contains(&en) || st == en || a.tz_offset.abs() > 14 * 60 {
                        return Err(bad("Pick a start and end time"));
                    }
                    sqlx::query(
                        "INSERT INTO dnd_schedule (user_id, start_min, end_min, tz_offset) VALUES ($1,$2,$3,$4)
                         ON CONFLICT (user_id) DO UPDATE SET start_min = EXCLUDED.start_min, end_min = EXCLUDED.end_min, tz_offset = EXCLUDED.tz_offset",
                    ).bind(&me.user_id).bind(st).bind(en).bind(a.tz_offset).execute(c.db).await?;
                }
                _ => {
                    sqlx::query("DELETE FROM dnd_schedule WHERE user_id = $1").bind(&me.user_id).execute(c.db).await?;
                }
            }
            for_workspace(&me.id, &a.workspace_id, &["dnd.get", "dnd.getSchedule"])
        }
        "dnd.set" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String, until: Option<i64> }
            let a: A = args(a)?;
            let me = c.require_member(&a.workspace_id).await?;
            match a.until {
                Some(t) if t > now_ms() => {
                    if t > now_ms() + 7 * 24 * 3600 * 1000 {
                        return Err(bad("Pause notifications for at most a week"));
                    }
                    sqlx::query("INSERT INTO dnd (user_id, until) VALUES ($1,$2) ON CONFLICT (user_id) DO UPDATE SET until = EXCLUDED.until")
                        .bind(&me.user_id).bind(t).execute(c.db).await?;
                }
                _ => {
                    sqlx::query("DELETE FROM dnd WHERE user_id = $1").bind(&me.user_id).execute(c.db).await?;
                }
            }
            for_workspace(&me.id, &a.workspace_id, &["dnd.get"])
        }
        "members.updateProfile" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String, name: Option<String>, title: Option<String>, image: Option<String> }
            let a: A = args(a)?;
            let me = c.require_member(&a.workspace_id).await?;
            // profile photo: a storage id of an image *I* uploaded, or "" to remove it
            if let Some(img) = &a.image {
                let url = if img.is_empty() {
                    None
                } else {
                    let ok: Option<String> = sqlx::query_scalar(
                        "SELECT id FROM files WHERE id = $1 AND user_id = $2 AND content_type LIKE 'image/%'",
                    )
                    .bind(img).bind(&me.user_id).fetch_optional(c.db).await?;
                    if ok.is_none() {
                        return Err(bad("Profile photo must be an image you uploaded"));
                    }
                    Some(format!("/api/files/{img}"))
                };
                sqlx::query("UPDATE users SET image = $2 WHERE id = $1").bind(&me.user_id).bind(url).execute(c.db).await?;
            }
            if let Some(n) = &a.name {
                let n = n.trim();
                if n.is_empty() || n.chars().count() > 80 {
                    return Err(bad("Full name must be 1-80 characters"));
                }
                sqlx::query("UPDATE users SET name = $2 WHERE id = $1").bind(&me.user_id).bind(n).execute(c.db).await?;
            }
            if let Some(t) = &a.title {
                let t = t.trim();
                if t.chars().count() > 80 {
                    return Err(bad("Title can be at most 80 characters"));
                }
                sqlx::query("UPDATE members SET title = $2 WHERE id = $1").bind(&me.id).bind(t).execute(c.db).await?;
            }
            // name and photo show everywhere, in every workspace this person is in
            let others: Vec<(String, String)> = sqlx::query_as("SELECT id, workspace_id FROM members WHERE user_id = $1 AND id <> $2")
                .bind(&me.user_id).bind(&me.id).fetch_all(c.db).await?;
            for (id, ws) in others {
                if let Some(change) = person_changed(c.db, &id, &ws, &["title"], &["name", "image"]).await?.scoped {
                    c.st.hub.publish_change(c.db, &change).await;
                }
            }
            person_changed(c.db, &me.id, &a.workspace_id, &["title"], &["name", "image"]).await
        }
        "members.get" | "members.getById" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: Option<String>, id: Option<String> }
            let a: A = args(a)?;
            let ws = match (&a.workspace_id, &a.id) {
                (Some(ws), _) => ws.clone(),
                (None, Some(id)) => {
                    let w: Option<String> = sqlx::query_scalar("SELECT workspace_id FROM members WHERE id = $1")
                        .bind(id).fetch_optional(c.db).await?;
                    match w { Some(w) => w, None => return q(Value::Null) }
                }
                _ => return Err(bad("workspaceId or id required")),
            };
            let Some(viewer) = c.member_of(&ws).await? else {
                return q(if name == "members.get" { json!([]) } else { Value::Null });
            };
            let mut ms: Vec<MemberRow> = match &a.id {
                Some(id) if name == "members.getById" => {
                    sqlx::query_as("SELECT * FROM members WHERE id = $1").bind(id).fetch_all(c.db).await?
                }
                _ => sqlx::query_as("SELECT * FROM members WHERE workspace_id = $1 ORDER BY created_at, id")
                    .bind(&ws).fetch_all(c.db).await?,
            };
            if viewer.role == "guest" {
                let shared: Vec<String> = sqlx::query_scalar(
                    "SELECT DISTINCT b.member_id FROM channel_members a JOIN channel_members b ON b.channel_id = a.channel_id
                      WHERE a.member_id = $1
                     UNION SELECT member_one_id FROM conversations WHERE member_two_id = $1
                     UNION SELECT member_two_id FROM conversations WHERE member_one_id = $1",
                )
                .bind(&viewer.id)
                .fetch_all(c.db)
                .await?;
                ms.retain(|x| x.id == viewer.id || shared.contains(&x.id));
            }
            let uids: Vec<String> = ms.iter().map(|x| x.user_id.clone()).collect();
            let us: Vec<UserRow> = sqlx::query_as(&format!("SELECT {USER_COLS} FROM users WHERE id = ANY($1)"))
                .bind(&uids).fetch_all(c.db).await?;
            let us: HashMap<String, UserRow> = us.into_iter().map(|u| (u.id.clone(), u)).collect();
            let out: Vec<Value> = ms
                .into_iter()
                .filter_map(|mm| {
                    let u = us.get(&mm.user_id)?.clone();
                    let mut v = serde_json::to_value(mm.fresh()).ok()?;
                    v["user"] = serde_json::to_value(u).ok()?;
                    Some(v)
                })
                .collect();
            if name == "members.getById" {
                q(out.into_iter().next())
            } else {
                q(out)
            }
        }
        // ---- two-factor authentication (account menu › Two-factor authentication)
        "mfa.status" => {
            let uid = c.user()?;
            let (on, left): (bool, i32) = sqlx::query_as(
                "SELECT totp_secret IS NOT NULL, cardinality(mfa_recovery) FROM users WHERE id = $1",
            )
            .bind(uid)
            .fetch_one(c.db)
            .await?;
            let required: Vec<String> = sqlx::query_scalar(
                "SELECT w.id FROM workspaces w JOIN members m ON m.workspace_id = w.id WHERE m.user_id = $1 AND w.require_mfa",
            )
            .bind(uid)
            .fetch_all(c.db)
            .await?;
            q(json!({ "enabled": on, "recoveryLeft": left, "requiredBy": required }))
        }
        "mfa.setup" => {
            let uid = c.user()?;
            let secret = crate::mfa::new_secret();
            let email: String = sqlx::query_scalar("UPDATE users SET totp_pending = $2 WHERE id = $1 RETURNING email")
                .bind(uid)
                .bind(&secret)
                .fetch_one(c.db)
                .await?;
            let uri = crate::mfa::otpauth_uri(&secret, &email, MFA_ISSUER);
            q(json!({ "secret": secret, "uri": uri, "qr": crate::mfa::qr_svg(&uri) }))
        }
        "mfa.enable" => {
            #[derive(Deserialize)]
            struct A { code: String }
            let a: A = args(a)?;
            let uid = c.user()?;
            let pending: Option<String> = sqlx::query_scalar("SELECT totp_pending FROM users WHERE id = $1")
                .bind(uid)
                .fetch_one(c.db)
                .await?;
            let Some(pending) = pending else { return Err(bad("Start the setup again")) };
            let Some(step) = crate::mfa::verify(&pending, &a.code, now_ms()) else {
                return Err(bad(WRONG_CODE));
            };
            let codes = crate::mfa::recovery_codes();
            let hashed: Vec<String> = codes.iter().map(|c| crate::mfa::hash_recovery(c)).collect();
            sqlx::query(
                "UPDATE users SET totp_secret = totp_pending, totp_pending = NULL, totp_last_step = $2,
                        mfa_recovery = $3, mfa_failures = 0, mfa_locked_until = NULL WHERE id = $1",
            )
            .bind(uid)
            .bind(step)
            .bind(&hashed)
            .execute(c.db)
            .await?;
            audit(c.db, Some(uid), "auth.mfa_enabled", json!({})).await;
            Ok(Out { scoped: None, notify: None, value: json!({ "recoveryCodes": codes }), ws: Some(String::new()), extra: vec![uid.to_string()] })
        }
        "mfa.disable" | "mfa.recoveryCodes" => {
            #[derive(Deserialize)]
            struct A { code: String }
            let a: A = args(a)?;
            let uid = c.user()?;
            match crate::auth::check_code(c.db, uid, &a.code).await? {
                crate::auth::CodeCheck::Totp | crate::auth::CodeCheck::Recovery => {}
                crate::auth::CodeCheck::Locked => return Err(bad("Too many attempts. Try again in 15 minutes.")),
                crate::auth::CodeCheck::Wrong => return Err(bad(WRONG_CODE)),
            }
            let value = if name == "mfa.disable" {
                let required: Option<String> = sqlx::query_scalar(
                    "SELECT w.name FROM workspaces w JOIN members m ON m.workspace_id = w.id WHERE m.user_id = $1 AND w.require_mfa LIMIT 1",
                )
                .bind(uid)
                .fetch_optional(c.db)
                .await?;
                if let Some(w) = required {
                    return Err(bad(&format!("{w} requires two-factor authentication, so it can't be turned off")));
                }
                sqlx::query(
                    "UPDATE users SET totp_secret = NULL, totp_pending = NULL, totp_last_step = NULL, mfa_recovery = '{}' WHERE id = $1",
                )
                .bind(uid)
                .execute(c.db)
                .await?;
                audit(c.db, Some(uid), "auth.mfa_disabled", json!({})).await;
                json!(true)
            } else {
                let codes = crate::mfa::recovery_codes();
                let hashed: Vec<String> = codes.iter().map(|c| crate::mfa::hash_recovery(c)).collect();
                sqlx::query("UPDATE users SET mfa_recovery = $2 WHERE id = $1").bind(uid).bind(&hashed).execute(c.db).await?;
                audit(c.db, Some(uid), "auth.mfa_recovery_regenerated", json!({})).await;
                json!({ "recoveryCodes": codes })
            };
            Ok(Out { scoped: None, notify: None, value, ws: Some(String::new()), extra: vec![uid.to_string()] })
        }
        // queue every message of the workspace for OpenSearch (no-op without it)
        "admin.searchReindex" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String }
            let a: A = args(a)?;
            c.require(&a.workspace_id, Perm::ManageWorkspace).await?;
            if !crate::search::enabled() {
                return Err(bad("Search runs on Postgres; OpenSearch is not configured"));
            }
            let n = crate::search::enqueue_all(c.db, Some(&a.workspace_id)).await?;
            m(json!({ "queued": n }), &a.workspace_id)
        }
        "admin.security" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String }
            let a: A = args(a)?;
            c.require(&a.workspace_id, Perm::ManageSecurity).await?;
            let require: bool = sqlx::query_scalar("SELECT require_mfa FROM workspaces WHERE id = $1")
                .bind(&a.workspace_id)
                .fetch_one(c.db)
                .await?;
            let without: Vec<(String, String)> = sqlx::query_as(
                "SELECT u.name, u.email FROM members m JOIN users u ON u.id = m.user_id
                  WHERE m.workspace_id = $1 AND u.totp_secret IS NULL AND NOT ($2 AND u.oidc_sub IS NOT NULL) ORDER BY u.name",
            )
            .bind(&a.workspace_id)
            .bind(crate::oidc::idp_mfa_counts(c.st))
            .fetch_all(c.db)
            .await?;
            let without: Vec<Value> = without.into_iter().map(|(n, e)| json!({ "name": n, "email": e })).collect();
            q(json!({ "requireMfa": require, "withoutMfa": without }))
        }
        "admin.setRequireMfa" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String, on: bool }
            let a: A = args(a)?;
            let me = c.require(&a.workspace_id, Perm::ManageSecurity).await?;
            if a.on {
                let mine: bool = sqlx::query_scalar("SELECT totp_secret IS NOT NULL FROM users WHERE id = $1")
                    .bind(&me.user_id)
                    .fetch_one(c.db)
                    .await?;
                if !mine {
                    return Err(bad("Turn on two-factor authentication for your own account first"));
                }
            }
            sqlx::query("UPDATE workspaces SET require_mfa = $2 WHERE id = $1").bind(&a.workspace_id).bind(a.on).execute(c.db).await?;
            m(a.on, &a.workspace_id)
        }

        // ---- admin: sessions (length, IP allowlist, sign someone out)
        "admin.sessionPolicy" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String }
            let a: A = args(a)?;
            c.require(&a.workspace_id, Perm::ManageSecurity).await?;
            let (hours, list): (Option<i32>, Vec<String>) = sqlx::query_as(
                "SELECT session_hours, ARRAY(SELECT x::text FROM unnest(ip_allowlist) x) FROM workspaces WHERE id = $1",
            ).bind(&a.workspace_id).fetch_one(c.db).await?;
            q(json!({ "sessionHours": hours, "ipAllowlist": list, "yourIp": c.ip }))
        }
        "admin.setSessionPolicy" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String, session_hours: Option<i32>, ip_allowlist: Vec<String> }
            let a: A = args(a)?;
            c.require(&a.workspace_id, Perm::ManageSecurity).await?;
            if a.session_hours.is_some_and(|h| !(1..=720).contains(&h)) {
                return Err(bad("Session length must be between 1 and 720 hours"));
            }
            let list: Vec<String> = a.ip_allowlist.iter().map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).collect();
            if list.len() > 100 {
                return Err(bad("Up to 100 address ranges"));
            }
            for x in &list {
                let ok: Option<bool> = sqlx::query_scalar("SELECT $1::cidr IS NOT NULL").bind(x).fetch_one(c.db).await.ok();
                if ok != Some(true) {
                    return Err(bad(&format!("\"{x}\" isn't an IP address or range (like 10.0.0.0/8)")));
                }
            }
            // don't let an admin lock themselves out
            if !list.is_empty() {
                let inside: bool = match &c.ip {
                    Some(ip) => sqlx::query_scalar("SELECT $1::inet <<= ANY($2::cidr[])").bind(ip).bind(&list).fetch_one(c.db).await?,
                    None => false,
                };
                if !inside {
                    return Err(bad(&format!("Your own address ({}) isn't in the list", c.ip.as_deref().unwrap_or("unknown"))));
                }
            }
            sqlx::query("UPDATE workspaces SET session_hours = $2, ip_allowlist = $3::cidr[] WHERE id = $1")
                .bind(&a.workspace_id).bind(a.session_hours).bind(&list).execute(c.db).await?;
            c.st.hub.sessions_changed(c.db).await;
            m(true, &a.workspace_id)
        }
        // someone forgot their password: a temporary one, shown to the admin once
        "admin.resetPassword" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String, member_id: String }
            let a: A = args(a)?;
            let me = c.require_admin(&a.workspace_id).await?;
            let target: Option<(String, String)> = sqlx::query_as(
                "SELECT u.id, u.password_hash FROM members m JOIN users u ON u.id = m.user_id WHERE m.id = $1 AND m.workspace_id = $2",
            )
            .bind(&a.member_id).bind(&a.workspace_id).fetch_optional(c.db).await?;
            let Some((target, hash)) = target else { return Err(ApiError::NotFound("Member not found".into())) };
            if target == me.user_id {
                return Err(bad("You can't reset your own password here"));
            }
            if hash.starts_with('!') || crate::auth::sso_only(c.st) {
                return Err(bad("This account signs in with single sign-on. Reset the password there."));
            }
            // an account is the same in every workspace: an admin of one must
            // not get into the others with it
            let elsewhere: bool = sqlx::query_scalar(
                "SELECT EXISTS (SELECT 1 FROM members t WHERE t.user_id = $1 AND NOT EXISTS (
                   SELECT 1 FROM members x WHERE x.workspace_id = t.workspace_id AND x.user_id = $2 AND x.role = 'admin'))",
            )
            .bind(&target).bind(&me.user_id).fetch_one(c.db).await?;
            if elsewhere {
                return Err(ApiError::Forbidden("This person is also in a workspace you don't administer, so you can't reset their password".into()));
            }
            let password = crate::auth::set_temp_password(c.st, &target).await?;
            // for the audit log; nobody has anything to refetch
            let nothing = Change { ws: a.workspace_id.clone(), ..Default::default() };
            scoped(json!({ "password": password }), &a.workspace_id, Some(nothing))
        }
        "admin.signOutMember" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String, member_id: String }
            let a: A = args(a)?;
            let me = c.require(&a.workspace_id, Perm::ManageSecurity).await?;
            let target: Option<String> = sqlx::query_scalar("SELECT user_id FROM members WHERE id = $1 AND workspace_id = $2")
                .bind(&a.member_id).bind(&a.workspace_id).fetch_optional(c.db).await?;
            let Some(target) = target else { return Err(ApiError::NotFound("Member not found".into())) };
            if target == me.user_id {
                return Err(bad("Use \"Sign out of all other sessions\" for your own account"));
            }
            sqlx::query("UPDATE users SET sessions_valid_after = $2 WHERE id = $1").bind(&target).bind(now_ms() / 1000 + 1).execute(c.db).await?;
            c.st.hub.sessions_changed(c.db).await;
            Ok(Out { scoped: None, notify: None, value: json!(true), ws: Some(a.workspace_id.clone()), extra: vec![target] })
        }

        // ---- admin: data retention + legal holds
        "admin.retention" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String }
            let a: A = args(a)?;
            c.require_any(&a.workspace_id, &[Perm::ManageRetention, Perm::ManageLegalHold]).await?;
            let (days, dm_days): (Option<i32>, Option<i32>) =
                sqlx::query_as("SELECT retention_days, dm_retention_days FROM workspaces WHERE id = $1")
                    .bind(&a.workspace_id).fetch_one(c.db).await?;
            let holds: Vec<(String, String, String, String, i64, Option<String>)> = sqlx::query_as(
                "SELECT h.id, h.member_id, u.name, u.email, h.created_at, h.reason
                   FROM legal_holds h JOIN members m ON m.id = h.member_id JOIN users u ON u.id = m.user_id
                  WHERE h.workspace_id = $1 AND h.released_at IS NULL ORDER BY h.created_at DESC",
            ).bind(&a.workspace_id).fetch_all(c.db).await?;
            let holds: Vec<Value> = holds
                .into_iter()
                .map(|(id, mid, n, e, at, r)| json!({ "id": id, "memberId": mid, "name": n, "email": e, "createdAt": at, "reason": r }))
                .collect();
            q(json!({ "retentionDays": days, "dmRetentionDays": dm_days, "holds": holds }))
        }
        "admin.setRetention" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String, retention_days: Option<i32>, dm_retention_days: Option<i32> }
            let a: A = args(a)?;
            c.require(&a.workspace_id, Perm::ManageRetention).await?;
            for d in [a.retention_days, a.dm_retention_days].into_iter().flatten() {
                if !(1..=36500).contains(&d) {
                    return Err(bad("Retention must be between 1 and 36500 days"));
                }
            }
            sqlx::query("UPDATE workspaces SET retention_days = $2, dm_retention_days = $3 WHERE id = $1")
                .bind(&a.workspace_id).bind(a.retention_days).bind(a.dm_retention_days).execute(c.db).await?;
            m(true, &a.workspace_id)
        }
        "admin.holdAdd" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String, member_id: String, reason: String }
            let a: A = args(a)?;
            let me = c.require(&a.workspace_id, Perm::ManageLegalHold).await?;
            let reason = a.reason.trim();
            if reason.is_empty() || reason.len() > 500 {
                return Err(bad("Give a reason (up to 500 characters)"));
            }
            let ok: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM members WHERE id = $1 AND workspace_id = $2)")
                .bind(&a.member_id).bind(&a.workspace_id).fetch_one(c.db).await?;
            if !ok {
                return Err(ApiError::NotFound("Member not found".into()));
            }
            if on_hold(c.db, &a.member_id).await? {
                return Err(bad("Already on legal hold"));
            }
            let id = new_id();
            sqlx::query("INSERT INTO legal_holds (id, workspace_id, member_id, reason, created_by, created_at) VALUES ($1,$2,$3,$4,$5,$6)")
                .bind(&id).bind(&a.workspace_id).bind(&a.member_id).bind(reason).bind(&me.id).bind(now_ms())
                .execute(c.db).await?;
            m(&id, &a.workspace_id)
        }
        "admin.holdRelease" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String, id: String }
            let a: A = args(a)?;
            let me = c.require(&a.workspace_id, Perm::ManageLegalHold).await?;
            sqlx::query("UPDATE legal_holds SET released_at = $3, released_by = $4 WHERE id = $1 AND workspace_id = $2 AND released_at IS NULL")
                .bind(&a.id).bind(&a.workspace_id).bind(now_ms()).bind(&me.id).execute(c.db).await?;
            m(&a.id, &a.workspace_id)
        }
        "admin.applyRetention" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String }
            let a: A = args(a)?;
            c.require(&a.workspace_id, Perm::ManageRetention).await?;
            let n = apply_retention(c.db, &a.workspace_id).await?;
            m(json!({ "deleted": n }), &a.workspace_id)
        }

        // ---- admin: audit log (Slack Enterprise "Audit logs")
        "admin.auditLog" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String, q: Option<String>, before: Option<i64>, limit: Option<i64> }
            let a: A = args(a)?;
            c.require(&a.workspace_id, Perm::ViewAuditLog).await?;
            let limit = a.limit.unwrap_or(100).clamp(1, 500);
            let search = a.q.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
            type Row = (i64, i64, Option<String>, String, Value, Option<String>, Option<String>, Option<String>);
            let rows: Vec<Row> = sqlx::query_as(
                "SELECT a.id, a.at, a.user_id, a.action, a.details, a.ip, u.name, u.email
                   FROM audit_log a LEFT JOIN users u ON u.id = a.user_id
                  WHERE (a.workspace_id = $1
                         OR (a.workspace_id IS NULL AND a.user_id IN (SELECT user_id FROM members WHERE workspace_id = $1)))
                    AND ($2::text IS NULL OR a.action ILIKE '%' || $2 || '%' OR u.name ILIKE '%' || $2 || '%'
                         OR u.email ILIKE '%' || $2 || '%' OR a.ip = $2)
                    AND ($3::bigint IS NULL OR a.id < $3)
                  ORDER BY a.id DESC LIMIT $4",
            )
            .bind(&a.workspace_id)
            .bind(&search)
            .bind(a.before)
            .bind(limit + 1)
            .fetch_all(c.db)
            .await?;
            let more = rows.len() as i64 > limit;
            let items: Vec<Value> = rows
                .into_iter()
                .take(limit as usize)
                .map(|(id, at, uid, action, details, ip, name, email)| {
                    json!({ "id": id, "at": at, "userId": uid, "action": action, "details": details, "ip": ip, "name": name, "email": email })
                })
                .collect();
            let next = if more { items.last().and_then(|v| v["id"].as_i64()) } else { None };
            q(json!({ "items": items, "next": next }))
        }
        "members.update" => {
            #[derive(Deserialize)]
            struct A { id: String, role: String }
            let a: A = args(a)?;
            if !matches!(a.role.as_str(), "admin" | "member" | "guest") {
                return Err(bad("Invalid role"));
            }
            let target: Option<MemberRow> = sqlx::query_as("SELECT * FROM members WHERE id = $1").bind(&a.id).fetch_optional(c.db).await?;
            let Some(target) = target else { return Err(ApiError::NotFound("Member not found".into())) };
            let me = c.require(&target.workspace_id, Perm::ManageMembers).await?;
            // no escalation: the new account type's permissions and everything the
            // person holds today must be within the caller's own permissions
            let over: Option<Vec<String>> = sqlx::query_scalar("SELECT member_permissions FROM workspaces WHERE id = $1")
                .bind(&target.workspace_id).fetch_one(c.db).await?;
            let wanted = crate::perms::base(&a.role, over.as_deref()).union(c.perms(&target).await?);
            c.require_superset(&me, wanted).await?;
            let mut tx = c.db.begin().await?;
            sqlx::query("UPDATE members SET role = $2 WHERE id = $1").bind(&a.id).bind(&a.role).execute(&mut *tx).await?;
            if a.role == "guest" {
                // guests never hold extra roles
                sqlx::query("DELETE FROM member_roles WHERE member_id = $1").bind(&a.id).execute(&mut *tx).await?;
            }
            governance::keep_role_manager(&mut tx, &target.workspace_id).await?;
            tx.commit().await?;
            m(&a.id, &target.workspace_id)
        }
        "members.remove" => {
            #[derive(Deserialize)]
            struct A { id: String }
            let a: A = args(a)?;
            let target: Option<MemberRow> = sqlx::query_as("SELECT * FROM members WHERE id = $1").bind(&a.id).fetch_optional(c.db).await?;
            let Some(target) = target else { return Err(ApiError::NotFound("Member not found".into())) };
            let me = c.require_member(&target.workspace_id).await?;
            if on_hold(c.db, &target.id).await? {
                return Err(bad("This person is on legal hold, so they can't be removed"));
            }
            if target.role == "admin" {
                return Err(bad("Admin cannot be removed"));
            }
            // members may leave; removing someone else needs manage_members and
            // every permission they hold (a helpdesk can't remove its superiors)
            if me.id != target.id {
                if !c.can(&me, Perm::ManageMembers).await? {
                    return Err(forbidden());
                }
                c.require_superset(&me, c.perms(&target).await?).await?;
            }
            let mut tx = c.db.begin().await?;
            sqlx::query("DELETE FROM members WHERE id = $1").bind(&a.id).execute(&mut *tx).await?;
            governance::keep_role_manager(&mut tx, &target.workspace_id).await?;
            tx.commit().await?;
            Ok(Out { scoped: None, notify: None, value: json!(a.id), ws: Some(target.workspace_id), extra: vec![target.user_id] })
        }

        // ---- conversations
        "conversations.createOrGet" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String, member_id: String }
            let a: A = args(a)?;
            let me = c.require_member(&a.workspace_id).await?;
            let other: Option<String> = sqlx::query_scalar("SELECT id FROM members WHERE id = $1 AND workspace_id = $2")
                .bind(&a.member_id).bind(&a.workspace_id).fetch_optional(c.db).await?;
            if other.is_none() {
                return Err(ApiError::NotFound("Member not found".into()));
            }
            // people from connected organizations are only reachable in shared channels
            if crate::federation::is_remote_member(c.db, &a.member_id).await? {
                return Err(bad("People from connected organizations can only be reached in shared channels"));
            }
            if me.role == "guest" && me.id != a.member_id {
                let shares: bool = sqlx::query_scalar(
                    "SELECT EXISTS (SELECT 1 FROM channel_members a JOIN channel_members b ON b.channel_id = a.channel_id
                                     WHERE a.member_id = $1 AND b.member_id = $2)",
                )
                .bind(&me.id).bind(&a.member_id).fetch_one(c.db).await?;
                if !shares {
                    return Err(ApiError::Forbidden("Guests can only message people in their channels".into()));
                }
            }
            let existing: Option<String> = sqlx::query_scalar(
                r#"SELECT id FROM conversations WHERE workspace_id = $1 AND
                   ((member_one_id = $2 AND member_two_id = $3) OR (member_one_id = $3 AND member_two_id = $2))"#,
            )
            .bind(&a.workspace_id).bind(&me.id).bind(&a.member_id)
            .fetch_optional(c.db).await?;
            if let Some(id) = existing {
                return q(id);
            }
            // two "open DM" requests can race: the unique pair index makes one win
            let id = new_id();
            let created = sqlx::query(
                r#"INSERT INTO conversations (id, created_at, workspace_id, member_one_id, member_two_id) VALUES ($1,$2,$3,$4,$5)
                   ON CONFLICT DO NOTHING"#,
            )
            .bind(&id).bind(now_ms()).bind(&a.workspace_id).bind(&me.id).bind(&a.member_id)
            .execute(c.db).await?
            .rows_affected();
            if created == 0 {
                let id: String = sqlx::query_scalar(
                    r#"SELECT id FROM conversations WHERE workspace_id = $1 AND
                       ((member_one_id = $2 AND member_two_id = $3) OR (member_one_id = $3 AND member_two_id = $2))"#,
                )
                .bind(&a.workspace_id).bind(&me.id).bind(&a.member_id)
                .fetch_one(c.db).await?;
                return q(id);
            }
            let users: Vec<String> = sqlx::query_scalar("SELECT user_id FROM members WHERE id IN ($1, $2)")
                .bind(&me.id).bind(&a.member_id).fetch_all(c.db).await?;
            // (a guest sees the people they have a DM with)
            for_users(&id, &a.workspace_id, users, &["dms.list", "unread.get", "members.get", "members.getById"])
        }

        // ---- messages
        "messages.get" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A {
                channel_id: Option<String>,
                conversation_id: Option<String>,
                parent_message_id: Option<String>,
                pagination_opts: PageOpts,
            }
            let a: A = args(a)?;
            c.user()?;
            let empty = || q(json!({ "page": [], "isDone": true, "continueCursor": "" }));
            // authorize via the container being read
            let ws = if let Some(p) = &a.parent_message_id {
                let Some(root) = c.message(p).await? else { return empty() };
                let Some(me) = c.member_of(&root.workspace_id).await? else { return empty() };
                if !c.can_read(&root, &me).await? { return empty() }
                root.workspace_id
            } else if let Some(ch) = &a.channel_id {
                let Some(ch) = c.channel(ch).await? else { return empty() };
                let Some(me) = c.member_of(&ch.workspace_id).await? else { return empty() };
                if !c.can_see_channel(&ch, &me).await? { return empty() }
                ch.workspace_id
            } else if let Some(cv) = &a.conversation_id {
                let row: Option<(String, String, String)> = sqlx::query_as(
                    "SELECT workspace_id, member_one_id, member_two_id FROM conversations WHERE id = $1",
                ).bind(cv).fetch_optional(c.db).await?;
                let Some((ws, m1, m2)) = row else { return empty() };
                let Some(me) = c.member_of(&ws).await? else { return empty() };
                if me.id != m1 && me.id != m2 { return empty() }
                ws
            } else {
                return empty();
            };
            let _ = ws;
            let opts = &a.pagination_opts;
            let limit = opts.num_items.clamp(1, PAGE_MAX);
            // clients from before keyset cursors send a plain row offset
            let offset: Option<i64> = opts.cursor.as_deref().and_then(|s| s.parse().ok());
            let before = match opts.cursor.as_deref().filter(|s| offset.is_none() && !s.is_empty()) {
                Some(s) => Some(parse_cursor(s)?),
                None => None,
            };
            let until = opts.end_cursor.as_deref().map(parse_cursor).transpose()?;
            let (place, id) = if let Some(p) = &a.parent_message_id {
                ("parent_message_id = $1", p)
            } else if let Some(ch) = &a.channel_id {
                ("channel_id = $1 AND parent_message_id IS NULL", ch)
            } else if let Some(cv) = &a.conversation_id {
                ("conversation_id = $1 AND parent_message_id IS NULL", cv)
            } else {
                return empty();
            };
            // conditions only when used, so the planner sees a plain index range
            let mut sql = format!("SELECT {MSG_COLS} FROM messages WHERE {place}");
            let mut n = 3;
            for (cond, on) in [("<", before.is_some()), (">=", until.is_some())] {
                if on {
                    n += 2;
                    sql.push_str(&format!(" AND (created_at, id) {cond} (${}, ${})", n - 1, n));
                }
            }
            sql.push_str(" ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3");
            let mut query = sqlx::query_as::<_, MessageRow>(&sql).bind(id).bind(limit + 1).bind(offset.unwrap_or(0).max(0));
            for (at, id) in [&before, &until].into_iter().flatten() {
                query = query.bind(at).bind(id);
            }
            let mut rows = query.fetch_all(c.db).await?;
            let is_done = rows.len() as i64 <= limit;
            rows.truncate(limit as usize);
            let next = rows.last().map(|r| format!("{}_{}", r.created_at, r.id)).unwrap_or_default();
            q(json!({ "page": c.populate(rows).await?, "isDone": is_done, "continueCursor": next }))
        }
        "messages.getById" => {
            #[derive(Deserialize)]
            struct A { id: String }
            let a: A = args(a)?;
            let Some(msg) = c.message(&a.id).await? else { return q(Value::Null) };
            let Some(me) = c.member_of(&msg.workspace_id).await? else { return q(Value::Null) };
            if !c.can_read(&msg, &me).await? {
                return q(Value::Null);
            }
            q(c.populate(vec![msg]).await?.into_iter().next())
        }
        "messages.create" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A {
                body: String,
                image: Option<String>,
                workspace_id: String,
                channel_id: Option<String>,
                parent_message_id: Option<String>,
                conversation_id: Option<String>,
                /// thread reply: also post it to the channel / DM (Slack checkbox)
                also_send_to_channel: Option<bool>,
            }
            let a: A = args(a)?;
            let me = c.require_member(&a.workspace_id).await?;
            valid_body(&a.body)?;
            let conversation_id = c
                .check_post_target(&me, &a.channel_id, &a.conversation_id, &a.parent_message_id, &a.image)
                .await?;
            if crate::perms::mentions_everyone(&delta_text(&a.body))
                && c.channel_denies(&me, a.channel_id.as_deref(), a.parent_message_id.as_deref(), "mention_channel").await?
            {
                return Err(bad("@channel and @here are turned off in this channel"));
            }
            let id = new_id();
            let text = delta_text(&a.body);
            let created = now_ms();
            sqlx::query(
                "INSERT INTO messages (id, created_at, body, image, member_id, workspace_id, channel_id, parent_message_id, conversation_id, text) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
            )
            .bind(&id).bind(created).bind(&a.body).bind(&a.image).bind(&me.id).bind(&a.workspace_id)
            .bind(&a.channel_id).bind(&a.parent_message_id).bind(&conversation_id).bind(&text)
            .execute(c.db).await?;
            // the top-level message unread.get counts: this one, or the
            // channel / DM copy of a thread reply (id, time, where)
            let mut counted: Option<(String, i64, Option<String>, Option<String>)> = None;
            if a.parent_message_id.is_none() {
                counted = Some((id.clone(), created, a.channel_id.clone(), conversation_id.clone()));
            }
            if let (Some(parent), Some(true)) = (&a.parent_message_id, a.also_send_to_channel) {
                if let Some(root) = c.message(parent).await? {
                    let (copy, at) = (new_id(), now_ms() + 1);
                    sqlx::query(
                        "INSERT INTO messages (id, created_at, body, image, member_id, workspace_id, channel_id, conversation_id, text, broadcast_of) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
                    )
                    .bind(&copy).bind(at).bind(&a.body).bind(&a.image).bind(&me.id).bind(&a.workspace_id)
                    .bind(&root.channel_id).bind(&root.conversation_id).bind(&text).bind(parent)
                    .execute(c.db).await?;
                    counted = Some((copy, at, root.channel_id.clone(), root.conversation_id.clone()));
                }
            }
            // sending a message means you've read the conversation
            let mut read_at = None;
            if a.parent_message_id.is_none() {
                if let Some(target) = a.channel_id.as_ref().or(conversation_id.as_ref()) {
                    read_at = mark_read(c.db, &me.id, target).await?.map(|at| (target.clone(), at));
                }
            }
            let notify = c
                .notification(&me, &a.body, &a.channel_id, &conversation_id, &a.parent_message_id)
                .await?;
            // realtime: the channel's members / the DM's two people, and
            // anyone else reading a public channel (just its messages)
            let root = match &a.parent_message_id {
                Some(p) => c.message(p).await?,
                None => None,
            };
            let place = match (&a.channel_id, &conversation_id, &root) {
                (None, None, Some(r)) => (r.channel_id.clone(), r.conversation_id.clone()),
                _ => (a.channel_id.clone(), conversation_id.clone()),
            };
            let top_level = a.parent_message_id.is_none() || a.also_send_to_channel == Some(true);
            let mentions = delta_text(&a.body).contains('@');
            let mut readers = vec!["messages.get", "messages.getById", "search.messages"];
            if a.parent_message_id.is_some() {
                readers.extend(["threads.list", "threads.following"]);
            }
            if a.image.is_some() {
                readers.push("files.get");
            }
            if mentions {
                readers.push("activity.get"); // @name / @channel show in Activity
            }
            let mut members = readers.clone();
            if top_level {
                // unread.get, and channels.get for lastActivity (sidebar "most
                // recent activity"): parts with deltas, added below
                members.push("unread.messages");
            }
            if place.1.is_some() {
                members.push("dms.list");
            }
            let scope = Scope { thread_id: a.parent_message_id.clone(), message_id: Some(id.clone()), ..Default::default() };
            let mut change = c.change_in(&a.workspace_id, place, scope, &members, &readers).await?;
            if let (Some(ch), Some(counted)) = (change.as_mut(), counted) {
                c.unread_parts(ch, &me, &text, counted, read_at).await?;
            }
            if let Some(ch) = change.as_mut() {
                if a.parent_message_id.is_none() {
                    c.posted_part(ch, &id).await?;
                }
                ch.parts.push(Part::new(To::Users(vec![me.user_id.clone()]), &["messages.sent"]));
            }
            // a reply shows in the Activity of whoever started the thread
            if let (Some(ch), Some(r)) = (change.as_mut(), &root) {
                if let Some(author) = c.user_id_of(&r.member_id).await? {
                    ch.parts.push(Part::new(To::Users(vec![author]), &["activity.get", "threads.list"]));
                }
            }
            Ok(Out { notify, ..scoped(&id, &a.workspace_id, change)? })
        }
        "messages.update" | "messages.remove" => {
            #[derive(Deserialize)]
            struct A { id: String, body: Option<String> }
            let a: A = args(a)?;
            let uid = c.user()?.to_string();
            let Some(msg) = c.message(&a.id).await? else { return Err(ApiError::NotFound("Message not found".into())) };
            let me = c.require_member(&msg.workspace_id).await?;
            let moderating = name == "messages.remove" && me.id != msg.member_id && c.can(&me, Perm::DeleteOthersMessages).await?;
            if me.id != msg.member_id && !moderating {
                return Err(forbidden());
            }
            // someone taken out of a private channel can't change what it says
            // (they may still delete their own message)
            if name == "messages.update" && !c.can_read(&msg, &me).await? {
                return Err(forbidden());
            }
            // an edit can't sneak in an @channel where it's turned off
            if let (true, Some(b)) = (name == "messages.update", &a.body) {
                if crate::perms::mentions_everyone(&delta_text(b)) && !crate::perms::mentions_everyone(&delta_text(&msg.body))
                    && c.channel_denies(&me, msg.channel_id.as_deref(), msg.parent_message_id.as_deref(), "mention_channel").await?
                {
                    return Err(bad("@channel and @here are turned off in this channel"));
                }
            }
            // saving without changes is not an edit (no "(edited)" label)
            if name == "messages.update" && a.body.as_deref() == Some(msg.body.as_str()) {
                return q(&a.id);
            }
            let mut tx = c.db.begin().await?;
            // keep the old text for compliance
            sqlx::query("INSERT INTO message_edits (message_id, old_body, edited_at, edited_by, workspace_id) VALUES ($1,$2,$3,$4,$5)")
                .bind(&a.id).bind(&msg.body).bind(now_ms()).bind(&uid).bind(&msg.workspace_id)
                .execute(&mut *tx).await?;
            if name == "messages.remove" {
                // a thread's replies go with its first message: keep their text too
                sqlx::query(
                    "INSERT INTO message_edits (message_id, old_body, edited_at, edited_by, workspace_id)
                     SELECT id, body, $2, $3, workspace_id FROM messages WHERE parent_message_id = $1",
                )
                .bind(&a.id).bind(now_ms()).bind(&uid).execute(&mut *tx).await?;
                sqlx::query("DELETE FROM messages WHERE id = $1").bind(&a.id).execute(&mut *tx).await?;
            } else {
                let body = a.body.ok_or_else(|| bad("body required"))?;
                valid_body(&body)?;
                sqlx::query("UPDATE messages SET body = $2, updated_at = $3, text = $4 WHERE id = $1")
                    .bind(&a.id).bind(&body).bind(now_ms()).bind(delta_text(&body)).execute(&mut *tx).await?;
            }
            tx.commit().await?;
            // an edit / delete can change any list showing the message
            let mut readers = vec![
                "messages.get", "messages.getById", "threads.list", "threads.following", "pins.list", "saved.list",
                "search.messages", "activity.get", "files.get", "messages.sent",
            ];
            if msg.parent_message_id.is_none() {
                readers.push("unread.messages");
            }
            let mut members = readers.clone();
            if msg.parent_message_id.is_none() {
                members.push("unread.get");
                if name == "messages.remove" {
                    members.push("channels.get"); // lastActivity may go back
                }
            }
            let place = c.place_of(&msg).await?;
            if place.1.is_some() {
                members.push("dms.list");
            }
            let thread = msg.parent_message_id.clone().unwrap_or_else(|| msg.id.clone());
            let scope = Scope { thread_id: Some(thread), message_id: Some(msg.id.clone()), ..Default::default() };
            let change = c.change_in(&msg.workspace_id, place, scope, &members, &readers).await?;
            scoped(&a.id, &msg.workspace_id, change)
        }

        // ---- incoming webhooks (admins): Slack "Incoming Webhooks" app
        "webhooks.list" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String }
            let a: A = args(a)?;
            c.require(&a.workspace_id, Perm::ManageIntegrations).await?;
            let rows: Vec<(String, i64, String, String, String, Option<i64>)> = sqlx::query_as(
                "SELECT id, created_at, channel_id, name, created_by, last_used_at FROM webhooks WHERE workspace_id = $1 ORDER BY created_at",
            ).bind(&a.workspace_id).fetch_all(c.db).await?;
            q(rows.into_iter().map(|(id, created, ch, name, by, used)| json!({
                "_id": id, "_creationTime": created, "channelId": ch, "name": name, "createdBy": by, "lastUsedAt": used,
            })).collect::<Vec<_>>())
        }
        "webhooks.create" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String, channel_id: String, name: String }
            let a: A = args(a)?;
            let me = c.require(&a.workspace_id, Perm::ManageIntegrations).await?;
            let name = a.name.trim();
            if name.is_empty() || name.chars().count() > 80 {
                return Err(bad("App name must be 1-80 characters"));
            }
            let Some(ch) = c.channel(&a.channel_id).await? else { return Err(ApiError::NotFound("Channel not found".into())) };
            if ch.workspace_id != a.workspace_id || ch.archived_at.is_some() {
                return Err(bad("Pick an active channel in this workspace"));
            }
            let token = crate::webhooks::new_token();
            let id = new_id();
            sqlx::query("INSERT INTO webhooks (id, created_at, workspace_id, channel_id, name, token_hash, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)")
                .bind(&id).bind(now_ms()).bind(&a.workspace_id).bind(&ch.id).bind(name)
                .bind(crate::webhooks::hash(&token)).bind(&me.id)
                .execute(c.db).await?;
            crate::auth::audit(c.db, c.uid.as_deref(), "webhooks.create", json!({ "webhookId": id, "channelId": ch.id, "name": name })).await;
            // the secret path is returned once; only its hash is kept
            Ok(Out { value: json!({ "id": id, "path": format!("/api/hooks/{token}") }), ..m(&id, &a.workspace_id)? })
        }
        "webhooks.remove" => {
            #[derive(Deserialize)]
            struct A { id: String }
            let a: A = args(a)?;
            let ws: Option<String> = sqlx::query_scalar("SELECT workspace_id FROM webhooks WHERE id = $1").bind(&a.id).fetch_optional(c.db).await?;
            let Some(ws) = ws else { return Err(ApiError::NotFound("Webhook not found".into())) };
            c.require(&ws, Perm::ManageIntegrations).await?;
            sqlx::query("DELETE FROM webhooks WHERE id = $1").bind(&a.id).execute(c.db).await?;
            crate::auth::audit(c.db, c.uid.as_deref(), "webhooks.remove", json!({ "webhookId": a.id })).await;
            m(&a.id, &ws)
        }

        // ---- reactions
        "reactions.toggle" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { message_id: String, value: String }
            let a: A = args(a)?;
            // a native emoji (short), or a custom one written ":name:"
            let custom = a.value.len() <= 42 && a.value.len() > 2 && a.value.starts_with(':') && a.value.ends_with(':')
                && a.value[1..a.value.len() - 1].chars().all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '_' || ch == '-');
            if a.value.is_empty() || (!custom && a.value.chars().count() > 16) {
                return Err(bad("Invalid reaction"));
            }
            let Some(msg) = c.message(&a.message_id).await? else { return Err(ApiError::NotFound("Message not found".into())) };
            let me = c.require_member(&msg.workspace_id).await?;
            if !c.can_read(&msg, &me).await? {
                return Err(forbidden());
            }
            let existing: Option<String> = sqlx::query_scalar(
                "SELECT id FROM reactions WHERE message_id = $1 AND member_id = $2 AND value = $3",
            ).bind(&a.message_id).bind(&me.id).bind(&a.value).fetch_optional(c.db).await?;
            let id = if let Some(id) = existing {
                sqlx::query("DELETE FROM reactions WHERE id = $1").bind(&id).execute(c.db).await?;
                id
            } else {
                if c.channel_denies(&me, msg.channel_id.as_deref(), msg.parent_message_id.as_deref(), "reactions").await? {
                    return Err(bad("Reactions are turned off in this channel"));
                }
                let id = new_id();
                sqlx::query("INSERT INTO reactions (id, created_at, workspace_id, message_id, member_id, value) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING")
                    .bind(&id).bind(now_ms()).bind(&msg.workspace_id).bind(&a.message_id).bind(&me.id).bind(&a.value)
                    .execute(c.db).await?;
                id
            };
            let lists = ["messages.get", "messages.getById", "threads.list", "pins.list", "saved.list", "search.messages", "unread.messages"];
            let thread = msg.parent_message_id.clone().unwrap_or_else(|| msg.id.clone());
            let scope = Scope { thread_id: Some(thread), message_id: Some(msg.id.clone()), ..Default::default() };
            let mut change = c.change_in(&msg.workspace_id, c.place_of(&msg).await?, scope, &lists, &lists).await?;
            // reactions to your message show in your Activity
            if let (Some(ch), Some(author)) = (change.as_mut(), c.user_id_of(&msg.member_id).await?) {
                ch.parts.push(Part::new(To::Users(vec![author]), &["activity.get"]));
            }
            scoped(id, &msg.workspace_id, change)
        }

        // ---- upload
        "upload.generateUploadURL" => {
            c.user()?;
            q("/api/upload")
        }

        // ---- saved ("Later")
        "saved.toggle" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { message_id: String }
            let a: A = args(a)?;
            let Some(msg) = c.message(&a.message_id).await? else { return Err(ApiError::NotFound("Message not found".into())) };
            let me = c.require_member(&msg.workspace_id).await?;
            if !c.can_read(&msg, &me).await? {
                return Err(forbidden());
            }
            let deleted = sqlx::query("DELETE FROM saved WHERE member_id = $1 AND message_id = $2")
                .bind(&me.id).bind(&a.message_id).execute(c.db).await?.rows_affected();
            if deleted == 0 {
                sqlx::query("INSERT INTO saved (id, created_at, workspace_id, member_id, message_id) VALUES ($1,$2,$3,$4,$5)")
                    .bind(new_id()).bind(now_ms()).bind(&msg.workspace_id).bind(&me.id).bind(&a.message_id)
                    .execute(c.db).await?;
            }
            // only this user's view changes
            Ok(Out { scoped: None, notify: None, value: json!(deleted == 0), ws: Some(String::new()), extra: vec![me.user_id] })
        }
        // ---- Slack "Threads": threads I started or replied to, latest activity first
        // Slack "Get notified about new replies" / "Turn off notifications for replies"
        "threads.following" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { message_id: String }
            let a: A = args(a)?;
            let Some(root) = c.message(&a.message_id).await? else { return q(false) };
            let me = c.require_member(&root.workspace_id).await?;
            if !c.can_read(&root, &me).await? {
                return Err(forbidden());
            }
            let following: Vec<String> = sqlx::query_scalar(THREAD_FOLLOWERS_SQL).bind(&root.id).fetch_all(c.db).await?;
            q(following.contains(&me.id))
        }
        "threads.follow" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { message_id: String, following: bool }
            let a: A = args(a)?;
            let Some(root) = c.message(&a.message_id).await? else { return Err(ApiError::NotFound("Message not found".into())) };
            if root.parent_message_id.is_some() {
                return Err(bad("Follow the thread's first message"));
            }
            let me = c.require_member(&root.workspace_id).await?;
            if !c.can_read(&root, &me).await? {
                return Err(forbidden());
            }
            sqlx::query(
                "INSERT INTO thread_follows (member_id, message_id, following) VALUES ($1,$2,$3)
                 ON CONFLICT (member_id, message_id) DO UPDATE SET following = EXCLUDED.following",
            ).bind(&me.id).bind(&root.id).bind(a.following).execute(c.db).await?;
            Ok(Out { scoped: None, notify: None, value: json!(a.following), ws: Some(String::new()), extra: vec![me.user_id] })
        }
        "threads.list" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String }
            let a: A = args(a)?;
            let me = c.require_member(&a.workspace_id).await?;
            // start from my own threads (indexed), not from every message
            let roots: Vec<MessageRow> = sqlx::query_as(&format!(
                r#"WITH mine AS (
                     SELECT id FROM messages WHERE member_id = $2 AND parent_message_id IS NULL
                     UNION
                     SELECT parent_message_id FROM messages WHERE member_id = $2 AND parent_message_id IS NOT NULL
                     UNION
                     SELECT message_id FROM thread_follows WHERE member_id = $2 AND following)
                   SELECT {} FROM mine JOIN messages m ON m.id = mine.id
                   JOIN LATERAL (SELECT max(created_at) last FROM messages r WHERE r.parent_message_id = m.id) t ON t.last IS NOT NULL
                   WHERE m.workspace_id = $1 AND m.parent_message_id IS NULL
                     AND NOT EXISTS (SELECT 1 FROM thread_follows f WHERE f.message_id = m.id AND f.member_id = $2 AND NOT f.following)
                   ORDER BY t.last DESC LIMIT 30"#,
                msg_cols("m")
            ))
            .bind(&a.workspace_id).bind(&me.id).fetch_all(c.db).await?;
            let places = c.places(&roots, &me).await?;
            let roots: Vec<MessageRow> = roots.into_iter().filter(|r| places.get(&r.id).is_some_and(|p| p.0)).collect();
            let ids: Vec<String> = roots.iter().map(|r| r.id.clone()).collect();
            // the last 3 replies of each, oldest first
            let replies: Vec<MessageRow> = sqlx::query_as(&format!(
                r#"SELECT {} FROM unnest($1::text[]) root(id)
                   CROSS JOIN LATERAL (SELECT * FROM messages WHERE parent_message_id = root.id
                                       ORDER BY created_at DESC, id DESC LIMIT 3) r
                   ORDER BY r.created_at, r.id"#,
                msg_cols("r")
            ))
            .bind(&ids).fetch_all(c.db).await?;
            let mut by_root: HashMap<String, Vec<String>> = HashMap::new();
            for r in &replies {
                by_root.entry(r.parent_message_id.clone().unwrap_or_default()).or_default().push(r.id.clone());
            }
            let msgs = c.populate_map(roots.into_iter().chain(replies).collect()).await?;
            let out: Vec<Value> = ids
                .iter()
                .filter_map(|id| {
                    let root = msgs.get(id)?;
                    let replies: Vec<&Value> = by_root.get(id).into_iter().flatten().filter_map(|r| msgs.get(r)).collect();
                    Some(json!({ "root": root, "replies": replies, "replyCount": root["threadCount"], "location": places.get(id)?.1 }))
                })
                .collect();
            q(out)
        }

        // ---- pins
        "pins.toggle" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { message_id: String }
            let a: A = args(a)?;
            let Some(msg) = c.message(&a.message_id).await? else { return Err(ApiError::NotFound("Message not found".into())) };
            let me = c.require_member(&msg.workspace_id).await?;
            if !c.can_read(&msg, &me).await? {
                return Err(forbidden());
            }
            if msg.parent_message_id.is_some() {
                return Err(bad("Thread replies can't be pinned"));
            }
            let deleted = sqlx::query("DELETE FROM pins WHERE message_id = $1")
                .bind(&a.message_id).execute(c.db).await?.rows_affected();
            if deleted == 0 {
                let n: i64 = sqlx::query_scalar(
                    "SELECT count(*) FROM pins WHERE channel_id IS NOT DISTINCT FROM $1 AND conversation_id IS NOT DISTINCT FROM $2",
                ).bind(&msg.channel_id).bind(&msg.conversation_id).fetch_one(c.db).await?;
                if n >= 100 {
                    return Err(bad("A conversation can have at most 100 pinned items"));
                }
                sqlx::query(
                    "INSERT INTO pins (message_id, created_at, workspace_id, member_id, channel_id, conversation_id) VALUES ($1,$2,$3,$4,$5,$6)",
                )
                .bind(&a.message_id).bind(now_ms()).bind(&msg.workspace_id).bind(&me.id)
                .bind(&msg.channel_id).bind(&msg.conversation_id)
                .execute(c.db).await?;
            }
            let lists = ["pins.list", "messages.get", "messages.getById", "saved.list", "threads.list", "search.messages"];
            let scope = Scope { thread_id: Some(msg.id.clone()), message_id: Some(msg.id.clone()), ..Default::default() };
            let change = c.change_in(&msg.workspace_id, c.place_of(&msg).await?, scope, &lists, &lists).await?;
            scoped(json!(deleted == 0), &msg.workspace_id, change)
        }
        // ---- user groups ("@backend")
        "groups.list" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String }
            let a: A = args(a)?;
            if c.member_of(&a.workspace_id).await?.is_none() { return q(json!([])) }
            let rows: Vec<(String, String, String, String, String, Vec<String>)> = sqlx::query_as(
                r#"SELECT g.id, g.handle, g.name, g.description, g.created_by,
                          coalesce(array_agg(gm.member_id ORDER BY gm.member_id) FILTER (WHERE gm.member_id IS NOT NULL), '{}')
                   FROM user_groups g LEFT JOIN user_group_members gm ON gm.group_id = g.id
                   WHERE g.workspace_id = $1 GROUP BY g.id ORDER BY g.handle"#,
            ).bind(&a.workspace_id).fetch_all(c.db).await?;
            q(rows.into_iter().map(|(id, handle, name, description, by, members)| json!({
                "_id": id, "handle": handle, "name": name, "description": description,
                "createdBy": by, "memberIds": members,
            })).collect::<Vec<_>>())
        }
        "groups.create" | "groups.update" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A {
                workspace_id: String,
                id: Option<String>,
                handle: String,
                name: String,
                description: Option<String>,
                member_ids: Vec<String>,
            }
            let a: A = args(a)?;
            let me = c.require_member(&a.workspace_id).await?;
            let mine = c.perms(&me).await?;
            // creating needs create_user_groups; editing: the owner (never a guest) or manage_user_groups
            if (name == "groups.create" && !mine.has(Perm::CreateUserGroups)) || (me.role == "guest" && !mine.has(Perm::ManageUserGroups)) {
                return Err(governance::no_perm());
            }
            let handle = a.handle.trim().trim_start_matches('@').to_lowercase();
            if handle.is_empty() || handle.len() > 40
                || !handle.chars().all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '-' || ch == '_')
            {
                return Err(bad("Handles use lowercase letters, numbers, - and _ (max 40)"));
            }
            if matches!(handle.as_str(), "channel" | "here" | "everyone") {
                return Err(bad("That handle is reserved"));
            }
            let clash: bool = sqlx::query_scalar(
                r#"SELECT EXISTS (SELECT 1 FROM members m JOIN users u ON u.id = m.user_id
                   WHERE m.workspace_id = $1 AND lower(split_part(u.name, ' ', 1)) = $2)"#,
            ).bind(&a.workspace_id).bind(&handle).fetch_one(c.db).await?;
            if clash {
                return Err(bad("A person already uses that name; pick another handle"));
            }
            let gname = a.name.trim();
            if gname.is_empty() || gname.chars().count() > 80 {
                return Err(bad("Give the group a name (max 80 characters)"));
            }
            let description = a.description.unwrap_or_default().trim().to_string();
            // members must belong to this workspace
            let valid: Vec<String> = sqlx::query_scalar("SELECT id FROM members WHERE workspace_id = $1 AND id = ANY($2)")
                .bind(&a.workspace_id).bind(&a.member_ids).fetch_all(c.db).await?;
            let mut tx = c.db.begin().await?;
            let id = if name == "groups.create" {
                let id = new_id();
                let res = sqlx::query(
                    "INSERT INTO user_groups (id, created_at, workspace_id, handle, name, description, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING",
                ).bind(&id).bind(now_ms()).bind(&a.workspace_id).bind(&handle).bind(gname).bind(&description).bind(&me.id)
                .execute(&mut *tx).await?;
                if res.rows_affected() == 0 {
                    return Err(bad(&format!("@{handle} is already taken")));
                }
                id
            } else {
                let Some(id) = a.id.clone() else { return Err(bad("id required")) };
                let owner: Option<String> = sqlx::query_scalar("SELECT created_by FROM user_groups WHERE id = $1 AND workspace_id = $2")
                    .bind(&id).bind(&a.workspace_id).fetch_optional(&mut *tx).await?;
                let Some(owner) = owner else { return Err(ApiError::NotFound("Group not found".into())) };
                if owner != me.id && !mine.has(Perm::ManageUserGroups) {
                    return Err(forbidden());
                }
                let taken: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM user_groups WHERE workspace_id = $1 AND handle = $2 AND id <> $3)")
                    .bind(&a.workspace_id).bind(&handle).bind(&id).fetch_one(&mut *tx).await?;
                if taken {
                    return Err(bad(&format!("@{handle} is already taken")));
                }
                sqlx::query("UPDATE user_groups SET handle = $2, name = $3, description = $4 WHERE id = $1")
                    .bind(&id).bind(&handle).bind(gname).bind(&description).execute(&mut *tx).await?;
                sqlx::query("DELETE FROM user_group_members WHERE group_id = $1").bind(&id).execute(&mut *tx).await?;
                id
            };
            sqlx::query("INSERT INTO user_group_members (group_id, member_id) SELECT $1, unnest($2::text[]) ON CONFLICT DO NOTHING")
                .bind(&id).bind(&valid).execute(&mut *tx).await?;
            tx.commit().await?;
            m(id, &a.workspace_id)
        }
        "groups.remove" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String, id: String }
            let a: A = args(a)?;
            let me = c.require_member(&a.workspace_id).await?;
            let res = sqlx::query("DELETE FROM user_groups WHERE id = $1 AND workspace_id = $2 AND (created_by = $3 OR $4)")
                .bind(&a.id).bind(&a.workspace_id).bind(&me.id).bind(c.can(&me, Perm::ManageUserGroups).await?).execute(c.db).await?;
            if res.rows_affected() == 0 { return Err(forbidden()) }
            m(true, &a.workspace_id)
        }

        // ---- custom emoji (":name:" → workspace image)
        "emoji.list" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String }
            let a: A = args(a)?;
            if c.member_of(&a.workspace_id).await?.is_none() { return q(json!([])) }
            let rows: Vec<(String, String, String, Option<String>, i64)> = sqlx::query_as(
                r#"SELECT e.name, e.file_id, e.created_by, u.name, e.created_at FROM custom_emoji e
                   LEFT JOIN members m ON m.id = e.created_by LEFT JOIN users u ON u.id = m.user_id
                   WHERE e.workspace_id = $1 ORDER BY e.name"#,
            ).bind(&a.workspace_id).fetch_all(c.db).await?;
            q(rows.into_iter().map(|(name, fid, by, by_name, at)| json!({
                "name": name, "url": format!("/api/files/{fid}"),
                "createdBy": by, "createdByName": by_name, "createdAt": at,
            })).collect::<Vec<_>>())
        }
        "emoji.add" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String, name: String, file_id: String }
            let a: A = args(a)?;
            let me = c.require(&a.workspace_id, Perm::AddEmoji).await?;
            let name = a.name.trim().trim_matches(':').to_lowercase();
            if name.is_empty() || name.len() > 40
                || !name.chars().all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '_' || ch == '-')
            {
                return Err(bad("Emoji names can only use lowercase letters, numbers, - and _ (max 40)"));
            }
            // must be an image this user uploaded
            let ok: Option<(String,)> = sqlx::query_as(
                "SELECT content_type FROM files WHERE id = $1 AND user_id = $2",
            ).bind(&a.file_id).bind(c.user()?).fetch_optional(c.db).await?;
            if !ok.map(|(ct,)| ct.starts_with("image/")).unwrap_or(false) {
                return Err(bad("Upload an image (PNG, JPG, GIF or WebP)"));
            }
            let res = sqlx::query(
                "INSERT INTO custom_emoji (workspace_id, name, file_id, created_by, created_at) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING",
            ).bind(&a.workspace_id).bind(&name).bind(&a.file_id).bind(&me.id).bind(now_ms())
            .execute(c.db).await?;
            if res.rows_affected() == 0 {
                return Err(bad(&format!(":{name}: is already taken")));
            }
            m(json!(name), &a.workspace_id)
        }
        "emoji.remove" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String, name: String }
            let a: A = args(a)?;
            let me = c.require_member(&a.workspace_id).await?;
            let res = sqlx::query(
                "DELETE FROM custom_emoji WHERE workspace_id = $1 AND name = $2 AND (created_by = $3 OR $4)",
            ).bind(&a.workspace_id).bind(&a.name).bind(&me.id).bind(c.can(&me, Perm::ManageEmoji).await?)
            .execute(c.db).await?;
            if res.rows_affected() == 0 { return Err(forbidden()) }
            m(json!(true), &a.workspace_id)
        }

        // ---- link previews (unfurl); cached per URL, fetched in parallel
        "links.unfurl" => {
            #[derive(Deserialize)]
            struct A { urls: Vec<String> }
            let a: A = args(a)?;
            c.user()?;
            let urls: Vec<String> = a.urls.into_iter().filter(|u| u.len() <= 2048).take(3).collect();
            let out = futures::future::join_all(urls.iter().map(|u| crate::unfurl::preview(c.db, u))).await;
            q(out)
        }

        // ---- bookmarks (links next to a channel's / DM's header tabs)
        "bookmarks.list" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { channel_id: Option<String>, conversation_id: Option<String> }
            let a: A = args(a)?;
            // a channel that was just deleted: nothing to show (not an error)
            match c.target_access(&a.channel_id, &a.conversation_id, false).await {
                Err(ApiError::NotFound(_)) => return q(json!([])),
                r => r?,
            };
            let rows: Vec<(String, i64, String, String, String)> = sqlx::query_as(
                r#"SELECT id, created_at, title, url, created_by FROM bookmarks
                   WHERE ($1::text IS NOT NULL AND channel_id = $1) OR ($2::text IS NOT NULL AND conversation_id = $2)
                   ORDER BY created_at"#,
            ).bind(&a.channel_id).bind(&a.conversation_id).fetch_all(c.db).await?;
            q(rows.into_iter().map(|(id, at, title, url, by)| json!({
                "_id": id, "_creationTime": at, "title": title, "url": url, "createdBy": by,
            })).collect::<Vec<_>>())
        }
        "bookmarks.add" | "bookmarks.update" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { id: Option<String>, channel_id: Option<String>, conversation_id: Option<String>, title: Option<String>, url: String }
            let a: A = args(a)?;
            let mut url = a.url.trim().to_string();
            if !url.contains("://") {
                url = format!("https://{url}");
            }
            let lower = url.to_ascii_lowercase();
            if !(lower.starts_with("https://") || lower.starts_with("http://")) || url.len() > 2048 || url.contains(char::is_whitespace) {
                return Err(bad("Enter a valid link (http or https)"));
            }
            let title = a.title.as_deref().map(str::trim).filter(|t| !t.is_empty()).map(String::from)
                .unwrap_or_else(|| url.split("://").nth(1).unwrap_or(&url).trim_end_matches('/').to_string());
            if title.chars().count() > 120 {
                return Err(bad("Bookmark names can be at most 120 characters"));
            }
            if name == "bookmarks.add" {
                let (ws, me) = c.target_access(&a.channel_id, &a.conversation_id, true).await?;
                let count: i64 = sqlx::query_scalar(
                    "SELECT count(*) FROM bookmarks WHERE ($1::text IS NOT NULL AND channel_id = $1) OR ($2::text IS NOT NULL AND conversation_id = $2)",
                ).bind(&a.channel_id).bind(&a.conversation_id).fetch_one(c.db).await?;
                if count >= 50 {
                    return Err(bad("A conversation can have at most 50 bookmarks"));
                }
                let id = new_id();
                sqlx::query(
                    "INSERT INTO bookmarks (id, created_at, workspace_id, channel_id, conversation_id, title, url, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
                ).bind(&id).bind(now_ms()).bind(&ws).bind(&a.channel_id)
                .bind(if a.channel_id.is_some() { None } else { a.conversation_id.clone() })
                .bind(&title).bind(&url).bind(&me.id).execute(c.db).await?;
                return c.bookmarks_changed(id, &ws, a.channel_id, a.conversation_id).await;
            }
            let Some(id) = a.id else { return Err(bad("id required")) };
            let row: Option<(Option<String>, Option<String>)> = sqlx::query_as("SELECT channel_id, conversation_id FROM bookmarks WHERE id = $1")
                .bind(&id).fetch_optional(c.db).await?;
            let Some((chid, cvid)) = row else { return Err(ApiError::NotFound("Bookmark not found".into())) };
            let (ws, _) = c.target_access(&chid, &cvid, true).await?;
            sqlx::query("UPDATE bookmarks SET title = $2, url = $3 WHERE id = $1").bind(&id).bind(&title).bind(&url).execute(c.db).await?;
            c.bookmarks_changed(id, &ws, chid, cvid).await
        }
        "bookmarks.remove" => {
            #[derive(Deserialize)]
            struct A { id: String }
            let a: A = args(a)?;
            let row: Option<(Option<String>, Option<String>)> = sqlx::query_as("SELECT channel_id, conversation_id FROM bookmarks WHERE id = $1")
                .bind(&a.id).fetch_optional(c.db).await?;
            let Some((chid, cvid)) = row else { return Err(ApiError::NotFound("Bookmark not found".into())) };
            // like Slack: anyone who can post in the conversation can remove its bookmarks
            let (ws, _) = c.target_access(&chid, &cvid, true).await?;
            sqlx::query("DELETE FROM bookmarks WHERE id = $1").bind(&a.id).execute(c.db).await?;
            c.bookmarks_changed(true, &ws, chid, cvid).await
        }

        "pins.list" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { channel_id: Option<String>, conversation_id: Option<String> }
            let a: A = args(a)?;
            if a.channel_id.is_none() && a.conversation_id.is_none() {
                return Err(bad("channelId or conversationId required"));
            }
            let rows: Vec<MessageRow> = sqlx::query_as(&format!(
                r#"SELECT {} FROM pins p JOIN messages m ON m.id = p.message_id
                   WHERE ($1::text IS NOT NULL AND p.channel_id = $1) OR ($2::text IS NOT NULL AND p.conversation_id = $2)
                   ORDER BY p.created_at DESC"#,
                msg_cols("m")
            )).bind(&a.channel_id).bind(&a.conversation_id).fetch_all(c.db).await?;
            let Some(first) = rows.first() else { return q(json!([])) };
            let me = c.require_member(&first.workspace_id).await?;
            if !c.can_read(first, &me).await? {
                return Err(forbidden());
            }
            q(c.populate(rows).await?)
        }
        "saved.ids" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String }
            let a: A = args(a)?;
            let Some(me) = c.member_of(&a.workspace_id).await? else { return q(json!([])) };
            let ids: Vec<String> = sqlx::query_scalar("SELECT message_id FROM saved WHERE member_id = $1")
                .bind(&me.id).fetch_all(c.db).await?;
            q(ids)
        }
        "saved.list" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String }
            let a: A = args(a)?;
            let me = c.require_member(&a.workspace_id).await?;
            let rows: Vec<(String, i64)> = sqlx::query_as(
                "SELECT message_id, created_at FROM saved WHERE member_id = $1 ORDER BY created_at DESC LIMIT 200",
            ).bind(&me.id).fetch_all(c.db).await?;
            let ids: Vec<String> = rows.iter().map(|r| r.0.clone()).collect();
            let mut msgs = c.messages_by_id(&ids).await?;
            let places = c.places(&msgs, &me).await?;
            msgs.retain(|m| places.get(&m.id).is_some_and(|p| p.0));
            let msgs = c.populate_map(msgs).await?;
            let out: Vec<Value> = rows
                .iter()
                .filter_map(|(mid, at)| Some(json!({ "savedAt": at, "message": msgs.get(mid)?, "location": places.get(mid)?.1 })))
                .collect();
            q(out)
        }

        // ---- activity
        "activity.get" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String }
            let a: A = args(a)?;
            let me = c.require_member(&a.workspace_id).await?;
            let my_name: String = sqlx::query_scalar("SELECT coalesce(name, '') FROM users WHERE id = $1")
                .bind(&me.user_id).fetch_one(c.db).await?;
            let my_name = my_name.to_lowercase();
            let first = my_name.split_whitespace().next().unwrap_or("").to_string();
            let mut items: Vec<(i64, Value)> = vec![];

            // mentions (@first, @full name, @channel, @here)
            let mentions: Vec<MessageRow> = sqlx::query_as(&format!(
                r#"SELECT {MSG_COLS} FROM messages WHERE workspace_id = $1 AND member_id <> $2
                   AND text LIKE '%@%' -- messages_mention_idx
                   -- || '': not the trigram index, where every "here" would match first
                   AND (lower(text || '') LIKE '%@' || $3 || '%' OR lower(text || '') LIKE '%@channel%' OR lower(text || '') LIKE '%@here%')
                   ORDER BY created_at DESC LIMIT 100"#
            )).bind(&a.workspace_id).bind(&me.id).bind(&first).fetch_all(c.db).await?;
            let mentions: Vec<MessageRow> = mentions
                .into_iter()
                .filter(|m| {
                    let t = delta_text(&m.body).to_lowercase();
                    (!first.is_empty() && t.contains(&format!("@{first}"))) || t.contains("@channel") || t.contains("@here")
                })
                .collect();
            // replies to my messages
            let replies: Vec<MessageRow> = sqlx::query_as(&format!(
                r#"SELECT {} FROM messages r
                   -- ARRAY: look replies up by thread instead of joining every reply
                   WHERE r.parent_message_id = ANY(ARRAY(SELECT id FROM messages WHERE member_id = $2))
                     AND r.workspace_id = $1 AND r.member_id <> $2
                   ORDER BY r.created_at DESC LIMIT 100"#,
                msg_cols("r")
            )).bind(&a.workspace_id).bind(&me.id).fetch_all(c.db).await?;
            // reactions on my messages
            #[derive(FromRow)]
            struct RR { id: String, created_at: i64, value: String, member_id: String, message_id: String }
            let reacts: Vec<RR> = sqlx::query_as(
                r#"SELECT r.id, r.created_at, r.value, r.member_id, r.message_id FROM reactions r
                   JOIN messages m ON m.id = r.message_id
                   WHERE r.workspace_id = $1 AND m.member_id = $2 AND r.member_id <> $2
                   ORDER BY r.created_at DESC LIMIT 100"#,
            ).bind(&a.workspace_id).bind(&me.id).fetch_all(c.db).await?;

            let reacted: Vec<String> = reacts.iter().map(|r| r.message_id.clone()).collect();
            let reacted = c.messages_by_id(&reacted).await?;
            let listed: Vec<(&str, String, i64, String)> = [("mention", &mentions), ("thread", &replies)]
                .into_iter()
                .flat_map(|(kind, list)| list.iter().map(move |m| (kind, m.id.clone(), m.created_at, m.member_id.clone())))
                .collect();
            let actors: Vec<String> = listed.iter().map(|x| x.3.clone()).chain(reacts.iter().map(|r| r.member_id.clone())).collect();
            let actors = c.users_of_members(&actors).await?;
            let all: Vec<MessageRow> = mentions.into_iter().chain(replies).chain(reacted).collect();
            let places = c.places(&all, &me).await?;
            let msgs = c.populate_map(all).await?;
            for (kind, id, at, member) in &listed {
                let (Some((true, loc)), Some(pm)) = (places.get(id), msgs.get(id)) else { continue };
                items.push((*at, json!({ "id": format!("{kind}-{id}"), "kind": kind, "time": at, "actor": actors.get(member), "message": pm, "location": loc })));
            }
            for r in &reacts {
                let (Some((_, loc)), Some(pm)) = (places.get(&r.message_id), msgs.get(&r.message_id)) else { continue };
                items.push((r.created_at, json!({ "id": format!("reaction-{}", r.id), "kind": "reaction", "time": r.created_at, "actor": actors.get(&r.member_id), "message": pm, "value": r.value, "location": loc })));
            }
            items.sort_by_key(|x| std::cmp::Reverse(x.0));
            q(items.into_iter().map(|x| x.1).collect::<Vec<_>>())
        }

        // ---- DM list
        "dms.list" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String }
            let a: A = args(a)?;
            let me = c.require_member(&a.workspace_id).await?;
            #[derive(FromRow)]
            struct D { member_id: String, conv_id: Option<String>, uid: String, ucreated: i64, name: Option<String>, email: String, image: Option<String>, body: Option<String>, last_time: Option<i64>, last_member: Option<String> }
            let rows: Vec<D> = sqlx::query_as(
                r#"SELECT o.id member_id, cv.id conv_id, u.id uid, u.created_at ucreated, u.name, u.email, u.image,
                          lm.body, lm.created_at last_time, lm.member_id last_member
                   FROM members o JOIN users u ON u.id = o.user_id
                   LEFT JOIN conversations cv ON cv.workspace_id = o.workspace_id AND
                     ((cv.member_one_id = $2 AND cv.member_two_id = o.id) OR (cv.member_one_id = o.id AND cv.member_two_id = $2))
                   LEFT JOIN LATERAL (SELECT body, created_at, member_id FROM messages
                     WHERE conversation_id = cv.id AND parent_message_id IS NULL
                     ORDER BY created_at DESC LIMIT 1) lm ON true
                   WHERE o.workspace_id = $1 AND o.id <> $2
                   ORDER BY lm.created_at DESC NULLS LAST, u.name"#,
            ).bind(&a.workspace_id).bind(&me.id).fetch_all(c.db).await?;
            q(rows.into_iter().map(|d| json!({
                "memberId": d.member_id,
                "conversationId": d.conv_id,
                "user": UserRow { id: d.uid, created_at: d.ucreated, name: d.name, email: d.email, image: d.image, timezone: None },
                "lastMessage": d.body.as_deref().map(delta_text),
                "lastTime": d.last_time.unwrap_or(0),
                "lastFromMe": d.last_member.as_deref() == Some(me.id.as_str()),
            })).collect::<Vec<_>>())
        }

        // ---- files
        "files.get" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String, channel_id: Option<String> }
            let a: A = args(a)?;
            let me = c.require_member(&a.workspace_id).await?;
            let rows: Vec<MessageRow> = sqlx::query_as(&format!(
                r#"SELECT {} FROM messages m LEFT JOIN conversations cv ON cv.id = m.conversation_id
                   LEFT JOIN messages root ON root.id = m.parent_message_id
                   LEFT JOIN channels ch ON ch.id = coalesce(m.channel_id, root.channel_id)
                   WHERE m.workspace_id = $1 AND m.image IS NOT NULL AND ($2::text IS NULL OR m.channel_id = $2)
                     AND (m.conversation_id IS NULL OR cv.member_one_id = $3 OR cv.member_two_id = $3)
                     AND (ch.id IS NULL OR {})
                   ORDER BY m.created_at DESC LIMIT 200"#,
                msg_cols("m"),
                visible_channel_sql("$3")
            )).bind(&a.workspace_id).bind(&a.channel_id).bind(&me.id).fetch_all(c.db).await?;
            let file_ids: Vec<&str> = rows.iter().filter_map(|m| m.image.as_deref()).collect();
            let files: HashMap<String, (String, String, i64)> = sqlx::query_as::<_, (String, String, String, i64)>(
                "SELECT id, content_type, name, size_bytes FROM files WHERE id = ANY($1)",
            )
            .bind(&file_ids).fetch_all(c.db).await?
            .into_iter().map(|(id, ct, name, size)| (id, (ct, name, size))).collect();
            let authors: Vec<String> = rows.iter().map(|m| m.member_id.clone()).collect();
            let authors = c.users_of_members(&authors).await?;
            let places = c.places(&rows, &me).await?;
            let out: Vec<Value> = rows
                .iter()
                .filter_map(|msg| {
                    let fid = msg.image.as_ref()?;
                    let (ct, fname, size) = files.get(fid).cloned().unwrap_or_else(|| ("image/png".into(), String::new(), 0));
                    Some(json!({
                        "messageId": msg.id, "url": format!("/api/files/{fid}"),
                        "name": fname, "contentType": ct, "size": size, "isImage": ct.starts_with("image/"),
                        "time": msg.created_at, "author": authors.get(&msg.member_id), "location": places.get(&msg.id)?.1,
                    }))
                })
                .collect();
            q(out)
        }

        // ---- huddles
        "huddles.get" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { channel_id: Option<String>, conversation_id: Option<String> }
            let a: A = args(a)?;
            if c.uid.is_none() || (a.channel_id.is_none() && a.conversation_id.is_none()) {
                return q(Value::Null);
            }
            let h: Option<HuddleRow> = sqlx::query_as(
                "SELECT id, created_at, workspace_id, channel_id, conversation_id FROM huddles WHERE channel_id = $1 OR conversation_id = $2 LIMIT 1",
            ).bind(&a.channel_id).bind(&a.conversation_id).fetch_optional(c.db).await?;
            let Some((id, created, ws, ch, cv)) = h else { return q(Value::Null) };
            let Some(me) = c.member_of(&ws).await? else { return q(Value::Null) };
            if let Some(chid) = &ch {
                match c.channel(chid).await? {
                    Some(row) if c.can_see_channel(&row, &me).await? => {}
                    _ => return q(Value::Null),
                }
            }
            if let Some(cvid) = &cv {
                if !c.conversation(cvid).await?.is_some_and(|x| x.member_one_id == me.id || x.member_two_id == me.id) {
                    return q(Value::Null);
                }
            }
            #[derive(FromRow)]
            struct P { member_id: String, id: String, created_at: i64, name: Option<String>, email: String, image: Option<String> }
            let ps: Vec<P> = sqlx::query_as(
                r#"SELECT hp.member_id, u.id, u.created_at, u.name, u.email, u.image FROM huddle_participants hp
                   JOIN members m ON m.id = hp.member_id JOIN users u ON u.id = m.user_id
                   WHERE hp.huddle_id = $1 ORDER BY hp.joined_at"#,
            ).bind(&id).fetch_all(c.db).await?;
            let member_ids: Vec<&String> = ps.iter().map(|p| &p.member_id).collect();
            q(json!({
                "_id": id, "_creationTime": created, "workspaceId": ws, "channelId": ch, "conversationId": cv,
                "memberIds": member_ids,
                "participants": ps.iter().map(|p| json!({
                    "memberId": p.member_id,
                    "user": UserRow { id: p.id.clone(), created_at: p.created_at, name: p.name.clone(), email: p.email.clone(), image: p.image.clone(), timezone: None },
                })).collect::<Vec<_>>(),
            }))
        }
        "huddles.current" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String }
            let a: A = args(a)?;
            let Some(me) = c.member_of(&a.workspace_id).await? else { return q(Value::Null) };
            let h: Option<HuddleRow> = sqlx::query_as(
                r#"SELECT h.id, h.created_at, h.workspace_id, h.channel_id, h.conversation_id FROM huddles h
                   JOIN huddle_participants hp ON hp.huddle_id = h.id WHERE hp.member_id = $1"#,
            ).bind(&me.id).fetch_optional(c.db).await?;
            let Some((id, created, ws, ch, cv)) = h else { return q(Value::Null) };
            let people: Vec<String> = sqlx::query_scalar("SELECT member_id FROM huddle_participants WHERE huddle_id = $1 ORDER BY joined_at, member_id")
                .bind(&id).fetch_all(c.db).await?;
            let can_end = may_end_huddle(&me, cv.is_some(), &people);
            let label = match (&ch, &cv) {
                (Some(ch), _) => format!("#{}", c.channel(ch).await?.map(|x| x.name).unwrap_or_default()),
                (None, Some(cv)) => c.dm_location(cv, &me.id).await?["label"].as_str().unwrap_or("").to_string(),
                _ => String::new(),
            };
            q(json!({ "_id": id, "_creationTime": created, "workspaceId": ws, "channelId": ch, "conversationId": cv, "label": label, "memberCount": people.len(), "canEnd": can_end }))
        }
        "huddles.join" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String, channel_id: Option<String>, conversation_id: Option<String> }
            let a: A = args(a)?;
            let me = c.require_member(&a.workspace_id).await?;
            match (&a.channel_id, &a.conversation_id) {
                (Some(ch), None) => match c.channel(ch).await? {
                    Some(row) if c.can_see_channel(&row, &me).await? => {}
                    _ => return Err(forbidden()),
                },
                (None, Some(cv)) => {
                    if !c.conversation(cv).await?.is_some_and(|x| x.member_one_id == me.id || x.member_two_id == me.id) {
                        return Err(forbidden());
                    }
                }
                _ => return Err(bad("channelId or conversationId required")),
            }
            let mut tx = c.db.begin().await?;
            leave_huddles(&mut tx, &me.id).await?;
            // read under the huddles lock, so none slips in while an admin turns them off
            if huddle_policy(&mut *tx, &a.workspace_id).await?.off() {
                return Err(bad("Huddles are turned off in this workspace"));
            }
            let existing: Option<String> = sqlx::query_scalar("SELECT id FROM huddles WHERE channel_id = $1 OR conversation_id = $2")
                .bind(&a.channel_id).bind(&a.conversation_id).fetch_optional(&mut *tx).await?;
            let hid = match existing {
                Some(h) => h,
                None => {
                    let h = new_id();
                    sqlx::query("INSERT INTO huddles (id, created_at, workspace_id, channel_id, conversation_id) VALUES ($1,$2,$3,$4,$5)")
                        .bind(&h).bind(now_ms()).bind(&a.workspace_id).bind(&a.channel_id).bind(&a.conversation_id)
                        .execute(&mut *tx).await?;
                    h
                }
            };
            sqlx::query("INSERT INTO huddle_participants (huddle_id, member_id, joined_at) VALUES ($1,$2,$3)")
                .bind(&hid).bind(&me.id).bind(now_ms()).execute(&mut *tx).await?;
            let alone: i64 = sqlx::query_scalar("SELECT count(*) FROM huddle_participants WHERE huddle_id = $1")
                .bind(&hid).fetch_one(&mut *tx).await?;
            tx.commit().await?;
            // Starting a huddle calls people: in a DM the other person, in a
            // channel its members (big channels get a quiet notification
            // instead of every phone ringing). The callee's app rings until
            // they answer, decline, or the caller hangs up.
            if alone == 1 {
                ring_huddle(c, &me.id, &hid, &a.workspace_id, a.channel_id.as_deref(), a.conversation_id.as_deref()).await?;
            }
            for_workspace(&hid, &a.workspace_id, crate::realtime::HUDDLE_QUERIES)
        }
        "huddles.leave" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String }
            let a: A = args(a)?;
            let me = c.require_member(&a.workspace_id).await?;
            let mut tx = c.db.begin().await?;
            leave_huddles(&mut tx, &me.id).await?;
            tx.commit().await?;
            for_workspace(Value::Null, &a.workspace_id, crate::realtime::HUDDLE_QUERIES)
        }
        // Credentials for the huddle's audio room on the self-hosted LiveKit.
        // close the call for everyone in it
        "huddles.end" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String, huddle_id: String }
            let a: A = args(a)?;
            let me = c.require_member(&a.workspace_id).await?;
            let mut tx = c.db.begin().await?;
            crate::realtime::lock_huddles(&mut tx).await?;
            let people: Vec<String> = sqlx::query_scalar(
                "SELECT p.member_id FROM huddle_participants p JOIN huddles h ON h.id = p.huddle_id
                  WHERE h.id = $1 AND h.workspace_id = $2 ORDER BY p.joined_at, p.member_id",
            ).bind(&a.huddle_id).bind(&a.workspace_id).fetch_all(&mut *tx).await?;
            // (already over: nothing to do)
            if !people.is_empty() {
                let dm: bool = sqlx::query_scalar("SELECT conversation_id IS NOT NULL FROM huddles WHERE id = $1")
                    .bind(&a.huddle_id).fetch_one(&mut *tx).await?;
                if !may_end_huddle(&me, dm, &people) {
                    return Err(ApiError::Forbidden("Only the person who started the huddle or an admin in it can end it for everyone".into()));
                }
                sqlx::query("DELETE FROM huddles WHERE id = $1").bind(&a.huddle_id).execute(&mut *tx).await?;
            }
            tx.commit().await?;
            if !people.is_empty() {
                livekit::close_rooms(c.st, vec![a.huddle_id]);
            }
            for_workspace(Value::Null, &a.workspace_id, crate::realtime::HUDDLE_QUERIES)
        }
        "huddles.policy" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String }
            let a: A = args(a)?;
            if c.member_of(&a.workspace_id).await?.is_none() {
                return q(Value::Null);
            }
            q(huddle_policy(c.db, &a.workspace_id).await?)
        }
        "admin.setHuddles" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String, #[serde(flatten)] policy: livekit::Policy }
            let a: A = args(a)?;
            c.require(&a.workspace_id, Perm::ManageSecurity).await?;
            let mut tx = c.db.begin().await?;
            crate::realtime::lock_huddles(&mut tx).await?;
            sqlx::query("UPDATE workspaces SET huddle_audio = $2, huddle_video = $3 WHERE id = $1")
                .bind(&a.workspace_id).bind(a.policy.audio).bind(a.policy.video).execute(&mut *tx).await?;
            if a.policy.off() {
                let ended: Vec<String> = sqlx::query_scalar("DELETE FROM huddles WHERE workspace_id = $1 RETURNING id")
                    .bind(&a.workspace_id).fetch_all(&mut *tx).await?;
                tx.commit().await?;
                livekit::close_rooms(c.st, ended);
            } else {
                let people: Vec<(String, String)> = sqlx::query_as(
                    "SELECT p.huddle_id, p.member_id FROM huddle_participants p JOIN huddles h ON h.id = p.huddle_id WHERE h.workspace_id = $1",
                ).bind(&a.workspace_id).fetch_all(&mut *tx).await?;
                tx.commit().await?;
                livekit::restrict(c.st, people, a.policy);
            }
            let changed = [crate::realtime::HUDDLE_QUERIES, &["huddles.policy"]].concat();
            for_workspace(a.policy, &a.workspace_id, &changed)
        }
        "huddles.token" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String }
            let a: A = args(a)?;
            let me = c.require_member(&a.workspace_id).await?;
            let hid: Option<String> = sqlx::query_scalar("SELECT huddle_id FROM huddle_participants WHERE member_id = $1")
                .bind(&me.id).fetch_optional(c.db).await?;
            let Some(hid) = hid else { return Err(bad("Not in a huddle")) };
            let name = c.user_of_member(&me.id).await?.and_then(|u| u.name).unwrap_or_default();
            let cfg = &c.st.cfg;
            let room = livekit::room(&hid);
            let policy = huddle_policy(c.db, &a.workspace_id).await?;
            let token = livekit::token(&cfg.livekit_key, &cfg.livekit_secret, &room, &me.id, &name, policy)?;
            q(json!({ "url": cfg.livekit_url, "token": token, "room": room, "audio": policy.audio }))
        }

        // ---- unread state
        "unread.get" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String }
            let a: A = args(a)?;
            let Some(me) = c.member_of(&a.workspace_id).await? else { return q(json!({})) };
            let first: String = sqlx::query_scalar("SELECT coalesce(split_part(lower(name), ' ', 1), '') FROM users WHERE id = $1")
                .bind(&me.user_id).fetch_one(c.db).await?;
            // top-level messages from others after my last read, per channel / DM
            // `last`: newest counted message, so clients that apply realtime
            // deltas (src/lib/backend/delta.ts) know what this answer includes
            let rows: Vec<(String, i64, i64, i64)> = sqlx::query_as(
                r#"WITH targets AS (
                     SELECT ch.id, 'c' kind FROM channels ch
                       JOIN channel_members cm ON cm.channel_id = ch.id AND cm.member_id = $2
                       WHERE ch.workspace_id = $1 AND ch.archived_at IS NULL
                     UNION ALL
                     SELECT id, 'd' FROM conversations WHERE workspace_id = $1 AND $2 IN (member_one_id, member_two_id))
                   SELECT t.id,
                          count(m.id) unread,
                          -- (most messages mention nobody: skip lower-casing those)
                          count(m.id) FILTER (WHERE t.kind = 'd' OR (m.text LIKE '%@%' AND (
                                                 ($3 <> '' AND lower(m.text) LIKE '%@' || $3 || '%')
                                              OR lower(m.text) LIKE '%@channel%' OR lower(m.text) LIKE '%@here%'
                                              OR EXISTS (SELECT 1 FROM user_group_members gm JOIN user_groups g ON g.id = gm.group_id
                                                         WHERE gm.member_id = $2 AND lower(m.text) LIKE '%@' || g.handle || '%')))) mentions,
                          max(m.created_at) last
                   FROM targets t
                   LEFT JOIN read_state rs ON rs.member_id = $2 AND rs.target_id = t.id
                   -- one indexed lookup per channel / DM (an OR join scans every message)
                   CROSS JOIN LATERAL (
                     SELECT x.id, x.text, x.created_at FROM messages x WHERE x.channel_id = t.id AND x.parent_message_id IS NULL AND x.member_id <> $2 AND x.created_at > coalesce(rs.last_read_at, $4)
                     UNION ALL
                     SELECT x.id, x.text, x.created_at FROM messages x WHERE x.conversation_id = t.id AND x.parent_message_id IS NULL AND x.member_id <> $2 AND x.created_at > coalesce(rs.last_read_at, $4)) m
                   GROUP BY t.id"#,
            )
            .bind(&a.workspace_id).bind(&me.id).bind(&first).bind(me.created_at)
            .fetch_all(c.db).await?;
            let mut out = serde_json::Map::new();
            for (id, unread, mentions, last) in rows {
                out.insert(id, json!({ "unread": unread, "mentions": mentions, "last": last }));
            }
            q(Value::Object(out))
        }
        // Slack "All unreads": unread top-level messages grouped by channel / DM
        // (newest group first, up to 20 messages per group, oldest first inside)
        "unread.messages" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String }
            let a: A = args(a)?;
            let Some(me) = c.member_of(&a.workspace_id).await? else { return q(json!([])) };
            let rows: Vec<MessageRow> = sqlx::query_as(&format!(
                r#"WITH targets AS (
                     SELECT ch.id FROM channels ch
                       JOIN channel_members cm ON cm.channel_id = ch.id AND cm.member_id = $2
                       WHERE ch.workspace_id = $1 AND ch.archived_at IS NULL
                     UNION ALL
                     SELECT id FROM conversations WHERE workspace_id = $1 AND $2 IN (member_one_id, member_two_id))
                   SELECT {} FROM targets t
                   LEFT JOIN read_state rs ON rs.member_id = $2 AND rs.target_id = t.id
                   -- the newest 20 per channel / DM, straight from the index
                   CROSS JOIN LATERAL (
                     (SELECT * FROM messages x WHERE x.channel_id = t.id AND x.parent_message_id IS NULL AND x.member_id <> $2 AND x.created_at > coalesce(rs.last_read_at, $3)
                      ORDER BY x.created_at DESC LIMIT 20)
                     UNION ALL
                     (SELECT * FROM messages x WHERE x.conversation_id = t.id AND x.parent_message_id IS NULL AND x.member_id <> $2 AND x.created_at > coalesce(rs.last_read_at, $3)
                      ORDER BY x.created_at DESC LIMIT 20)) m
                   ORDER BY m.created_at"#,
                msg_cols("m")
            ))
            .bind(&a.workspace_id).bind(&me.id).bind(me.created_at)
            .fetch_all(c.db).await?;
            let places = c.places(&rows, &me).await?;
            let mut shown = c.populate_map(rows.clone()).await?;
            // group by channel / DM, keeping each group's newest time for ordering
            let mut order: Vec<String> = vec![];
            let mut groups: HashMap<String, Vec<MessageRow>> = HashMap::new();
            for r in rows {
                let key = r.channel_id.clone().or(r.conversation_id.clone()).unwrap_or_default();
                if !groups.contains_key(&key) {
                    order.push(key.clone());
                }
                groups.entry(key).or_default().push(r);
            }
            let mut out = vec![];
            for key in order {
                let msgs = groups.remove(&key).unwrap_or_default();
                let Some(first) = msgs.first() else { continue };
                let newest = msgs.last().map(|m| m.created_at).unwrap_or(0);
                out.push((newest, json!({
                    "targetId": key,
                    "channelId": first.channel_id,
                    "conversationId": first.conversation_id,
                    "location": places.get(&first.id).map(|p| &p.1),
                    "messages": msgs.iter().filter_map(|m| shown.remove(&m.id)).collect::<Vec<_>>(),
                })));
            }
            out.sort_by_key(|(newest, _)| std::cmp::Reverse(*newest));
            q(out.into_iter().map(|(_, v)| v).collect::<Vec<_>>())
        }
        "unread.markRead" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String, channel_id: Option<String>, conversation_id: Option<String> }
            let a: A = args(a)?;
            let me = c.require_member(&a.workspace_id).await?;
            let target = match (&a.channel_id, &a.conversation_id) {
                (Some(ch), _) => match c.channel(ch).await? {
                    Some(row) if c.can_see_channel(&row, &me).await? => ch.clone(),
                    _ => return Err(forbidden()),
                },
                (None, Some(cv)) => {
                    if !c.conversation(cv).await?.is_some_and(|x| x.member_one_id == me.id || x.member_two_id == me.id) {
                        return Err(forbidden());
                    }
                    cv.clone()
                }
                _ => return Err(bad("channelId or conversationId required")),
            };
            // previous read time drives the "New messages" divider
            let prev: Option<i64> = sqlx::query_scalar("SELECT last_read_at FROM read_state WHERE member_id = $1 AND target_id = $2")
                .bind(&me.id).bind(&target).fetch_optional(c.db).await?;
            let at = mark_read(c.db, &me.id, &target).await?;
            // only this user's sidebar changes (published here, with the read
            // time for delta clients); not audited (too noisy)
            publish_read(c.st, &a.workspace_id, &me.user_id, &target, at).await;
            Ok(Out { scoped: None, notify: None, value: json!(prev.unwrap_or(me.created_at)), ws: None, extra: vec![] })
        }
        // ---- per-member channel / DM preferences (star, mute)
        "prefs.get" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String }
            let a: A = args(a)?;
            let Some(me) = c.member_of(&a.workspace_id).await? else { return q(json!({})) };
            let rows: Vec<(String, bool, bool, Option<i64>)> = sqlx::query_as(
                "SELECT target_id, starred, muted, starred_at FROM conversation_prefs WHERE member_id = $1",
            ).bind(&me.id).fetch_all(c.db).await?;
            let mut out = serde_json::Map::new();
            for (t, starred, muted, at) in rows {
                if starred || muted {
                    out.insert(t, json!({ "starred": starred, "muted": muted, "starredAt": at }));
                }
            }
            q(Value::Object(out))
        }
        "prefs.set" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String, channel_id: Option<String>, conversation_id: Option<String>, starred: Option<bool>, muted: Option<bool> }
            let a: A = args(a)?;
            let me = c.require_member(&a.workspace_id).await?;
            let target = match (&a.channel_id, &a.conversation_id) {
                (Some(ch), _) => match c.channel(ch).await? {
                    Some(row) if row.workspace_id == a.workspace_id && c.can_see_channel(&row, &me).await? => ch.clone(),
                    _ => return Err(forbidden()),
                },
                (None, Some(cv)) => {
                    if !c.conversation(cv).await?.is_some_and(|x| x.member_one_id == me.id || x.member_two_id == me.id) {
                        return Err(forbidden());
                    }
                    cv.clone()
                }
                _ => return Err(bad("channelId or conversationId required")),
            };
            sqlx::query(
                r#"INSERT INTO conversation_prefs (member_id, target_id, starred, muted, starred_at)
                   VALUES ($1, $2, coalesce($3, FALSE), coalesce($4, FALSE), CASE WHEN $3 THEN $5 END)
                   ON CONFLICT (member_id, target_id) DO UPDATE SET
                     starred = coalesce($3, conversation_prefs.starred),
                     muted = coalesce($4, conversation_prefs.muted),
                     starred_at = CASE WHEN $3 IS NULL THEN conversation_prefs.starred_at WHEN $3 THEN $5 ELSE NULL END"#,
            )
            .bind(&me.id).bind(&target).bind(a.starred).bind(a.muted).bind(now_ms())
            .execute(c.db).await?;
            Ok(Out { scoped: None, notify: None, value: json!(true), ws: Some(String::new()), extra: vec![me.user_id] })
        }
        // ---- custom sidebar sections (per member)
        "sections.get" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String }
            let a: A = args(a)?;
            let Some(me) = c.member_of(&a.workspace_id).await? else { return q(json!({ "sections": [], "items": {} })) };
            let secs: Vec<(String, String)> = sqlx::query_as(
                "SELECT id, name FROM sidebar_sections WHERE member_id = $1 ORDER BY position, created_at",
            ).bind(&me.id).fetch_all(c.db).await?;
            let items: Vec<(String, String)> = sqlx::query_as(
                "SELECT target_id, section_id FROM sidebar_section_items WHERE member_id = $1",
            ).bind(&me.id).fetch_all(c.db).await?;
            q(json!({
                "sections": secs.into_iter().map(|(id, name)| json!({ "id": id, "name": name })).collect::<Vec<_>>(),
                "items": items.into_iter().collect::<HashMap<String, String>>(),
            }))
        }
        "sections.create" | "sections.rename" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String, id: Option<String>, name: String }
            let a: A = args(a)?;
            let me = c.require_member(&a.workspace_id).await?;
            let nm = a.name.trim();
            if nm.is_empty() || nm.chars().count() > 80 {
                return Err(bad("Section names need 1-80 characters"));
            }
            let id = if name == "sections.create" {
                let count: i64 = sqlx::query_scalar("SELECT count(*) FROM sidebar_sections WHERE member_id = $1")
                    .bind(&me.id).fetch_one(c.db).await?;
                if count >= 50 {
                    return Err(bad("You can have at most 50 sections"));
                }
                let id = new_id();
                sqlx::query("INSERT INTO sidebar_sections (id, member_id, name, position, created_at) VALUES ($1,$2,$3,$4,$5)")
                    .bind(&id).bind(&me.id).bind(nm).bind(count).bind(now_ms()).execute(c.db).await?;
                id
            } else {
                let Some(id) = a.id else { return Err(bad("id required")) };
                let res = sqlx::query("UPDATE sidebar_sections SET name = $3 WHERE id = $1 AND member_id = $2")
                    .bind(&id).bind(&me.id).bind(nm).execute(c.db).await?;
                if res.rows_affected() == 0 { return Err(forbidden()) }
                id
            };
            Ok(Out { scoped: None, notify: None, value: json!(id), ws: Some(String::new()), extra: vec![me.user_id] })
        }
        "sections.remove" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String, id: String }
            let a: A = args(a)?;
            let me = c.require_member(&a.workspace_id).await?;
            // its channels / DMs go back to the default sections (items cascade)
            sqlx::query("DELETE FROM sidebar_sections WHERE id = $1 AND member_id = $2").bind(&a.id).bind(&me.id).execute(c.db).await?;
            Ok(Out { scoped: None, notify: None, value: json!(true), ws: Some(String::new()), extra: vec![me.user_id] })
        }
        "sections.move" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String, target_id: String, section_id: Option<String> }
            let a: A = args(a)?;
            let me = c.require_member(&a.workspace_id).await?;
            match &a.section_id {
                Some(sid) => {
                    let mine: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM sidebar_sections WHERE id = $1 AND member_id = $2)")
                        .bind(sid).bind(&me.id).fetch_one(c.db).await?;
                    if !mine { return Err(forbidden()) }
                    sqlx::query(
                        "INSERT INTO sidebar_section_items (member_id, target_id, section_id) VALUES ($1,$2,$3)
                         ON CONFLICT (member_id, target_id) DO UPDATE SET section_id = EXCLUDED.section_id",
                    ).bind(&me.id).bind(&a.target_id).bind(sid).execute(c.db).await?;
                }
                None => {
                    sqlx::query("DELETE FROM sidebar_section_items WHERE member_id = $1 AND target_id = $2")
                        .bind(&me.id).bind(&a.target_id).execute(c.db).await?;
                }
            }
            Ok(Out { scoped: None, notify: None, value: json!(true), ws: Some(String::new()), extra: vec![me.user_id] })
        }
        "unread.markAllRead" => {
            // Slack's Shift+Esc: every channel and DM I'm in is read now
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String }
            let a: A = args(a)?;
            let me = c.require_member(&a.workspace_id).await?;
            sqlx::query(
                r#"INSERT INTO read_state (member_id, target_id, last_read_at)
                   SELECT $2, t.id, $3 FROM (
                     SELECT ch.id FROM channels ch
                       JOIN channel_members cm ON cm.channel_id = ch.id AND cm.member_id = $2
                       WHERE ch.workspace_id = $1
                     UNION ALL
                     SELECT id FROM conversations WHERE workspace_id = $1 AND $2 IN (member_one_id, member_two_id)) t
                   ON CONFLICT (member_id, target_id) DO UPDATE SET last_read_at = GREATEST(read_state.last_read_at, EXCLUDED.last_read_at)"#,
            )
            .bind(&a.workspace_id).bind(&me.id).bind(now_ms())
            .execute(c.db).await?;
            Ok(Out { scoped: None, notify: None, value: json!(true), ws: Some(String::new()), extra: vec![me.user_id] })
        }
        "unread.markUnread" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { message_id: String }
            let a: A = args(a)?;
            let Some(msg) = c.message(&a.message_id).await? else { return Err(ApiError::NotFound("Message not found".into())) };
            let me = c.require_member(&msg.workspace_id).await?;
            if !c.can_read(&msg, &me).await? {
                return Err(forbidden());
            }
            // thread replies mark their root's conversation unread from the root on
            let top = match &msg.parent_message_id {
                Some(p) => c.message(p).await?.unwrap_or(msg),
                None => msg,
            };
            let Some(target) = top.channel_id.clone().or(top.conversation_id.clone()) else { return Err(bad("Nothing to mark")) };
            sqlx::query(
                r#"INSERT INTO read_state (member_id, target_id, last_read_at) VALUES ($1,$2,$3)
                   ON CONFLICT (member_id, target_id) DO UPDATE SET last_read_at = EXCLUDED.last_read_at"#,
            )
            .bind(&me.id).bind(&target).bind(top.created_at - 1)
            .execute(c.db).await?;
            Ok(Out { scoped: None, notify: None, value: json!(target), ws: Some(String::new()), extra: vec![me.user_id] })
        }

        // ---- presence
        "presence.get" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String }
            let a: A = args(a)?;
            if c.member_of(&a.workspace_id).await?.is_none() {
                return q(json!([]));
            }
            let ids: Vec<String> = sqlx::query_scalar(
                r#"SELECT DISTINCT m.id FROM members m JOIN presence p ON p.user_id = m.user_id
                   WHERE m.workspace_id = $1 AND p.last_seen > $2 AND NOT m.away"#,
            )
            .bind(&a.workspace_id).bind(now_ms() - crate::realtime::ONLINE_WINDOW_MS)
            .fetch_all(c.db).await?;
            q(ids)
        }

        // ---- search
        "search.messages" => {
            // Slack search modifiers: in:#channel  from:@name|me  has:file|link|pin
            // before:YYYY-MM-DD  after:YYYY-MM-DD  on:YYYY-MM-DD  (+ plain words)
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String, query: String, tz_offset: Option<i64> }
            let a: A = args(a)?;
            let me = c.require_member(&a.workspace_id).await?;
            // browser's Date.getTimezoneOffset(): minutes to add to local time to get UTC
            let tz = a.tz_offset.unwrap_or(0).clamp(-14 * 60, 14 * 60) * 60_000;
            let day = |s: &str| parse_ymd(s).map(|d| d + tz);
            let (mut words, mut in_ch, mut from, mut has_file, mut has_link, mut has_pin) =
                (vec![], None::<String>, None::<String>, false, false, false);
            let (mut before, mut after) = (None::<i64>, None::<i64>);
            for tok in a.query.split_whitespace() {
                let lower = tok.to_lowercase();
                if let Some(v) = lower.strip_prefix("in:") {
                    in_ch = Some(v.trim_start_matches('#').to_string());
                } else if let Some(v) = lower.strip_prefix("from:") {
                    from = Some(v.trim_start_matches('@').to_string());
                } else if let Some(v) = lower.strip_prefix("has:") {
                    match v {
                        "file" | "files" | "image" => has_file = true,
                        "link" | "links" => has_link = true,
                        "pin" | "pins" => has_pin = true,
                        _ => words.push(lower),
                    }
                } else if let Some(d) = lower.strip_prefix("before:").and_then(day) {
                    before = Some(d);
                } else if let Some(d) = lower.strip_prefix("after:").and_then(day) {
                    after = Some(d + 86_400_000);
                } else if let Some(d) = lower.strip_prefix("on:").and_then(day) {
                    after = Some(d);
                    before = Some(d + 86_400_000);
                } else {
                    words.push(lower);
                }
            }
            let term = words.join(" ");
            let filtered = in_ch.is_some() || from.is_some() || has_file || has_link || has_pin || before.is_some() || after.is_some();
            if term.chars().count() < 2 && !filtered {
                return q(json!([]));
            }
            let like = if term.is_empty() {
                String::new()
            } else {
                format!("%{}%", term.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_"))
            };
            let from_me = from.as_deref() == Some("me");
            // OpenSearch (when configured) proposes candidate ids for the words;
            // the query below still applies every filter and the access rules
            let hits = if term.is_empty() {
                None
            } else {
                crate::search::query(c.db, &crate::search::Query {
                    workspace_id: &a.workspace_id, member_id: &me.id, term: &term, in_channel: in_ch.as_deref(),
                    from: from.as_deref(), from_me, before, after,
                })
                .await
            };
            let (like, candidates) = match &hits {
                Some(h) => (String::new(), Some(h.ids.clone())),
                None => (like, None),
            };
            let rows: Vec<MessageRow> = sqlx::query_as(&format!(
                r#"SELECT {} FROM messages m
                   LEFT JOIN messages root ON root.id = m.parent_message_id
                   LEFT JOIN conversations cv ON cv.id = coalesce(m.conversation_id, root.conversation_id)
                   LEFT JOIN channels ch ON ch.id = coalesce(m.channel_id, root.channel_id)
                   WHERE m.workspace_id = $1 AND ($2 = '' OR lower(m.text) LIKE $2)
                     AND (cv.id IS NULL OR $3 IN (cv.member_one_id, cv.member_two_id))
                     AND (ch.id IS NULL OR {})
                     AND ($4::text IS NULL OR lower(ch.name) = $4)
                     AND ($5::text IS NULL OR EXISTS (
                           SELECT 1 FROM members fm JOIN users fu ON fu.id = fm.user_id
                           WHERE fm.id = m.member_id AND (lower(coalesce(fu.name, '')) LIKE $5 || '%'
                             OR lower(coalesce(fu.name, '')) LIKE '% ' || $5 || '%' OR lower(fu.email) LIKE $5 || '%')))
                     AND (NOT $6 OR m.member_id = $3)
                     AND (NOT $7 OR m.image IS NOT NULL)
                     AND (NOT $8 OR m.text ~* '(https?://|www\.)')
                     AND (NOT $9 OR EXISTS (SELECT 1 FROM pins p WHERE p.message_id = m.id))
                     AND ($10::bigint IS NULL OR m.created_at < $10)
                     AND ($11::bigint IS NULL OR m.created_at >= $11)
                     AND ($12::text[] IS NULL OR m.id = ANY($12))
                   ORDER BY m.created_at DESC LIMIT 50"#,
                msg_cols("m"),
                visible_channel_sql("$3")
            ))
            .bind(&a.workspace_id).bind(&like).bind(&me.id)
            .bind(&in_ch)
            .bind(if from_me { None } else { from.clone() })
            .bind(from_me).bind(has_file).bind(has_link).bind(has_pin).bind(before).bind(after)
            .bind(&candidates)
            .fetch_all(c.db).await?;
            let places = c.places(&rows, &me).await?;
            let mut out = vec![];
            for pm in c.populate(rows).await? {
                let id = pm["_id"].as_str().unwrap_or_default().to_string();
                let mut item = json!({ "message": pm, "location": places.get(&id).map(|p| &p.1) });
                if let Some(hl) = hits.as_ref().and_then(|h| h.highlights.get(&id)) {
                    item["highlights"] = json!(hl); // HTML-escaped, <mark> around matches
                }
                out.push(item);
            }
            q(out)
        }

        // "Drafts & Sent" → Sent: what you posted recently
        "messages.sent" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String }
            let a: A = args(a)?;
            let me = c.require_member(&a.workspace_id).await?;
            let rows: Vec<MessageRow> = sqlx::query_as(&format!(
                "SELECT {MSG_COLS} FROM messages WHERE member_id = $1 ORDER BY created_at DESC LIMIT 100"
            ))
            .bind(&me.id)
            .fetch_all(c.db)
            .await?;
            let places = c.places(&rows, &me).await?;
            let out: Vec<Value> = c
                .populate(rows)
                .await?
                .into_iter()
                .map(|pm| {
                    let loc = pm["_id"].as_str().and_then(|id| places.get(id)).map(|p| p.1.clone());
                    json!({ "message": pm, "location": loc })
                })
                .collect();
            q(out)
        }
        // ---- scheduled messages (Slack "Schedule message")
        "scheduled.create" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A {
                workspace_id: String,
                body: String,
                image: Option<String>,
                channel_id: Option<String>,
                conversation_id: Option<String>,
                parent_message_id: Option<String>,
                send_at: i64,
            }
            let a: A = args(a)?;
            let me = c.require_member(&a.workspace_id).await?;
            valid_body(&a.body)?;
            let now = now_ms();
            if a.send_at < now + 30_000 || a.send_at > now + 120 * 24 * 3600 * 1000 {
                return Err(bad("Pick a time between 1 minute and 120 days from now"));
            }
            let conversation_id = c
                .check_post_target(&me, &a.channel_id, &a.conversation_id, &a.parent_message_id, &a.image)
                .await?;
            if crate::perms::mentions_everyone(&delta_text(&a.body))
                && c.channel_denies(&me, a.channel_id.as_deref(), a.parent_message_id.as_deref(), "mention_channel").await?
            {
                return Err(bad("@channel and @here are turned off in this channel"));
            }
            let id = new_id();
            sqlx::query(
                "INSERT INTO scheduled_messages (id, created_at, workspace_id, member_id, user_id, body, image, channel_id, conversation_id, parent_message_id, send_at)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
            )
            .bind(&id).bind(now).bind(&a.workspace_id).bind(&me.id).bind(&me.user_id).bind(&a.body).bind(&a.image)
            .bind(&a.channel_id).bind(&conversation_id).bind(&a.parent_message_id).bind(a.send_at)
            .execute(c.db).await?;
            for_users(&id, &a.workspace_id, vec![me.user_id], &["scheduled.list"])
        }
        "scheduled.list" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String }
            let a: A = args(a)?;
            let me = c.require_member(&a.workspace_id).await?;
            #[derive(FromRow)]
            struct SchedRow {
                id: String,
                body: String,
                image: Option<String>,
                channel_id: Option<String>,
                conversation_id: Option<String>,
                parent_message_id: Option<String>,
                send_at: i64,
                error: Option<String>,
                channel_name: Option<String>,
                other_member: Option<String>,
                other_name: Option<String>,
            }
            let rows: Vec<SchedRow> = sqlx::query_as(
                r#"SELECT s.id, s.body, s.image, s.channel_id, s.conversation_id, s.parent_message_id, s.send_at, s.error,
                          ch.name channel_name,
                          CASE WHEN cv.member_one_id = s.member_id THEN cv.member_two_id ELSE cv.member_one_id END other_member,
                          u.name other_name
                   FROM scheduled_messages s
                   LEFT JOIN channels ch ON ch.id = s.channel_id
                   LEFT JOIN conversations cv ON cv.id = s.conversation_id
                   LEFT JOIN members om ON om.id = CASE WHEN cv.member_one_id = s.member_id THEN cv.member_two_id ELSE cv.member_one_id END
                   LEFT JOIN users u ON u.id = om.user_id
                   WHERE s.member_id = $1 ORDER BY s.send_at"#,
            )
            .bind(&me.id).fetch_all(c.db).await?;
            q(rows
                .into_iter()
                .map(|r| {
                    json!({
                        "_id": r.id, "body": r.body, "hasFile": r.image.is_some(), "channelId": r.channel_id,
                        "conversationId": r.conversation_id, "parentMessageId": r.parent_message_id, "sendAt": r.send_at, "error": r.error,
                        "channelName": r.channel_name, "memberId": r.other_member, "memberName": r.other_name,
                    })
                })
                .collect::<Vec<_>>())
        }
        "scheduled.remove" | "scheduled.sendNow" | "scheduled.reschedule" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { id: String, send_at: Option<i64>, body: Option<String> }
            let a: A = args(a)?;
            let uid = c.user()?.to_string();
            let ws: Option<String> = sqlx::query_scalar("SELECT workspace_id FROM scheduled_messages WHERE id = $1 AND user_id = $2")
                .bind(&a.id).bind(&uid).fetch_optional(c.db).await?;
            let Some(ws) = ws else { return Err(ApiError::NotFound("Scheduled message not found".into())) };
            match name {
                "scheduled.remove" => {
                    sqlx::query("DELETE FROM scheduled_messages WHERE id = $1").bind(&a.id).execute(c.db).await?;
                }
                "scheduled.sendNow" => {
                    sqlx::query("UPDATE scheduled_messages SET send_at = 0, error = NULL WHERE id = $1").bind(&a.id).execute(c.db).await?;
                    c.st.scheduler_kick.notify_one();
                }
                _ => {
                    let now = now_ms();
                    if a.send_at.is_some_and(|t| t < now + 30_000 || t > now + 120 * 24 * 3600 * 1000) {
                        return Err(bad("Pick a time between 1 minute and 120 days from now"));
                    }
                    if let Some(b) = &a.body {
                        valid_body(b)?;
                    }
                    // a new time gives a message that failed another try
                    sqlx::query(
                        "UPDATE scheduled_messages SET send_at = coalesce($2, send_at), body = coalesce($3, body),
                                error = CASE WHEN $2::bigint IS NULL THEN error END WHERE id = $1",
                    )
                    .bind(&a.id).bind(a.send_at).bind(&a.body).execute(c.db).await?;
                }
            }
            for_users(&a.id, &ws, vec![uid], &["scheduled.list"])
        }

        // ---- reminders (/remind, "Remind me about this")
        "reminders.create" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String, text: Option<String>, remind_at: i64, message_id: Option<String> }
            let a: A = args(a)?;
            let me = c.require_member(&a.workspace_id).await?;
            let now = now_ms();
            if a.remind_at < now + 5_000 || a.remind_at > now + 366 * 24 * 3600 * 1000 {
                return Err(bad("Pick a time between now and one year from now"));
            }
            let mut text = a.text.unwrap_or_default().trim().to_string();
            if let Some(mid) = &a.message_id {
                let Some(msg) = c.message(mid).await? else { return Err(bad("Message not found")) };
                if msg.workspace_id != a.workspace_id || !c.can_read(&msg, &me).await? {
                    return Err(forbidden());
                }
                if text.is_empty() {
                    text = delta_text(&msg.body).chars().take(200).collect();
                }
            }
            if text.is_empty() || text.chars().count() > 500 {
                return Err(bad("Reminder text must be 1-500 characters"));
            }
            let id = new_id();
            sqlx::query(
                "INSERT INTO reminders (id, created_at, workspace_id, member_id, user_id, text, remind_at, message_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
            )
            .bind(&id).bind(now).bind(&a.workspace_id).bind(&me.id).bind(&me.user_id).bind(&text).bind(a.remind_at).bind(&a.message_id)
            .execute(c.db).await?;
            for_users(&id, &a.workspace_id, vec![me.user_id], &["reminders.list"])
        }
        "reminders.list" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String }
            let a: A = args(a)?;
            let me = c.require_member(&a.workspace_id).await?;
            #[derive(FromRow)]
            struct ReminderRow {
                id: String,
                text: String,
                remind_at: i64,
                message_id: Option<String>,
                fired: bool,
                completed: bool,
                channel_id: Option<String>,
                conversation_id: Option<String>,
                parent_message_id: Option<String>,
                other_member: Option<String>,
            }
            let rows: Vec<ReminderRow> = sqlx::query_as(
                r#"SELECT r.id, r.text, r.remind_at, r.message_id, r.fired, r.completed, m.channel_id, m.conversation_id, m.parent_message_id,
                          CASE WHEN cv.member_one_id = r.member_id THEN cv.member_two_id ELSE cv.member_one_id END other_member
                   FROM reminders r LEFT JOIN messages m ON m.id = r.message_id
                   LEFT JOIN conversations cv ON cv.id = m.conversation_id
                   WHERE r.member_id = $1 ORDER BY r.completed, r.remind_at"#,
            )
            .bind(&me.id).fetch_all(c.db).await?;
            q(rows
                .into_iter()
                .map(|r| {
                    json!({
                        "_id": r.id, "text": r.text, "remindAt": r.remind_at, "messageId": r.message_id, "fired": r.fired,
                        "completed": r.completed, "channelId": r.channel_id, "conversationId": r.conversation_id,
                        "parentMessageId": r.parent_message_id, "memberId": r.other_member,
                    })
                })
                .collect::<Vec<_>>())
        }
        "reminders.remove" | "reminders.complete" | "reminders.snooze" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { id: String, remind_at: Option<i64>, completed: Option<bool> }
            let a: A = args(a)?;
            let uid = c.user()?.to_string();
            let ws: Option<String> = sqlx::query_scalar("SELECT workspace_id FROM reminders WHERE id = $1 AND user_id = $2")
                .bind(&a.id).bind(&uid).fetch_optional(c.db).await?;
            let Some(ws) = ws else { return Err(ApiError::NotFound("Reminder not found".into())) };
            match name {
                "reminders.remove" => {
                    sqlx::query("DELETE FROM reminders WHERE id = $1").bind(&a.id).execute(c.db).await?;
                }
                "reminders.complete" => {
                    sqlx::query("UPDATE reminders SET completed = $2 WHERE id = $1")
                        .bind(&a.id).bind(a.completed.unwrap_or(true)).execute(c.db).await?;
                }
                _ => {
                    let t = a.remind_at.ok_or_else(|| bad("remindAt required"))?;
                    if t < now_ms() + 5_000 {
                        return Err(bad("Pick a time in the future"));
                    }
                    sqlx::query("UPDATE reminders SET remind_at = $2, fired = FALSE, completed = FALSE WHERE id = $1")
                        .bind(&a.id).bind(t).execute(c.db).await?;
                }
            }
            for_users(&a.id, &ws, vec![uid], &["reminders.list"])
        }
        // roles & permissions, terms of service, announcement banner
        n if governance::handles(n) => governance::dispatch(c, n, a).await,
        // compliance exports (compliance.rs): admins only
        "compliance.list" | "compliance.run" => {
            let ws = a["workspaceId"].as_str().ok_or_else(|| bad("workspaceId required"))?.to_string();
            let me = c.require(&ws, Perm::ExportData).await?;
            let v = crate::compliance::rpc(c.st, &me.user_id, name, a).await?;
            if name == "compliance.run" { m(v, &ws) } else { q(v) }
        }
        // huddle recording (recording.rs): participants start/stop, admins set the policy
        "huddles.recording" | "huddles.record_start" | "huddles.record_stop" => {
            let ws = a["workspaceId"].as_str().ok_or_else(|| bad("workspaceId required"))?.to_string();
            let me = c.require_member(&ws).await?;
            let v = crate::recording::rpc(c.st, &me.id, &ws, name).await?;
            if name == "huddles.recording" { q(v) } else { for_workspace(v, &ws, crate::realtime::HUDDLE_QUERIES) }
        }
        "admin.huddleRecording" | "admin.setHuddleRecording" => {
            let ws = a["workspaceId"].as_str().ok_or_else(|| bad("workspaceId required"))?.to_string();
            if name == "admin.setHuddleRecording" {
                c.require(&ws, Perm::ManageSecurity).await?;
            } else {
                c.require_member(&ws).await?;
            }
            let v = crate::recording::admin_rpc(c.st, &ws, name, &a).await?;
            if name == "admin.setHuddleRecording" { m(v, &ws) } else { q(v) }
        }
        // ---- admin: AD / LDAP group sync (ldap.rs)
        n if n.starts_with("ldap.") => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String }
            let ws = args::<A>(a.clone())?.workspace_id;
            let me = c.require(&ws, Perm::ManageMembers).await?;
            let (value, changed) = crate::ldap::admin_rpc(c.st, &me.user_id, &ws, n, a).await?;
            if changed { m(value, &ws) } else { q(value) }
        }
        _ => Err(ApiError::NotFound(format!("Unknown function {name}"))),
    }
}

/// "2026-12-03" → midnight UTC of that day, in ms.
fn parse_ymd(s: &str) -> Option<i64> {
    let mut it = s.split('-');
    let (y, m, d): (i64, i64, i64) = (it.next()?.parse().ok()?, it.next()?.parse().ok()?, it.next()?.parse().ok()?);
    if it.next().is_some() || !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    // days from civil (Howard Hinnant)
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some((era * 146_097 + doe - 719_468) * 86_400_000)
}

/// Slack channel names: lowercase, no spaces, letters/numbers/-/_ , max 80.
fn channel_name(raw: &str) -> ApiResult<String> {
    let name = raw.trim().trim_start_matches('#').split_whitespace().collect::<Vec<_>>().join("-").to_lowercase();
    if name.is_empty() || name.chars().count() > 80 {
        return Err(bad("Channel names must be 1-80 characters"));
    }
    if !name.chars().all(|ch| ch.is_alphanumeric() || ch == '-' || ch == '_') {
        return Err(bad("Channel names can only contain letters, numbers, hyphens and underscores"));
    }
    Ok(name)
}

/// Message bodies are Quill deltas: JSON `{ "ops": [...] }`, max 40 KB.
fn valid_body(body: &str) -> ApiResult<()> {
    if body.len() > 40_000 {
        return Err(bad("Message too long"));
    }
    let v: Value = serde_json::from_str(body).map_err(|_| bad("Invalid message body"))?;
    if !v["ops"].is_array() {
        return Err(bad("Invalid message body"));
    }
    Ok(())
}

/// Returns the read time now stored (None: the member is gone).
async fn mark_read(db: &PgPool, member_id: &str, target: &str) -> ApiResult<Option<i64>> {
    // The member can be removed while their client still marks something read
    // (left the workspace, guest removed): then there is nothing to record.
    let res = sqlx::query_scalar::<_, i64>(
        r#"INSERT INTO read_state (member_id, target_id, last_read_at)
           SELECT $1, $2, $3 WHERE EXISTS (SELECT 1 FROM members WHERE id = $1)
           ON CONFLICT (member_id, target_id) DO UPDATE SET last_read_at = GREATEST(read_state.last_read_at, EXCLUDED.last_read_at)
           RETURNING last_read_at"#,
    )
    .bind(member_id).bind(target).bind(now_ms())
    .fetch_optional(db).await;
    match res {
        Ok(at) => Ok(at),
        // removed between the check and the insert (foreign key violation)
        Err(sqlx::Error::Database(e)) if e.code().as_deref() == Some("23503") => Ok(None),
        Err(e) => Err(e.into()),
    }
}

/// Tell the member's own clients they read `target` up to `at`: delta
/// clients update their cached unread.get, the others refetch it.
async fn publish_read(st: &AppState, ws: &str, user: &str, target: &str, at: Option<i64>) {
    let legacy = json!({ "type": "invalidate", "only": ["unread.get", "unread.messages"] });
    let users = [user.to_string()];
    match at {
        Some(at) => {
            let delta = json!({
                "type": "invalidate", "workspaceId": ws, "only": ["unread.messages"],
                "delta": [crate::realtime::Delta::Read { target: target.to_string(), at }],
            });
            st.hub.publish_direct_delta(&st.db, &users, legacy, delta).await
        }
        None => st.hub.publish_direct(&st.db, &users, legacy).await,
    }
}

/// Channels with more people than this don't ring; they get a notification.
const RING_MAX: usize = 25;

async fn ring_huddle(c: &Ctx<'_>, me: &str, hid: &str, ws: &str, channel: Option<&str>, conv: Option<&str>) -> ApiResult<()> {
    let caller = c.user_of_member(me).await?;
    let name = caller.as_ref().and_then(|u| u.name.clone()).unwrap_or_default();
    let image = caller.as_ref().and_then(|u| u.image.clone());
    // everyone to call, except the caller (and deactivated accounts)
    let (callees, channel_name): (Vec<String>, Option<String>) = if let Some(cv) = conv {
        let Some(row) = c.conversation(cv).await? else { return Ok(()) };
        let other = if row.member_one_id == me { row.member_two_id } else { row.member_one_id };
        let users: Vec<String> = sqlx::query_scalar(
            "SELECT u.id FROM members m JOIN users u ON u.id = m.user_id WHERE m.id = $1 AND m.id <> $2 AND u.deactivated_at IS NULL",
        )
        .bind(&other).bind(me).fetch_all(c.db).await?;
        (users, None)
    } else if let Some(ch) = channel {
        let users: Vec<String> = sqlx::query_scalar(
            "SELECT u.id FROM channel_members cm JOIN members m ON m.id = cm.member_id JOIN users u ON u.id = m.user_id
              WHERE cm.channel_id = $1 AND m.id <> $2 AND u.deactivated_at IS NULL",
        )
        .bind(ch).bind(me).fetch_all(c.db).await?;
        let cname: Option<String> = sqlx::query_scalar("SELECT name FROM channels WHERE id = $1").bind(ch).fetch_optional(c.db).await?;
        (users, cname)
    } else {
        return Ok(());
    };
    if callees.is_empty() {
        return Ok(());
    }
    if channel.is_some() && callees.len() > RING_MAX {
        let label = channel_name.unwrap_or_default();
        let url = format!("/workspace/{ws}/channel/{}", channel.unwrap_or_default());
        let note = json!({ "type": "notify", "title": format!("Huddle started in #{label}"),
                           "body": format!("{name} started a huddle"), "url": url });
        c.st.hub.publish_direct(c.db, &callees, note).await;
        return Ok(());
    }
    let ring = json!({
        "type": "ring", "huddleId": hid, "workspaceId": ws, "conversationId": conv, "channelId": channel,
        "channelName": channel_name, "memberId": me, "name": name, "image": image,
    });
    c.st.hub.publish_direct(c.db, &callees, ring).await;
    Ok(())
}

/// Who can end a huddle for everyone in it: either side of a DM; in a channel
/// whoever has been in it longest (the starter, until they leave) or an admin.
fn may_end_huddle(me: &MemberRow, dm: bool, people: &[String]) -> bool {
    people.contains(&me.id) && (dm || me.role == "admin" || people.first() == Some(&me.id))
}

async fn huddle_policy(db: impl sqlx::PgExecutor<'_>, ws: &str) -> ApiResult<livekit::Policy> {
    Ok(sqlx::query_as("SELECT huddle_audio AS audio, huddle_video AS video FROM workspaces WHERE id = $1").bind(ws).fetch_one(db).await?)
}

async fn leave_huddles(tx: &mut sqlx::Transaction<'_, sqlx::Postgres>, member_id: &str) -> ApiResult<()> {
    crate::realtime::lock_huddles(tx).await?;
    sqlx::query("DELETE FROM huddle_participants WHERE member_id = $1").bind(member_id).execute(&mut **tx).await?;
    sqlx::query("DELETE FROM huddles h WHERE NOT EXISTS (SELECT 1 FROM huddle_participants p WHERE p.huddle_id = h.id)")
        .execute(&mut **tx).await?;
    Ok(())
}

// ---- background: scheduled messages + reminders ---------------------------------

/// Run an RPC as `uid` (what the HTTP endpoint does, minus the request).
async fn run_as(st: &AppState, uid: &str, name: &str, args: Value) -> ApiResult<Value> {
    let ctx = Ctx { db: &st.db, st, uid: Some(uid.to_string()), ip: None };
    let out = dispatch(&ctx, name, args.clone()).await?;
    if let Some(ws) = &out.ws {
        audit_at(&st.db, Some(uid), name, args, Some(ws.as_str()).filter(|w| !w.is_empty()), None).await;
        publish_out(st, ws, out.scoped, &out.extra, out.notify).await;
    }
    Ok(out.value)
}

async fn on_hold(db: &PgPool, member_id: &str) -> ApiResult<bool> {
    Ok(sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM legal_holds WHERE member_id = $1 AND released_at IS NULL)")
        .bind(member_id)
        .fetch_one(db)
        .await?)
}

/// Delete what the workspace's retention policy says is too old, except
/// anything written by people on legal hold (and threads they replied in).
/// Returns how many messages were removed.
async fn apply_retention(db: &PgPool, ws: &str) -> ApiResult<u64> {
    let (days, dm_days): (Option<i32>, Option<i32>) =
        sqlx::query_as("SELECT retention_days, dm_retention_days FROM workspaces WHERE id = $1")
            .bind(ws).fetch_one(db).await?;
    let now = now_ms();
    let cutoff = |d: Option<i32>| d.map(|d| now - d as i64 * 24 * 3600 * 1000);
    const HELD: &str = "(SELECT member_id FROM legal_holds WHERE workspace_id = $1 AND released_at IS NULL)";
    let mut deleted = 0;
    for (cut, kind) in [(cutoff(days), "channel_id"), (cutoff(dm_days), "conversation_id")] {
        let Some(cut) = cut else { continue };
        // retention is local policy: purged messages are not federated as deletes
        let mut tx = db.begin().await?;
        sqlx::query("SELECT set_config('openping.fed_skip', 'on', true)").execute(&mut *tx).await?;
        let r = sqlx::query(&format!(
            "DELETE FROM messages m
              WHERE m.workspace_id = $1 AND m.{kind} IS NOT NULL AND m.created_at < $2
                AND m.member_id NOT IN {HELD}
                AND NOT EXISTS (SELECT 1 FROM messages r WHERE r.parent_message_id = m.id AND r.member_id IN {HELD})"
        ))
        .bind(ws).bind(cut).execute(&mut *tx).await?;
        tx.commit().await?;
        deleted += r.rows_affected();
    }
    // edit/delete history follows the shorter policy, except for people on hold
    if let Some(cut) = [cutoff(days), cutoff(dm_days)].into_iter().flatten().max() {
        sqlx::query(
            "DELETE FROM message_edits e WHERE e.workspace_id = $1 AND e.edited_at < $2
               AND e.edited_by NOT IN (SELECT m.user_id FROM legal_holds h JOIN members m ON m.id = h.member_id
                                        WHERE h.workspace_id = $1 AND h.released_at IS NULL)",
        )
        .bind(ws).bind(cut).execute(db).await?;
    }
    Ok(deleted)
}

/// Applies retention policies once an hour.
/// One node of a cluster runs it (others re-check leadership every minute).
pub fn spawn_retention(st: AppState) {
    tokio::spawn(async move {
        loop {
            if !crate::cluster::is_leader("retention").await {
                tokio::time::sleep(std::time::Duration::from_secs(60)).await;
                continue;
            }
            let wss: Result<Vec<String>, _> = sqlx::query_scalar(
                "SELECT id FROM workspaces WHERE retention_days IS NOT NULL OR dm_retention_days IS NOT NULL",
            )
            .fetch_all(&st.db)
            .await;
            for ws in wss.unwrap_or_default() {
                match apply_retention(&st.db, &ws).await {
                    Ok(n) if n > 0 => {
                        audit(&st.db, None, "retention.applied", json!({ "workspaceId": ws, "deleted": n })).await;
                        st.hub.publish(&st.db, &ws, &[], None).await;
                    }
                    Ok(_) => {}
                    Err(e) => tracing::error!("retention failed for {ws}: {e}"),
                }
            }
            tokio::time::sleep(std::time::Duration::from_secs(3600)).await;
        }
    });
}

/// Sends scheduled messages and fires reminders when they are due.
pub fn spawn_scheduler(st: AppState) {
    tokio::spawn(async move {
        loop {
            // the timer runs on the cluster leader only; a "Send now" kick runs
            // on the node that got the click (claims use SKIP LOCKED, so two
            // nodes ticking at once never send a message twice)
            let kicked = tokio::select! {
                _ = tokio::time::sleep(std::time::Duration::from_secs(5)) => false,
                _ = st.scheduler_kick.notified() => true,
            };
            if !kicked && !crate::cluster::is_leader("scheduler").await {
                continue;
            }
            if let Err(e) = scheduler_tick(&st).await {
                tracing::error!("scheduler tick failed: {e}");
            }
        }
    });
}

/// Page that shows a message in its thread, as `user_id` sees it.
async fn message_link(db: &PgPool, ws: &str, user_id: &str, message_id: &str) -> Result<Option<String>, sqlx::Error> {
    type Place = (Option<String>, Option<String>, Option<String>);
    // a reply only names its thread: the channel / DM is on the first message
    let place: Option<Place> = sqlx::query_as(
        "SELECT coalesce(m.channel_id, p.channel_id), coalesce(m.conversation_id, p.conversation_id), m.parent_message_id
           FROM messages m LEFT JOIN messages p ON p.id = m.parent_message_id WHERE m.id = $1",
    )
    .bind(message_id)
    .fetch_optional(db)
    .await?;
    let Some((channel, conversation, parent)) = place else { return Ok(None) };
    let root = parent.as_deref().unwrap_or(message_id);
    if let Some(ch) = channel {
        return Ok(Some(format!("/workspace/{ws}/channel/{ch}?parentMessageId={root}")));
    }
    // DM: open it from the other person's page
    let other: Option<String> = sqlx::query_scalar(
        "SELECT CASE WHEN c.member_one_id = m.id THEN c.member_two_id ELSE c.member_one_id END
         FROM conversations c JOIN members m ON m.user_id = $2 AND m.workspace_id = c.workspace_id WHERE c.id = $1",
    )
    .bind(&conversation)
    .bind(user_id)
    .fetch_optional(db)
    .await?;
    Ok(other.map(|o| format!("/workspace/{ws}/member/{o}?parentMessageId={root}")))
}

async fn scheduler_tick(st: &AppState) -> ApiResult<()> {
    let now = now_ms();
    // claim due messages (DELETE ... RETURNING: each one is sent by one instance only)
    #[derive(FromRow)]
    struct DueRow {
        id: String,
        created_at: i64,
        member_id: String,
        send_at: i64,
        user_id: String,
        workspace_id: String,
        body: String,
        image: Option<String>,
        channel_id: Option<String>,
        conversation_id: Option<String>,
        parent_message_id: Option<String>,
    }
    let due: Vec<DueRow> = sqlx::query_as(
        "DELETE FROM scheduled_messages WHERE id IN
           (SELECT id FROM scheduled_messages WHERE send_at <= $1 AND error IS NULL ORDER BY send_at LIMIT 50 FOR UPDATE SKIP LOCKED)
         RETURNING id, created_at, member_id, send_at, user_id, workspace_id, body, image, channel_id, conversation_id, parent_message_id",
    )
    .bind(now)
    .fetch_all(&st.db)
    .await?;
    for s in due {
        let args = json!({
            "workspaceId": s.workspace_id, "body": s.body, "image": s.image, "channelId": s.channel_id,
            "conversationId": s.conversation_id, "parentMessageId": s.parent_message_id,
        });
        if let Err(e) = run_as(st, &s.user_id, "messages.create", args).await {
            tracing::warn!("scheduled message not sent: {e}");
            // keep what they wrote, with the reason (Drafts & sent > Scheduled)
            let kept = sqlx::query(
                "INSERT INTO scheduled_messages (id, created_at, workspace_id, member_id, user_id, body, image, channel_id, conversation_id, parent_message_id, send_at, error)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)",
            )
            .bind(&s.id).bind(s.created_at).bind(&s.workspace_id).bind(&s.member_id).bind(&s.user_id).bind(&s.body).bind(&s.image)
            .bind(&s.channel_id).bind(&s.conversation_id).bind(&s.parent_message_id)
            .bind(if s.send_at == 0 { now } else { s.send_at }).bind(e.to_string())
            .execute(&st.db).await;
            if let Err(e) = kept {
                tracing::error!("scheduled message {} could not be kept: {e}", s.id);
            }
            st.hub
                .publish_direct(
                    &st.db,
                    std::slice::from_ref(&s.user_id),
                    json!({ "type": "notify", "title": "Scheduled message not sent", "body": e.to_string(),
                            "url": format!("/workspace/{}/drafts?tab=scheduled", s.workspace_id) }),
                )
                .await;
        }
        // sent or not, their list of scheduled messages changed
        st.hub.publish_change(&st.db, &Change::for_users(&s.workspace_id, vec![s.user_id], &["scheduled.list"])).await;
    }

    #[derive(FromRow)]
    struct FiredRow {
        user_id: String,
        workspace_id: String,
        text: String,
        message_id: Option<String>,
    }
    let fired: Vec<FiredRow> = sqlx::query_as(
        "UPDATE reminders SET fired = TRUE WHERE id IN
           (SELECT id FROM reminders WHERE NOT fired AND NOT completed AND remind_at <= $1 LIMIT 100 FOR UPDATE SKIP LOCKED)
         RETURNING user_id, workspace_id, text, message_id",
    )
    .bind(now)
    .fetch_all(&st.db)
    .await?;
    for r in fired {
        // these are claimed already: a failed lookup costs the link, not the reminder
        let link = match &r.message_id {
            Some(mid) => message_link(&st.db, &r.workspace_id, &r.user_id, mid).await.unwrap_or_else(|e| {
                tracing::warn!("reminder link: {e}");
                None
            }),
            None => None,
        };
        let url = link.unwrap_or_else(|| format!("/workspace/{}/later", r.workspace_id));
        st.hub
            .publish_direct(
                &st.db,
                std::slice::from_ref(&r.user_id),
                json!({ "type": "notify", "title": "Reminder", "body": r.text, "url": url }),
            )
            .await;
        st.hub.publish_change(&st.db, &Change::for_users(&r.workspace_id, vec![r.user_id], &["reminders.list"])).await;
    }
    Ok(())
}

#[cfg(test)]
mod search_tests {
    use super::parse_ymd;

    #[test]
    fn ymd() {
        assert_eq!(parse_ymd("1970-01-01"), Some(0));
        assert_eq!(parse_ymd("2026-12-03"), Some(1_796_256_000_000));
        assert_eq!(parse_ymd("2024-02-29"), Some(1_709_164_800_000));
        assert_eq!(parse_ymd("2026-13-01"), None);
        assert_eq!(parse_ymd("today"), None);
    }
}
