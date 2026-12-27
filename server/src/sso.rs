//! Shared single sign-on account logic for OIDC (oidc.rs) and SAML (saml/):
//! find the person's account, link it by email, or create it.

use serde_json::json;

use crate::{
    auth::audit_at,
    util::{new_id, now_ms},
    AppState,
};

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Provider {
    Oidc,
    Saml,
}

impl Provider {
    /// users column holding this provider's stable subject id
    fn column(self) -> &'static str {
        match self {
            Provider::Oidc => "oidc_sub",
            Provider::Saml => "saml_sub",
        }
    }
    fn name(self) -> &'static str {
        match self {
            Provider::Oidc => "oidc",
            Provider::Saml => "saml",
        }
    }
}

/// What the identity provider told us about the person.
pub struct Identity {
    pub provider: Provider,
    /// stable subject id; None when the IdP only gives a per-login id
    pub sub: Option<String>,
    pub email: Option<String>,
    /// Some(false) = the IdP says the email isn't verified
    pub email_verified: Option<bool>,
    pub name: Option<String>,
}

fn db_err(e: sqlx::Error) -> String {
    tracing::error!("sso user: {e}");
    "Sign-in failed".to_string()
}

/// Find or create the account for this identity, then put it in `workspace`
/// (OIDC_WORKSPACE / SAML_WORKSPACE). Returns the user id, or a message for
/// the person.
pub async fn sign_in(st: &AppState, idt: &Identity, workspace: Option<&str>) -> Result<String, String> {
    let id = find_or_create(st, idt).await?;
    let deactivated: Option<i64> =
        sqlx::query_scalar("SELECT deactivated_at FROM users WHERE id = $1").bind(&id).fetch_one(&st.db).await.map_err(db_err)?;
    if deactivated.is_some() {
        audit_at(&st.db, Some(&id), "auth.signin_refused", json!({ "reason": "deactivated", "sso": idt.provider.name() }), None, None).await;
        return Err("Your account is deactivated. Contact IT.".into());
    }
    join_default(st, workspace, &id).await.map_err(db_err)?;
    Ok(id)
}

async fn find_or_create(st: &AppState, idt: &Identity) -> Result<String, String> {
    let db = &st.db;
    let col = idt.provider.column();
    // 1. already linked
    if let Some(sub) = &idt.sub {
        if let Some(id) = sqlx::query_scalar::<_, String>(&format!("SELECT id FROM users WHERE {col} = $1"))
            .bind(sub)
            .fetch_optional(db)
            .await
            .map_err(db_err)?
        {
            return Ok(id);
        }
    }
    let email = idt.email.as_deref().map(|e| e.trim().to_lowercase()).filter(|e| e.contains('@'));
    let Some(email) = email else {
        return Err("Your account has no email address. Ask IT to add one.".into());
    };
    if idt.email_verified == Some(false) {
        return Err("Your email address isn't verified with the sign-in service".into());
    }
    // 2. existing account with the same email (local, or pre-provisioned by
    //    the directory sync): link it
    let linked = match &idt.sub {
        Some(sub) => sqlx::query_scalar::<_, String>(&format!(
            "UPDATE users SET {col} = $2 WHERE email = $1 AND {col} IS NULL RETURNING id"
        ))
        .bind(&email)
        .bind(sub)
        .fetch_optional(db)
        .await
        .map_err(db_err)?,
        // per-login subject: the signed email is all we can go by
        None => sqlx::query_scalar::<_, String>("SELECT id FROM users WHERE email = $1")
            .bind(&email)
            .fetch_optional(db)
            .await
            .map_err(db_err)?,
    };
    if let Some(id) = linked {
        if idt.sub.is_some() {
            audit_at(db, Some(&id), "auth.sso_linked", json!({ "email": email, "sso": idt.provider.name() }), None, None).await;
        }
        return Ok(id);
    }
    if sqlx::query_scalar::<_, String>("SELECT id FROM users WHERE email = $1").bind(&email).fetch_optional(db).await.map_err(db_err)?.is_some() {
        return Err("This email is already linked to another sign-in. Ask an admin.".into());
    }
    // 3. new person: account without a usable password
    let id = new_id();
    let name = idt.name.clone().filter(|n| !n.trim().is_empty()).unwrap_or_else(|| email.clone());
    sqlx::query(&format!("INSERT INTO users (id, created_at, name, email, password_hash, {col}) VALUES ($1,$2,$3,$4,'!sso',$5)"))
        .bind(&id)
        .bind(now_ms())
        .bind(name.trim())
        .bind(&email)
        .bind(&idt.sub)
        .execute(db)
        .await
        .map_err(db_err)?;
    audit_at(db, Some(&id), "auth.signup", json!({ "email": email, "sso": idt.provider.name() }), None, None).await;
    Ok(id)
}

/// Put SSO users into the org's workspace (and #general).
pub async fn join_default(st: &AppState, workspace: Option<&str>, uid: &str) -> Result<(), sqlx::Error> {
    let Some(ws) = workspace else { return Ok(()) };
    let exists: Option<String> = sqlx::query_scalar("SELECT id FROM members WHERE workspace_id = $1 AND user_id = $2")
        .bind(ws)
        .bind(uid)
        .fetch_optional(&st.db)
        .await?;
    if exists.is_some() {
        return Ok(());
    }
    let member = new_id();
    let mut tx = st.db.begin().await?;
    let inserted = sqlx::query(
        "INSERT INTO members (id, created_at, user_id, workspace_id, role) SELECT $1,$2,$3,$4,'member' WHERE EXISTS (SELECT 1 FROM workspaces WHERE id = $4)",
    )
    .bind(&member)
    .bind(now_ms())
    .bind(uid)
    .bind(ws)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    if inserted == 0 {
        tracing::warn!("SSO default workspace {ws} does not exist");
        return Ok(());
    }
    sqlx::query(
        r#"INSERT INTO channel_members (channel_id, member_id, joined_at)
           SELECT id, $2, $3 FROM channels WHERE workspace_id = $1 AND name = 'general' AND NOT is_private"#,
    )
    .bind(ws)
    .bind(&member)
    .bind(now_ms())
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    match crate::rpc::member_joined(&st.db, ws, &member).await {
        Ok(Some(change)) => st.hub.publish_change(&st.db, &change).await,
        _ => st.hub.publish(&st.db, ws, &[], None).await,
    }
    Ok(())
}
