//! Workspace governance RPCs: custom roles + permission checks, terms of
//! service, and the announcement banner. A child module of rpc so it can use
//! the request context and row types directly.

use serde::Deserialize;
use serde_json::{json, Value};

use super::{args, bad, m, q, Ctx, MemberRow, Out};
use crate::{
    auth::audit_at,
    error::{ApiError, ApiResult},
    perms::{self, Perm, PermSet},
    util::{new_id, now_ms},
};

/// Built-in role names: custom roles can't take them.
const RESERVED: &[&str] = &["admin", "member", "guest", "workspace admin", "owner"];

impl Ctx<'_> {
    /// Effective permissions of a member (base role + custom roles).
    pub(super) async fn perms(&self, me: &MemberRow) -> ApiResult<PermSet> {
        Ok(perms::load(self.db, &me.id, &me.workspace_id, &me.role).await?)
    }

    pub(super) async fn can(&self, me: &MemberRow, p: Perm) -> ApiResult<bool> {
        Ok(self.perms(me).await?.has(p))
    }

    /// The single permission gate: the caller must be a member of `ws` and hold `p`.
    pub(super) async fn require(&self, ws: &str, p: Perm) -> ApiResult<MemberRow> {
        let me = self.require_member(ws).await?;
        if !self.can(&me, p).await? {
            return Err(no_perm());
        }
        Ok(me)
    }

    /// Like `require`, for actions allowed by any one of several permissions.
    pub(super) async fn require_any(&self, ws: &str, ps: &[Perm]) -> ApiResult<MemberRow> {
        let me = self.require_member(ws).await?;
        let mine = self.perms(&me).await?;
        if !ps.iter().any(|p| mine.has(*p)) {
            return Err(no_perm());
        }
        Ok(me)
    }

    /// Is `action` turned off for `me` by a per-channel override? The channel is
    /// `channel_id`, or the channel of the thread `parent` when only that is known.
    /// People with manage_channels are never restricted.
    pub(super) async fn channel_denies(&self, me: &MemberRow, channel_id: Option<&str>, parent: Option<&str>, action: &str) -> ApiResult<bool> {
        let chid = match (channel_id, parent) {
            (Some(ch), _) => Some(ch.to_string()),
            (None, Some(p)) => self.message(p).await?.and_then(|r| r.channel_id),
            _ => None,
        };
        let Some(chid) = chid else { return Ok(false) };
        let Some(ch) = self.channel(&chid).await? else { return Ok(false) };
        Ok(ch.denied_actions.iter().any(|x| x == action) && !self.can(me, Perm::ManageChannels).await?)
    }

    /// Fails unless the caller holds every permission in `wanted` (no escalation).
    pub(super) async fn require_superset(&self, me: &MemberRow, wanted: PermSet) -> ApiResult<()> {
        if !self.perms(me).await?.contains(wanted) {
            return Err(ApiError::Forbidden("You can't grant or change permissions you don't have yourself".into()));
        }
        Ok(())
    }
}

pub(super) fn no_perm() -> ApiError {
    ApiError::Forbidden("You don't have permission to do that".into())
}

/// After a change inside `tx`: someone must still be able to manage roles.
pub(super) async fn keep_role_manager(tx: &mut sqlx::Transaction<'_, sqlx::Postgres>, ws: &str) -> ApiResult<()> {
    if perms::holders(&mut **tx, ws, Perm::ManageRoles).await? == 0 {
        return Err(bad("At least one person must keep the \"Create roles and assign them\" permission"));
    }
    Ok(())
}

async fn member_override(c: &Ctx<'_>, ws: &str) -> ApiResult<Option<Vec<String>>> {
    Ok(sqlx::query_scalar("SELECT member_permissions FROM workspaces WHERE id = $1").bind(ws).fetch_one(c.db).await?)
}

fn role_name(raw: &str) -> ApiResult<String> {
    let n = raw.trim();
    if n.is_empty() || n.chars().count() > 40 {
        return Err(bad("Name the role (up to 40 characters)"));
    }
    if RESERVED.contains(&n.to_lowercase().as_str()) {
        return Err(bad("That name belongs to a built-in role"));
    }
    Ok(n.to_string())
}

fn parse(names: &[String]) -> ApiResult<PermSet> {
    perms::parse_names(names).map_err(|e| bad(&e))
}

/// (id, workspace_id, name, description, permissions)
type RoleRow = (String, String, String, String, Vec<String>);

async fn custom_role(c: &Ctx<'_>, id: &str) -> ApiResult<RoleRow> {
    let r: Option<RoleRow> = sqlx::query_as("SELECT id, workspace_id, name, description, permissions FROM custom_roles WHERE id = $1")
        .bind(id)
        .fetch_optional(c.db)
        .await?;
    r.ok_or_else(|| ApiError::NotFound("Role not found".into()))
}

pub(super) fn handles(name: &str) -> bool {
    name.starts_with("roles.")
        || name.starts_with("terms.")
        || name.starts_with("banner.")
        || matches!(
            name,
            "members.setRoles" | "channels.setPermissions" | "admin.terms" | "admin.setTerms" | "admin.termsAcceptances"
                | "admin.banner" | "admin.setBanner" | "admin.clearBanner"
        )
}

pub(super) async fn dispatch(c: &Ctx<'_>, name: &str, a: Value) -> ApiResult<Out> {
    match name {
        // ---- roles
        "roles.list" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String }
            let a: A = args(a)?;
            c.require_any(&a.workspace_id, &[Perm::ManageRoles, Perm::ManageMembers]).await?;
            let over = member_override(c, &a.workspace_id).await?;
            let by_base: Vec<(String, String)> = sqlx::query_as("SELECT id, role FROM members WHERE workspace_id = $1 ORDER BY created_at, id")
                .bind(&a.workspace_id).fetch_all(c.db).await?;
            let ids = |r: &str| by_base.iter().filter(|(_, x)| x == r).map(|(i, _)| i.clone()).collect::<Vec<_>>();
            let custom: Vec<(String, String, String, Vec<String>, Vec<String>)> = sqlx::query_as(
                "SELECT r.id, r.name, r.description, r.permissions,
                        ARRAY(SELECT member_id FROM member_roles WHERE role_id = r.id ORDER BY member_id)
                   FROM custom_roles r WHERE r.workspace_id = $1 ORDER BY r.name",
            ).bind(&a.workspace_id).fetch_all(c.db).await?;
            let builtin = |key: &str, label: &str, p: PermSet, editable: bool| json!({
                "id": key, "name": label, "permissions": p.names(), "builtIn": true, "editable": editable, "memberIds": ids(key),
            });
            q(json!({
                "catalogue": perms::catalogue(),
                "memberDefaults": perms::base("member", None).names(),
                "roles": [
                    builtin("admin", "Workspace Admin", PermSet::all(), false),
                    builtin("member", "Member", perms::base("member", over.as_deref()), true),
                    builtin("guest", "Guest", PermSet::default(), false),
                ],
                "custom": custom.into_iter().map(|(id, n, d, p, mids)| json!({
                    "id": id, "name": n, "description": d, "permissions": PermSet::from_names(&p).names(),
                    "builtIn": false, "editable": true, "memberIds": mids,
                })).collect::<Vec<_>>(),
            }))
        }
        "roles.create" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String, name: String, description: Option<String>, permissions: Vec<String> }
            let a: A = args(a)?;
            let me = c.require(&a.workspace_id, Perm::ManageRoles).await?;
            let name = role_name(&a.name)?;
            let want = parse(&a.permissions)?;
            c.require_superset(&me, want).await?;
            let desc = a.description.unwrap_or_default().trim().to_string();
            if desc.chars().count() > 200 {
                return Err(bad("Keep the description under 200 characters"));
            }
            let id = new_id();
            let res = sqlx::query(
                "INSERT INTO custom_roles (id, workspace_id, name, description, permissions, created_at, created_by)
                 VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING",
            ).bind(&id).bind(&a.workspace_id).bind(&name).bind(&desc).bind(want.names()).bind(now_ms()).bind(&me.id)
            .execute(c.db).await?;
            if res.rows_affected() == 0 {
                return Err(bad("A role with that name already exists"));
            }
            m(&id, &a.workspace_id)
        }
        "roles.update" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String, id: String, name: Option<String>, description: Option<String>, permissions: Option<Vec<String>> }
            let a: A = args(a)?;
            let me = c.require(&a.workspace_id, Perm::ManageRoles).await?;
            let want = a.permissions.as_deref().map(parse).transpose()?;
            if a.id == "admin" || a.id == "guest" {
                return Err(bad("This built-in role can't be changed"));
            }
            let mut tx = c.db.begin().await?;
            let before = if a.id == "member" {
                let old = perms::base("member", member_override(c, &a.workspace_id).await?.as_deref());
                if let Some(w) = want {
                    // you can't take away (or add) what you don't hold yourself
                    c.require_superset(&me, old.union(w)).await?;
                    sqlx::query("UPDATE workspaces SET member_permissions = $2 WHERE id = $1")
                        .bind(&a.workspace_id).bind(w.names()).execute(&mut *tx).await?;
                }
                old
            } else {
                let (id, ws, _, _, old) = custom_role(c, &a.id).await?;
                if ws != a.workspace_id {
                    return Err(ApiError::NotFound("Role not found".into()));
                }
                let old = PermSet::from_names(&old);
                c.require_superset(&me, old.union(want.unwrap_or_default())).await?;
                if let Some(n) = &a.name {
                    let n = role_name(n)?;
                    let taken: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM custom_roles WHERE workspace_id = $1 AND name = $2 AND id <> $3)")
                        .bind(&ws).bind(&n).bind(&id).fetch_one(&mut *tx).await?;
                    if taken {
                        return Err(bad("A role with that name already exists"));
                    }
                    sqlx::query("UPDATE custom_roles SET name = $2 WHERE id = $1").bind(&id).bind(n).execute(&mut *tx).await?;
                }
                if let Some(d) = &a.description {
                    if d.trim().chars().count() > 200 {
                        return Err(bad("Keep the description under 200 characters"));
                    }
                    sqlx::query("UPDATE custom_roles SET description = $2 WHERE id = $1").bind(&id).bind(d.trim()).execute(&mut *tx).await?;
                }
                if let Some(w) = want {
                    sqlx::query("UPDATE custom_roles SET permissions = $2 WHERE id = $1").bind(&id).bind(w.names()).execute(&mut *tx).await?;
                }
                old
            };
            keep_role_manager(&mut tx, &a.workspace_id).await?;
            tx.commit().await?;
            audit_at(c.db, c.uid.as_deref(), "roles.permissions_changed",
                json!({ "roleId": a.id, "before": before.names(), "after": want.map(|w| w.names()) }),
                Some(&a.workspace_id), c.ip.as_deref()).await;
            m(&a.id, &a.workspace_id)
        }
        "roles.remove" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { id: String }
            let a: A = args(a)?;
            let (id, ws, rname, _, p) = custom_role(c, &a.id).await?;
            let me = c.require(&ws, Perm::ManageRoles).await?;
            c.require_superset(&me, PermSet::from_names(&p)).await?;
            let mut tx = c.db.begin().await?;
            let holders: Vec<String> = sqlx::query_scalar("SELECT member_id FROM member_roles WHERE role_id = $1").bind(&id).fetch_all(&mut *tx).await?;
            sqlx::query("DELETE FROM custom_roles WHERE id = $1").bind(&id).execute(&mut *tx).await?;
            keep_role_manager(&mut tx, &ws).await?;
            tx.commit().await?;
            audit_at(c.db, c.uid.as_deref(), "roles.deleted", json!({ "roleId": id, "name": rname, "permissions": p, "memberIds": holders }),
                Some(&ws), c.ip.as_deref()).await;
            m(&id, &ws)
        }
        "members.setRoles" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { member_id: String, role_ids: Vec<String> }
            let a: A = args(a)?;
            let target: Option<MemberRow> = sqlx::query_as("SELECT * FROM members WHERE id = $1").bind(&a.member_id).fetch_optional(c.db).await?;
            let Some(target) = target else { return Err(ApiError::NotFound("Member not found".into())) };
            let ws = target.workspace_id.clone();
            let me = c.require(&ws, Perm::ManageRoles).await?;
            let mut wanted: Vec<String> = a.role_ids.clone();
            wanted.sort();
            wanted.dedup();
            if !wanted.is_empty() && target.role != "member" {
                return Err(bad(if target.role == "guest" {
                    "Guests can't hold extra roles"
                } else {
                    "Workspace Admins already have every permission"
                }));
            }
            // every role must belong to this workspace
            let roles: Vec<(String, Vec<String>)> = sqlx::query_as("SELECT id, permissions FROM custom_roles WHERE workspace_id = $1")
                .bind(&ws).fetch_all(c.db).await?;
            if wanted.iter().any(|w| !roles.iter().any(|(id, _)| id == w)) {
                return Err(bad("Unknown role"));
            }
            let current: Vec<String> = sqlx::query_scalar("SELECT role_id FROM member_roles WHERE member_id = $1 ORDER BY role_id")
                .bind(&target.id).fetch_all(c.db).await?;
            // granting or taking away a role needs every permission in it
            let touched = roles
                .iter()
                .filter(|(id, _)| wanted.contains(id) != current.contains(id))
                .fold(PermSet::default(), |acc, (_, p)| acc.union(PermSet::from_names(p)));
            c.require_superset(&me, touched).await?;
            let mut tx = c.db.begin().await?;
            sqlx::query("DELETE FROM member_roles WHERE member_id = $1 AND NOT (role_id = ANY($2))")
                .bind(&target.id).bind(&wanted).execute(&mut *tx).await?;
            sqlx::query(
                "INSERT INTO member_roles (member_id, role_id, granted_at, granted_by) SELECT $1, unnest($2::text[]), $3, $4 ON CONFLICT DO NOTHING",
            ).bind(&target.id).bind(&wanted).bind(now_ms()).bind(&me.id).execute(&mut *tx).await?;
            keep_role_manager(&mut tx, &ws).await?;
            tx.commit().await?;
            audit_at(c.db, c.uid.as_deref(), "members.roles_changed",
                json!({ "memberId": target.id, "before": current, "after": wanted }), Some(&ws), c.ip.as_deref()).await;
            m(&target.id, &ws)
        }
        // per-channel overrides (thread replies / reactions / @channel), for people without manage_channels
        "channels.setPermissions" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { id: String, denied_actions: Vec<String> }
            let a: A = args(a)?;
            let Some(ch) = c.channel(&a.id).await? else { return Err(ApiError::NotFound("Channel not found".into())) };
            c.require(&ch.workspace_id, Perm::ManageChannels).await?;
            let mut denied = a.denied_actions.clone();
            denied.sort();
            denied.dedup();
            if let Some(x) = denied.iter().find(|x| !perms::CHANNEL_ACTIONS.contains(&x.as_str())) {
                return Err(bad(&format!("Unknown channel action \"{x}\"")));
            }
            sqlx::query("UPDATE channels SET denied_actions = $2 WHERE id = $1").bind(&ch.id).bind(&denied).execute(c.db).await?;
            m(&ch.id, &ch.workspace_id)
        }

        // ---- terms of service
        "terms.get" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String }
            let a: A = args(a)?;
            let Some(me) = c.member_lax(&a.workspace_id).await? else { return q(Value::Null) };
            let row: Option<(i32, String, i64, Option<i64>)> = sqlx::query_as(
                "SELECT t.version, t.body, t.created_at,
                        (SELECT accepted_at FROM terms_acceptances x WHERE x.workspace_id = t.workspace_id AND x.user_id = $2 AND x.version = t.version)
                   FROM workspaces w JOIN terms_versions t ON t.workspace_id = w.id AND t.version = w.terms_version
                  WHERE w.id = $1",
            ).bind(&a.workspace_id).bind(&me.user_id).fetch_optional(c.db).await?;
            q(match row {
                Some((v, body, at, acc)) => json!({ "version": v, "body": body, "updatedAt": at, "accepted": acc.is_some(), "acceptedAt": acc }),
                None => json!({ "version": 0, "body": "", "updatedAt": null, "accepted": true, "acceptedAt": null }),
            })
        }
        "terms.accept" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String, version: i32 }
            let a: A = args(a)?;
            let Some(me) = c.member_lax(&a.workspace_id).await? else { return Err(super::forbidden()) };
            let cur: i32 = sqlx::query_scalar("SELECT terms_version FROM workspaces WHERE id = $1").bind(&a.workspace_id).fetch_one(c.db).await?;
            // accepting is for the exact text the person was shown
            if cur == 0 || cur != a.version {
                return Err(bad("The terms have changed. Read the new version and accept again."));
            }
            sqlx::query("INSERT INTO terms_acceptances (workspace_id, user_id, version, accepted_at, ip) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING")
                .bind(&a.workspace_id).bind(&me.user_id).bind(cur).bind(now_ms()).bind(&c.ip).execute(c.db).await?;
            audit_at(c.db, Some(&me.user_id), "terms.accept", json!({ "version": cur }), Some(&a.workspace_id), c.ip.as_deref()).await;
            // only this person's view changes: the client refetches; no workspace-wide broadcast
            Ok(Out { scoped: None, notify: None, value: json!(true), ws: None, extra: vec![] })
        }
        "admin.terms" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String }
            let a: A = args(a)?;
            c.require(&a.workspace_id, Perm::ManageTerms).await?;
            let cur: i32 = sqlx::query_scalar("SELECT terms_version FROM workspaces WHERE id = $1").bind(&a.workspace_id).fetch_one(c.db).await?;
            let history: Vec<(i32, String, i64, Option<String>, i64)> = sqlx::query_as(
                "SELECT t.version, t.body, t.created_at, u.name,
                        (SELECT count(*) FROM terms_acceptances x WHERE x.workspace_id = t.workspace_id AND x.version = t.version)
                   FROM terms_versions t LEFT JOIN users u ON u.id = t.created_by
                  WHERE t.workspace_id = $1 ORDER BY t.version DESC LIMIT 50",
            ).bind(&a.workspace_id).fetch_all(c.db).await?;
            let body = history.iter().find(|h| h.0 == cur).map(|h| h.1.clone()).unwrap_or_default();
            let members: i64 = sqlx::query_scalar("SELECT count(*) FROM members WHERE workspace_id = $1").bind(&a.workspace_id).fetch_one(c.db).await?;
            q(json!({
                "version": cur, "body": body, "memberCount": members,
                "history": history.into_iter().map(|(v, b, at, by, n)| json!({
                    "version": v, "createdAt": at, "createdBy": by, "acceptedCount": n, "enabled": !b.is_empty(),
                })).collect::<Vec<_>>(),
            }))
        }
        "admin.setTerms" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String, body: String }
            let a: A = args(a)?;
            let me = c.require(&a.workspace_id, Perm::ManageTerms).await?;
            let body = a.body.trim();
            if body.chars().count() > 100_000 {
                return Err(bad("Keep the terms under 100,000 characters"));
            }
            let mut tx = c.db.begin().await?;
            // lock the workspace row: two admins publishing at once get distinct versions
            let cur: i32 = sqlx::query_scalar("SELECT terms_version FROM workspaces WHERE id = $1 FOR UPDATE")
                .bind(&a.workspace_id).fetch_one(&mut *tx).await?;
            let cur_body: Option<String> = sqlx::query_scalar("SELECT body FROM terms_versions WHERE workspace_id = $1 AND version = $2")
                .bind(&a.workspace_id).bind(cur).fetch_optional(&mut *tx).await?;
            if cur_body.as_deref().unwrap_or("") == body {
                return q(json!({ "version": cur, "changed": false }));
            }
            let next: i32 = sqlx::query_scalar("SELECT COALESCE(max(version), 0) + 1 FROM terms_versions WHERE workspace_id = $1")
                .bind(&a.workspace_id).fetch_one(&mut *tx).await?;
            sqlx::query("INSERT INTO terms_versions (workspace_id, version, body, created_at, created_by) VALUES ($1,$2,$3,$4,$5)")
                .bind(&a.workspace_id).bind(next).bind(body).bind(now_ms()).bind(&me.user_id).execute(&mut *tx).await?;
            // empty text turns the requirement off (the empty version stays in the history)
            let live = if body.is_empty() { 0 } else { next };
            sqlx::query("UPDATE workspaces SET terms_version = $2 WHERE id = $1").bind(&a.workspace_id).bind(live).execute(&mut *tx).await?;
            if live != 0 {
                // whoever publishes the terms accepts them
                sqlx::query("INSERT INTO terms_acceptances (workspace_id, user_id, version, accepted_at, ip) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING")
                    .bind(&a.workspace_id).bind(&me.user_id).bind(live).bind(now_ms()).bind(&c.ip).execute(&mut *tx).await?;
            }
            tx.commit().await?;
            // workspace-wide broadcast: everyone's client refetches and shows the new terms
            m(json!({ "version": live, "changed": true }), &a.workspace_id)
        }
        "admin.termsAcceptances" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String, version: Option<i32> }
            let a: A = args(a)?;
            c.require_any(&a.workspace_id, &[Perm::ManageTerms, Perm::ViewAuditLog]).await?;
            let rows: Vec<(String, Option<String>, String, i32, i64, Option<String>)> = sqlx::query_as(
                "SELECT x.user_id, u.name, u.email, x.version, x.accepted_at, x.ip
                   FROM terms_acceptances x JOIN users u ON u.id = x.user_id
                  WHERE x.workspace_id = $1 AND ($2::int IS NULL OR x.version = $2)
                  ORDER BY x.accepted_at DESC LIMIT 5000",
            ).bind(&a.workspace_id).bind(a.version).fetch_all(c.db).await?;
            // members who still have to accept the live version
            let pending: Vec<(Option<String>, String)> = sqlx::query_as(
                "SELECT u.name, u.email FROM members m JOIN users u ON u.id = m.user_id JOIN workspaces w ON w.id = m.workspace_id
                  WHERE m.workspace_id = $1 AND w.terms_version > 0
                    AND NOT EXISTS (SELECT 1 FROM terms_acceptances x WHERE x.workspace_id = w.id AND x.user_id = m.user_id AND x.version = w.terms_version)
                  ORDER BY u.name",
            ).bind(&a.workspace_id).fetch_all(c.db).await?;
            q(json!({
                "items": rows.into_iter().map(|(uid, n, e, v, at, ip)| json!({
                    "userId": uid, "name": n, "email": e, "version": v, "acceptedAt": at, "ip": ip,
                })).collect::<Vec<_>>(),
                "pending": pending.into_iter().map(|(n, e)| json!({ "name": n, "email": e })).collect::<Vec<_>>(),
            }))
        }

        // ---- announcement banner
        "banner.get" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String }
            let a: A = args(a)?;
            if c.member_lax(&a.workspace_id).await?.is_none() {
                return q(Value::Null);
            }
            // not yet ended; the client hides it until startsAt (and re-checks on a timer)
            q(banner(c, &a.workspace_id, true).await?)
        }
        "admin.banner" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String }
            let a: A = args(a)?;
            c.require(&a.workspace_id, Perm::ManageAnnouncements).await?;
            q(banner(c, &a.workspace_id, false).await?)
        }
        "admin.setBanner" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A {
                workspace_id: String,
                body: String,
                severity: String,
                link_url: Option<String>,
                link_text: Option<String>,
                starts_at: Option<i64>,
                ends_at: Option<i64>,
                dismissible: bool,
            }
            let a: A = args(a)?;
            let me = c.require(&a.workspace_id, Perm::ManageAnnouncements).await?;
            let body = a.body.trim();
            if body.is_empty() || body.chars().count() > 500 {
                return Err(bad("Write the announcement (up to 500 characters)"));
            }
            if !matches!(a.severity.as_str(), "info" | "success" | "warning" | "critical") {
                return Err(bad("Invalid severity"));
            }
            let link = a.link_url.as_deref().map(str::trim).filter(|s| !s.is_empty());
            if let Some(l) = link {
                if !safe_link(l) {
                    return Err(bad("Links must start with https://, http:// or /"));
                }
            }
            let link_text = a.link_text.as_deref().map(str::trim).filter(|s| !s.is_empty());
            if link_text.is_some_and(|t| t.chars().count() > 60) {
                return Err(bad("Keep the link text under 60 characters"));
            }
            if let (Some(s), Some(e)) = (a.starts_at, a.ends_at) {
                if e <= s {
                    return Err(bad("The end time must be after the start time"));
                }
            }
            sqlx::query(
                "INSERT INTO announcement_banners (workspace_id, body, severity, link_url, link_text, starts_at, ends_at, dismissible, revision, updated_at, updated_by)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1,$9,$10)
                 ON CONFLICT (workspace_id) DO UPDATE SET body = $2, severity = $3, link_url = $4, link_text = $5, starts_at = $6, ends_at = $7,
                        dismissible = $8, revision = announcement_banners.revision + 1, updated_at = $9, updated_by = $10",
            )
            .bind(&a.workspace_id).bind(body).bind(&a.severity).bind(link).bind(link_text)
            .bind(a.starts_at).bind(a.ends_at).bind(a.dismissible).bind(now_ms()).bind(&me.user_id)
            .execute(c.db).await?;
            // m(): the Hub tells every member's client to refetch -> the banner appears live
            m(true, &a.workspace_id)
        }
        "admin.clearBanner" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A { workspace_id: String }
            let a: A = args(a)?;
            c.require(&a.workspace_id, Perm::ManageAnnouncements).await?;
            sqlx::query("DELETE FROM announcement_banners WHERE workspace_id = $1").bind(&a.workspace_id).execute(c.db).await?;
            m(true, &a.workspace_id)
        }
        _ => Err(ApiError::NotFound(format!("Unknown function {name}"))),
    }
}

/// Banner links: web links or app-relative paths only (no javascript: / data:).
fn safe_link(l: &str) -> bool {
    let lower = l.to_ascii_lowercase();
    (lower.starts_with("https://") || lower.starts_with("http://") || (l.starts_with('/') && !l.starts_with("//")))
        && l.len() <= 2048
        && !l.chars().any(|ch| ch.is_whitespace() || ch.is_control())
}

async fn banner(c: &Ctx<'_>, ws: &str, live_only: bool) -> ApiResult<Value> {
    type B = (String, String, Option<String>, Option<String>, Option<i64>, Option<i64>, bool, i32, i64);
    let row: Option<B> = sqlx::query_as(
        "SELECT body, severity, link_url, link_text, starts_at, ends_at, dismissible, revision, updated_at
           FROM announcement_banners WHERE workspace_id = $1 AND (NOT $2 OR ends_at IS NULL OR ends_at > $3)",
    )
    .bind(ws)
    .bind(live_only)
    .bind(now_ms())
    .fetch_optional(c.db)
    .await?;
    Ok(match row {
        Some((body, sev, url, text, s, e, dis, rev, at)) => json!({
            "body": body, "severity": sev, "linkUrl": url, "linkText": text, "startsAt": s, "endsAt": e,
            "dismissible": dis, "revision": rev, "updatedAt": at,
        }),
        None => Value::Null,
    })
}

#[cfg(test)]
mod tests {
    use super::safe_link;

    #[test]
    fn banner_links() {
        assert!(safe_link("https://intranet.company.example/notice"));
        assert!(safe_link("/workspace/ws_main/channel/c1"));
        assert!(!safe_link("javascript:alert(1)"));
        assert!(!safe_link("//evil.example"));
        assert!(!safe_link("data:text/html,x"));
        assert!(!safe_link("https://a b"));
    }
}
