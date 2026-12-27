//! Active Directory / LDAP group sync.
//!
//! An admin maps directory groups to workspace membership (with a role) and
//! to channels. Every LDAP_SYNC_INTERVAL_MINS (and on "Sync now") the server
//! reads the directory and:
//! - adds people in mapped groups to the workspace and channels (creating
//!   SSO-only accounts for people who never signed in, so they land in the
//!   right channels on their first SSO login);
//! - removes memberships the sync itself created when the person leaves the
//!   group (never ones an admin added by hand; never people on legal hold);
//! - deactivates accounts the directory marks disabled (AD userAccountControl
//!   bit 2) and signs them out everywhere, and re-enables them if the
//!   directory does.
//!
//! Safety: a failed directory read changes nothing; a mapped group that
//! can't be found blocks removals in that workspace; more removals than
//! LDAP_MAX_REMOVALS in one run are refused (a broken filter must not empty
//! the workspace - removing a member also deletes their messages).
//!
//! Env: LDAP_URL (ldap:// or ldaps://), LDAP_BIND_DN, LDAP_BIND_PASSWORD
//! (or _FILE), LDAP_STARTTLS, LDAP_CA_FILE, LDAP_BASE_DN, LDAP_USER_BASE_DN,
//! LDAP_GROUP_BASE_DN, LDAP_USER_FILTER, LDAP_GROUP_FILTER, LDAP_ATTR_EMAIL,
//! LDAP_ATTR_NAME, LDAP_ATTR_MEMBER_OF, LDAP_ATTR_MEMBER, LDAP_ATTR_DISABLED,
//! LDAP_SYNC_INTERVAL_MINS, LDAP_PROVISION, LDAP_DEACTIVATE_DISABLED,
//! LDAP_MAX_REMOVALS.

use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    sync::Arc,
    time::Duration,
};

use ldap3::{
    adapters::{Adapter, EntriesOnly, PagedResults},
    Ldap, LdapConnAsync, LdapConnSettings, Scope, SearchEntry,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::PgPool;

use crate::{
    auth::audit_at,
    error::{ApiError, ApiResult},
    util::{new_id, now_ms},
    AppState,
};

#[derive(Clone, Debug)]
pub struct LdapConfig {
    pub url: String,
    pub bind_dn: Option<String>,
    pub bind_password: String,
    pub starttls: bool,
    pub ca_file: Option<String>,
    pub user_base: String,
    pub group_base: String,
    pub user_filter: String,
    pub group_filter: String,
    pub attr_email: String,
    pub attr_name: String,
    pub attr_member_of: String,
    pub attr_member: String,
    pub attr_disabled: String,
    pub interval_mins: u64,
    pub provision: bool,
    pub deactivate_disabled: bool,
    pub max_removals: usize,
}

impl LdapConfig {
    pub fn from_env() -> Option<Self> {
        let get = |k: &str| std::env::var(k).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
        let or = |k: &str, d: &str| get(k).unwrap_or_else(|| d.to_string());
        let url = get("LDAP_URL")?;
        let base = or("LDAP_BASE_DN", "");
        Some(LdapConfig {
            url,
            bind_dn: get("LDAP_BIND_DN"),
            bind_password: std::env::var("LDAP_BIND_PASSWORD").unwrap_or_default(),
            starttls: get("LDAP_STARTTLS").is_some_and(|v| v == "true"),
            ca_file: get("LDAP_CA_FILE"),
            user_base: get("LDAP_USER_BASE_DN").unwrap_or_else(|| base.clone()),
            group_base: get("LDAP_GROUP_BASE_DN").unwrap_or(base),
            // AD users and OpenLDAP inetOrgPerson are both "person"
            user_filter: or("LDAP_USER_FILTER", "(objectClass=person)"),
            group_filter: or("LDAP_GROUP_FILTER", "(|(objectClass=group)(objectClass=groupOfNames)(objectClass=groupOfUniqueNames))"),
            attr_email: or("LDAP_ATTR_EMAIL", "mail"),
            attr_name: or("LDAP_ATTR_NAME", "displayName"),
            attr_member_of: or("LDAP_ATTR_MEMBER_OF", "memberOf"),
            attr_member: or("LDAP_ATTR_MEMBER", "member"),
            attr_disabled: or("LDAP_ATTR_DISABLED", "userAccountControl"),
            interval_mins: get("LDAP_SYNC_INTERVAL_MINS").and_then(|v| v.parse().ok()).unwrap_or(60),
            provision: get("LDAP_PROVISION").is_none_or(|v| v != "false"),
            deactivate_disabled: get("LDAP_DEACTIVATE_DISABLED").is_none_or(|v| v != "false"),
            max_removals: get("LDAP_MAX_REMOVALS").and_then(|v| v.parse().ok()).unwrap_or(50),
        })
    }
}

/// Whole-run limit: a hung directory must not hold the sync lock forever.
const RUN_TIMEOUT: Duration = Duration::from_secs(600);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const PAGE_SIZE: i32 = 500;

// ---- pure helpers --------------------------------------------------------------------

/// Compare DNs the way directories do in practice: case-insensitive, spaces
/// around "," and "=" ignored (escaped "\," kept).
pub fn normalize_dn(dn: &str) -> String {
    let mut rdns: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut escaped = false;
    for ch in dn.chars() {
        if escaped {
            cur.push(ch);
            escaped = false;
        } else if ch == '\\' {
            cur.push(ch);
            escaped = true;
        } else if ch == ',' {
            rdns.push(std::mem::take(&mut cur));
        } else {
            cur.push(ch);
        }
    }
    rdns.push(cur);
    rdns.iter()
        .map(|r| match r.split_once('=') {
            Some((k, v)) => format!("{}={}", k.trim().to_lowercase(), v.trim().to_lowercase()),
            None => r.trim().to_lowercase(),
        })
        .filter(|r| !r.is_empty())
        .collect::<Vec<_>>()
        .join(",")
}

/// RFC 4515 escaping for a value placed inside a search filter.
pub fn escape_filter(v: &str) -> String {
    let mut out = String::new();
    for ch in v.chars() {
        match ch {
            '*' => out.push_str("\\2a"),
            '(' => out.push_str("\\28"),
            ')' => out.push_str("\\29"),
            '\\' => out.push_str("\\5c"),
            '\0' => out.push_str("\\00"),
            c => out.push(c),
        }
    }
    out
}

/// AD: userAccountControl flag 2 (ACCOUNTDISABLE). Any other attribute
/// (e.g. OpenLDAP employeeType, nsAccountLock): true / 1 / yes / disabled.
pub fn is_disabled(attr: &str, values: &[String]) -> bool {
    if attr.eq_ignore_ascii_case("userAccountControl") {
        return values.first().and_then(|v| v.trim().parse::<i64>().ok()).is_some_and(|f| f & 2 != 0);
    }
    values.iter().any(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "true" | "1" | "yes" | "disabled"))
}

fn role_rank(r: &str) -> u8 {
    match r {
        "admin" => 3,
        "member" => 2,
        _ => 1,
    }
}

#[derive(Clone, Debug)]
pub struct MapRow {
    pub workspace_id: String,
    pub group_dn: String,
    pub role: String,
    pub channel_ids: Vec<String>,
}

#[derive(Clone, Debug, Default)]
pub struct DirUser {
    pub dn: String,
    pub email: Option<String>,
    pub name: Option<String>,
    pub disabled: bool,
    /// normalized DNs of the groups the person is in
    pub groups: HashSet<String>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Desired {
    pub role: String,
    pub channels: BTreeSet<String>,
    pub name: Option<String>,
}

/// Who should be where: (workspace, email) → role (the highest of the
/// person's mapped groups) and channels (all of them). Disabled accounts and
/// people without an email are left out.
pub fn plan(maps: &[MapRow], users: &[DirUser]) -> BTreeMap<(String, String), Desired> {
    let mut out: BTreeMap<(String, String), Desired> = BTreeMap::new();
    for u in users.iter().filter(|u| !u.disabled) {
        let Some(email) = &u.email else { continue };
        for m in maps.iter().filter(|m| u.groups.contains(&m.group_dn)) {
            let d = out.entry((m.workspace_id.clone(), email.clone())).or_default();
            if role_rank(&m.role) > role_rank(&d.role) || d.role.is_empty() {
                d.role = m.role.clone();
            }
            d.channels.extend(m.channel_ids.iter().cloned());
            if d.name.is_none() {
                d.name = u.name.clone();
            }
        }
    }
    out
}

// ---- directory access ------------------------------------------------------------------

fn tls_config(ca_file: &str) -> anyhow::Result<Arc<rustls::ClientConfig>> {
    let pem = std::fs::read_to_string(ca_file).map_err(|e| anyhow::anyhow!("LDAP_CA_FILE {ca_file}: {e}"))?;
    let mut roots = rustls::RootCertStore::empty();
    for der in crate::saml::xmldsig::pem_certs(&pem) {
        roots.add(rustls::pki_types::CertificateDer::from(der))?;
    }
    anyhow::ensure!(!roots.is_empty(), "LDAP_CA_FILE has no certificate");
    let cfg = rustls::ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .with_safe_default_protocol_versions()?
        .with_root_certificates(roots)
        .with_no_client_auth();
    Ok(Arc::new(cfg))
}

async fn connect(c: &LdapConfig) -> anyhow::Result<Ldap> {
    let mut settings = LdapConnSettings::new().set_conn_timeout(CONNECT_TIMEOUT).set_starttls(c.starttls);
    if let Some(ca) = &c.ca_file {
        settings = settings.set_config(tls_config(ca)?);
    }
    let (conn, mut ldap) = LdapConnAsync::with_settings(settings, &c.url).await?;
    ldap3::drive!(conn);
    if let Some(dn) = &c.bind_dn {
        ldap.simple_bind(dn, &c.bind_password).await?.success().map_err(|e| anyhow::anyhow!("LDAP bind as {dn} failed: {e}"))?;
    }
    Ok(ldap)
}

/// Attribute values, matching the name case-insensitively (servers differ).
fn attr<'a>(e: &'a SearchEntry, name: &str) -> &'a [String] {
    e.attrs.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_slice()).unwrap_or(&[])
}

async fn paged_search(ldap: &mut Ldap, base: &str, filter: &str, attrs: Vec<String>) -> anyhow::Result<Vec<SearchEntry>> {
    let adapters: Vec<Box<dyn Adapter<String, Vec<String>>>> = vec![Box::new(EntriesOnly::new()), Box::new(PagedResults::new(PAGE_SIZE))];
    let mut stream = ldap.streaming_search_with(adapters, base, Scope::Subtree, filter, attrs).await?;
    let mut out = Vec::new();
    while let Some(entry) = stream.next().await? {
        out.push(SearchEntry::construct(entry));
    }
    stream.finish().await.success()?;
    Ok(out)
}

async fn fetch_users(ldap: &mut Ldap, c: &LdapConfig) -> anyhow::Result<Vec<DirUser>> {
    let attrs = vec![c.attr_email.clone(), c.attr_name.clone(), "cn".into(), c.attr_member_of.clone(), c.attr_disabled.clone()];
    let entries = paged_search(ldap, &c.user_base, &c.user_filter, attrs).await?;
    Ok(entries
        .iter()
        .map(|e| DirUser {
            dn: normalize_dn(&e.dn),
            email: attr(e, &c.attr_email).first().map(|m| m.trim().to_lowercase()).filter(|m| m.contains('@')),
            name: attr(e, &c.attr_name).first().or_else(|| attr(e, "cn").first()).map(|n| n.trim().to_string()),
            disabled: is_disabled(&c.attr_disabled, attr(e, &c.attr_disabled)),
            groups: attr(e, &c.attr_member_of).iter().map(|g| normalize_dn(g)).collect(),
        })
        .collect())
}

/// Member DNs of a group (None = the group doesn't exist). Follows AD's
/// ranged retrieval ("member;range=0-1499") for big groups.
async fn group_members(ldap: &mut Ldap, c: &LdapConfig, dn: &str) -> anyhow::Result<Option<Vec<String>>> {
    let mut out = Vec::new();
    let mut want = vec![c.attr_member.clone(), "uniqueMember".to_string()];
    for _ in 0..1000 {
        let res = ldap.search(dn, Scope::Base, "(objectClass=*)", want.clone()).await?;
        if res.1.rc == 32 {
            return Ok(None); // noSuchObject
        }
        let (entries, _) = res.success()?;
        let Some(entry) = entries.into_iter().next() else { return Ok(None) };
        let e = SearchEntry::construct(entry);
        let mut next = None;
        for (k, vals) in &e.attrs {
            let lower = k.to_ascii_lowercase();
            let member = c.attr_member.to_ascii_lowercase();
            if lower == member || lower == "uniquemember" {
                out.extend(vals.iter().cloned());
            } else if let Some(range) = lower.strip_prefix(&format!("{member};range=")) {
                out.extend(vals.iter().cloned());
                if let Some((_, hi)) = range.split_once('-') {
                    if let Ok(hi) = hi.parse::<u64>() {
                        next = Some(format!("{};range={}-*", c.attr_member, hi + 1));
                    }
                }
            }
        }
        match next {
            Some(n) => want = vec![n],
            None => break,
        }
    }
    // uniqueMember may carry an optional "#'0101'B" uid suffix
    Ok(Some(out.into_iter().map(|m| m.split("#'").next().unwrap_or("").to_string()).collect()))
}

// ---- the sync ------------------------------------------------------------------------------

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    users_seen: usize,
    provisioned: usize,
    added: usize,
    removed: usize,
    role_changes: usize,
    channel_adds: usize,
    channel_removals: usize,
    deactivated: usize,
    reactivated: usize,
    kept_on_hold: usize,
    missing_groups: Vec<String>,
    warnings: Vec<String>,
    #[serde(skip)]
    touched: BTreeSet<String>,
    #[serde(skip)]
    users_touched: BTreeSet<String>,
}

async fn load_maps(db: &PgPool) -> Result<Vec<MapRow>, sqlx::Error> {
    let rows: Vec<(String, String, String, Vec<String>)> =
        sqlx::query_as("SELECT workspace_id, group_dn, role, channel_ids FROM ldap_group_maps ORDER BY created_at").fetch_all(db).await?;
    Ok(rows
        .into_iter()
        .map(|(workspace_id, group_dn, role, channel_ids)| MapRow { workspace_id, group_dn, role, channel_ids })
        .collect())
}

/// Run one sync now (scheduled, or an admin's "Sync now"). Only one runs at
/// a time across the cluster.
pub async fn sync_now(st: &AppState, trigger: &str) -> anyhow::Result<Value> {
    let c = st.cfg.ldap.clone().ok_or_else(|| anyhow::anyhow!("Directory sync is not set up (LDAP_URL)"))?;
    // the session lock lives on a dedicated direct connection (DATABASE_DIRECT_URL),
    // never a pooled one a transaction pooler could hand to someone else
    let mut conn = {
        use sqlx::Connection;
        sqlx::PgConnection::connect_with(&crate::db::direct_options(&st.db)).await?
    };
    let key = crate::cluster::lock_key("ldap-sync-run");
    let got: bool = sqlx::query_scalar("SELECT pg_try_advisory_lock($1)").bind(key).fetch_one(&mut conn).await?;
    if !got {
        anyhow::bail!("A directory sync is already running");
    }
    let run_id: i64 = sqlx::query_scalar("INSERT INTO ldap_sync_runs (started_at, trigger) VALUES ($1,$2) RETURNING id")
        .bind(now_ms())
        .bind(trigger)
        .fetch_one(&st.db)
        .await?;
    let mut summary = Summary::default();
    let res = match tokio::time::timeout(RUN_TIMEOUT, run(st, &c, &mut summary)).await {
        Ok(r) => r,
        Err(_) => Err(anyhow::anyhow!("timed out after {} s", RUN_TIMEOUT.as_secs())),
    };
    // the lock belongs to this session: release it, or drop the session
    let _ = sqlx::query("SELECT pg_advisory_unlock($1)").bind(key).execute(&mut conn).await;
    // closing the session releases the lock in any case
    {
        use sqlx::Connection;
        let _ = conn.close().await;
    }
    for ws in &summary.touched {
        st.hub.publish(&st.db, ws, &summary.users_touched.iter().cloned().collect::<Vec<_>>(), None).await;
    }
    let value = serde_json::to_value(&summary)?;
    let err = res.as_ref().err().map(|e| format!("{e:#}"));
    sqlx::query("UPDATE ldap_sync_runs SET finished_at = $2, ok = $3, summary = $4, error = $5 WHERE id = $1")
        .bind(run_id)
        .bind(now_ms())
        .bind(err.is_none() && summary.warnings.is_empty())
        .bind(&value)
        .bind(err.clone().or_else(|| (!summary.warnings.is_empty()).then(|| summary.warnings.join("; "))))
        .execute(&st.db)
        .await?;
    // keep the last 200 runs
    sqlx::query("DELETE FROM ldap_sync_runs WHERE id <= (SELECT id FROM ldap_sync_runs ORDER BY id DESC OFFSET 200 LIMIT 1)")
        .execute(&st.db)
        .await?;
    audit_at(&st.db, None, "ldap.sync", json!({ "trigger": trigger, "summary": value, "error": err }), None, None).await;
    res.map(|_| value)
}

struct Account {
    id: String,
    deactivated: bool,
    deactivated_by: Option<String>,
}

async fn run(st: &AppState, c: &LdapConfig, s: &mut Summary) -> anyhow::Result<()> {
    let maps = load_maps(&st.db).await?;
    let mut ldap = connect(c).await?;
    let mut users = fetch_users(&mut ldap, c).await?;
    if users.is_empty() {
        anyhow::bail!("the directory returned no users - check LDAP_USER_BASE_DN and LDAP_USER_FILTER");
    }
    let by_dn: HashMap<String, usize> = users.iter().enumerate().map(|(i, u)| (u.dn.clone(), i)).collect();
    let group_dns: BTreeSet<String> = maps.iter().map(|m| m.group_dn.clone()).collect();
    let mut missing: BTreeSet<String> = BTreeSet::new();
    for g in &group_dns {
        match group_members(&mut ldap, c, g).await? {
            None => {
                missing.insert(g.clone());
            }
            Some(members) => {
                for m in members {
                    if let Some(&i) = by_dn.get(&normalize_dn(&m)) {
                        users[i].groups.insert(g.clone());
                    }
                }
            }
        }
    }
    let _ = ldap.unbind().await;
    s.users_seen = users.len();
    s.missing_groups = missing.iter().cloned().collect();
    if !missing.is_empty() {
        s.warnings.push(format!("group(s) not found in the directory: {} (no one was removed in those workspaces)", s.missing_groups.join(", ")));
    }
    // workspaces where a mapped group is missing: never remove anyone there
    let frozen: HashSet<String> = maps.iter().filter(|m| missing.contains(&m.group_dn)).map(|m| m.workspace_id.clone()).collect();

    let mut accounts: HashMap<String, Account> = sqlx::query_as::<_, (String, String, Option<i64>, Option<String>)>(
        "SELECT id, email, deactivated_at, deactivated_by FROM users",
    )
    .fetch_all(&st.db)
    .await?
    .into_iter()
    .map(|(id, email, at, by)| (email.to_lowercase(), Account { id, deactivated: at.is_some(), deactivated_by: by }))
    .collect();

    if c.deactivate_disabled {
        for u in &users {
            if let Some(a) = u.email.as_ref().and_then(|e| accounts.get_mut(e)) {
                account_state(st, u, a, s).await?;
            }
        }
    }
    let disabled: HashSet<String> = users.iter().filter(|u| u.disabled).filter_map(|u| u.email.clone()).collect();

    let desired = plan(&maps, &users);
    let ws_channels = workspace_channels(&st.db, &maps).await?;
    for ((ws, email), d) in &desired {
        let uid = match accounts.get(email) {
            Some(a) => a.id.clone(),
            None if c.provision => {
                let id = provision(st, email, d.name.as_deref()).await?;
                s.provisioned += 1;
                accounts.insert(email.clone(), Account { id: id.clone(), deactivated: false, deactivated_by: None });
                id
            }
            None => continue,
        };
        let empty = HashSet::new();
        ensure_member(st, ws, &uid, email, d, ws_channels.get(ws).unwrap_or(&empty), s).await?;
    }
    remove_stale(st, c, &desired, &disabled, &frozen, s).await?;
    Ok(())
}

/// Disable / re-enable the OpenPing account to match the directory.
async fn account_state(st: &AppState, u: &DirUser, a: &mut Account, s: &mut Summary) -> anyhow::Result<()> {
    let now = now_ms();
    if u.disabled && !a.deactivated {
        sqlx::query("UPDATE users SET deactivated_at = $2, deactivated_by = 'ldap', sessions_valid_after = $3 WHERE id = $1")
            .bind(&a.id)
            .bind(now)
            .bind(now / 1000 + 1)
            .execute(&st.db)
            .await?;
        st.hub.sessions_changed(&st.db).await;
        a.deactivated = true;
        a.deactivated_by = Some("ldap".into());
        s.deactivated += 1;
        s.users_touched.insert(a.id.clone());
        audit_at(&st.db, None, "ldap.user_deactivated", json!({ "userId": a.id, "email": u.email, "dn": u.dn }), None, None).await;
        // open apps notice right away (their next request is refused)
        st.hub.publish_direct(&st.db, std::slice::from_ref(&a.id), json!({ "type": "invalidate" })).await;
    } else if !u.disabled && a.deactivated && a.deactivated_by.as_deref() == Some("ldap") {
        sqlx::query("UPDATE users SET deactivated_at = NULL, deactivated_by = NULL WHERE id = $1 AND deactivated_by = 'ldap'")
            .bind(&a.id)
            .execute(&st.db)
            .await?;
        st.hub.sessions_changed(&st.db).await;
        a.deactivated = false;
        a.deactivated_by = None;
        s.reactivated += 1;
        audit_at(&st.db, None, "ldap.user_reactivated", json!({ "userId": a.id, "email": u.email, "dn": u.dn }), None, None).await;
    }
    Ok(())
}

/// An account for someone who has never signed in: no usable password
/// ("!sso"); their first SSO sign-in links it by email.
async fn provision(st: &AppState, email: &str, name: Option<&str>) -> anyhow::Result<String> {
    let id = new_id();
    sqlx::query("INSERT INTO users (id, created_at, name, email, password_hash) VALUES ($1,$2,$3,$4,'!sso')")
        .bind(&id)
        .bind(now_ms())
        .bind(name.unwrap_or(email))
        .bind(email)
        .execute(&st.db)
        .await?;
    audit_at(&st.db, None, "ldap.user_provisioned", json!({ "userId": id, "email": email }), None, None).await;
    Ok(id)
}

/// Channel ids per workspace, for checking the mapped ones still exist there.
async fn workspace_channels(db: &PgPool, maps: &[MapRow]) -> Result<HashMap<String, HashSet<String>>, sqlx::Error> {
    let wss: Vec<String> = maps.iter().map(|m| m.workspace_id.clone()).collect::<BTreeSet<_>>().into_iter().collect();
    let rows: Vec<(String, String)> =
        sqlx::query_as("SELECT workspace_id, id FROM channels WHERE workspace_id = ANY($1) AND archived_at IS NULL").bind(&wss).fetch_all(db).await?;
    let mut out: HashMap<String, HashSet<String>> = HashMap::new();
    for (ws, id) in rows {
        out.entry(ws).or_default().insert(id);
    }
    Ok(out)
}

async fn ensure_member(
    st: &AppState,
    ws: &str,
    uid: &str,
    email: &str,
    d: &Desired,
    channels: &HashSet<String>,
    s: &mut Summary,
) -> anyhow::Result<()> {
    let db = &st.db;
    let now = now_ms();
    let existing: Option<(String, String, bool)> = sqlx::query_as(
        "SELECT m.id, m.role, s.member_id IS NOT NULL FROM members m LEFT JOIN ldap_synced_members s ON s.member_id = m.id
          WHERE m.workspace_id = $1 AND m.user_id = $2",
    )
    .bind(ws)
    .bind(uid)
    .fetch_optional(db)
    .await?;
    let member_id = match existing {
        None => {
            let id = new_id();
            let mut tx = db.begin().await?;
            sqlx::query("INSERT INTO members (id, created_at, user_id, workspace_id, role) VALUES ($1,$2,$3,$4,$5)")
                .bind(&id)
                .bind(now)
                .bind(uid)
                .bind(ws)
                .bind(&d.role)
                .execute(&mut *tx)
                .await?;
            sqlx::query("INSERT INTO ldap_synced_members (member_id, workspace_id, user_id, created_at) VALUES ($1,$2,$3,$4)")
                .bind(&id)
                .bind(ws)
                .bind(uid)
                .bind(now)
                .execute(&mut *tx)
                .await?;
            // like any new member: #general
            sqlx::query(
                "INSERT INTO channel_members (channel_id, member_id, joined_at)
                 SELECT id, $2, $3 FROM channels WHERE workspace_id = $1 AND name = 'general' AND NOT is_private ON CONFLICT DO NOTHING",
            )
            .bind(ws)
            .bind(&id)
            .bind(now)
            .execute(&mut *tx)
            .await?;
            tx.commit().await?;
            s.added += 1;
            s.touched.insert(ws.to_string());
            s.users_touched.insert(uid.to_string());
            audit_at(db, None, "ldap.member_added", json!({ "userId": uid, "email": email, "role": d.role, "memberId": id }), Some(ws), None).await;
            id
        }
        Some((id, role, synced)) => {
            // roles of memberships an admin made by hand are the admin's business
            if synced && role != d.role {
                sqlx::query("UPDATE members SET role = $2 WHERE id = $1").bind(&id).bind(&d.role).execute(db).await?;
                s.role_changes += 1;
                s.touched.insert(ws.to_string());
                s.users_touched.insert(uid.to_string());
                audit_at(db, None, "ldap.member_role", json!({ "userId": uid, "email": email, "from": role, "to": d.role }), Some(ws), None).await;
            }
            id
        }
    };
    for ch in d.channels.iter().filter(|c| channels.contains(*c)) {
        let mut tx = db.begin().await?;
        let added = sqlx::query("INSERT INTO channel_members (channel_id, member_id, joined_at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING")
            .bind(ch)
            .bind(&member_id)
            .bind(now)
            .execute(&mut *tx)
            .await?
            .rows_affected();
        if added == 1 {
            sqlx::query("INSERT INTO ldap_synced_channel_members (channel_id, member_id, created_at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING")
                .bind(ch)
                .bind(&member_id)
                .bind(now)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        if added == 1 {
            s.channel_adds += 1;
            s.touched.insert(ws.to_string());
            s.users_touched.insert(uid.to_string());
            audit_at(db, None, "ldap.channel_added", json!({ "userId": uid, "email": email, "channelId": ch }), Some(ws), None).await;
        }
    }
    Ok(())
}

/// Undo what the sync added for people no longer in the mapped groups.
async fn remove_stale(
    st: &AppState,
    c: &LdapConfig,
    desired: &BTreeMap<(String, String), Desired>,
    disabled: &HashSet<String>,
    frozen: &HashSet<String>,
    s: &mut Summary,
) -> anyhow::Result<()> {
    let db = &st.db;
    let keep = |ws: &str, email: &str| frozen.contains(ws) || disabled.contains(email);

    // channel memberships first (they don't delete anything)
    let rows: Vec<(String, String, String, String, String)> = sqlx::query_as(
        "SELECT t.channel_id, t.member_id, m.workspace_id, u.id, lower(u.email) FROM ldap_synced_channel_members t
           JOIN members m ON m.id = t.member_id JOIN users u ON u.id = m.user_id",
    )
    .fetch_all(db)
    .await?;
    for (ch, member, ws, uid, email) in rows {
        let wanted = desired.get(&(ws.clone(), email.clone())).is_some_and(|d| d.channels.contains(&ch));
        if wanted || keep(&ws, &email) {
            continue;
        }
        let mut tx = db.begin().await?;
        sqlx::query("DELETE FROM channel_members WHERE channel_id = $1 AND member_id = $2").bind(&ch).bind(&member).execute(&mut *tx).await?;
        sqlx::query("DELETE FROM ldap_synced_channel_members WHERE channel_id = $1 AND member_id = $2").bind(&ch).bind(&member).execute(&mut *tx).await?;
        tx.commit().await?;
        s.channel_removals += 1;
        s.touched.insert(ws.clone());
        s.users_touched.insert(uid.clone());
        audit_at(db, None, "ldap.channel_removed", json!({ "userId": uid, "email": email, "channelId": ch }), Some(&ws), None).await;
    }

    // workspace memberships the sync created
    let rows: Vec<(String, String, String, String)> = sqlx::query_as(
        "SELECT s.member_id, m.workspace_id, u.id, lower(u.email) FROM ldap_synced_members s
           JOIN members m ON m.id = s.member_id JOIN users u ON u.id = m.user_id",
    )
    .fetch_all(db)
    .await?;
    let stale: Vec<_> = rows.into_iter().filter(|(_, ws, _, email)| !desired.contains_key(&(ws.clone(), email.clone())) && !keep(ws, email)).collect();
    if stale.len() > c.max_removals {
        s.warnings.push(format!(
            "{} memberships would be removed, more than LDAP_MAX_REMOVALS ({}); none were removed. Check the directory and group mappings, or raise the limit.",
            stale.len(),
            c.max_removals
        ));
        return Ok(());
    }
    for (member, ws, uid, email) in stale {
        let held: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM legal_holds WHERE member_id = $1 AND released_at IS NULL)")
            .bind(&member)
            .fetch_one(db)
            .await?;
        if held {
            s.kept_on_hold += 1;
            audit_at(db, None, "ldap.member_kept", json!({ "userId": uid, "email": email, "reason": "legal hold" }), Some(&ws), None).await;
            continue;
        }
        sqlx::query("DELETE FROM members WHERE id = $1").bind(&member).execute(db).await?;
        s.removed += 1;
        s.touched.insert(ws.clone());
        s.users_touched.insert(uid.clone());
        audit_at(db, None, "ldap.member_removed", json!({ "userId": uid, "email": email, "memberId": member }), Some(&ws), None).await;
    }
    Ok(())
}

/// Scheduled sync on one node of the cluster.
pub fn spawn(st: AppState) {
    let Some(c) = st.cfg.ldap.clone() else { return };
    if c.interval_mins == 0 {
        tracing::info!("directory sync: scheduled runs off (LDAP_SYNC_INTERVAL_MINS=0)");
        return;
    }
    tokio::spawn(async move {
        // let startup settle (migrations, other nodes)
        tokio::time::sleep(Duration::from_secs(20)).await;
        loop {
            if crate::cluster::is_leader("ldap-sync").await {
                if let Err(e) = sync_now(&st, "schedule").await {
                    tracing::error!("directory sync failed: {e:#}");
                }
            }
            tokio::time::sleep(Duration::from_secs(c.interval_mins * 60)).await;
        }
    });
}

// ---- admin RPC (routed from rpc.rs after the admin check) ----------------------------------

fn bad(m: &str) -> ApiError {
    ApiError::BadRequest(m.into())
}

/// Returns (value, changed): `changed` makes rpc.rs audit the call and
/// refresh the workspace.
pub async fn admin_rpc(st: &AppState, admin: &str, ws: &str, name: &str, a: Value) -> ApiResult<(Value, bool)> {
    let db = &st.db;
    let cfg = st.cfg.ldap.as_ref();
    if name == "ldap.status" {
        let Some(c) = cfg else { return Ok((json!({ "enabled": false }), false)) };
        let maps: Vec<(String, String, String, Vec<String>)> =
            sqlx::query_as("SELECT id, group_dn, role, channel_ids FROM ldap_group_maps WHERE workspace_id = $1 ORDER BY created_at")
                .bind(ws)
                .fetch_all(db)
                .await?;
        let maps: Vec<Value> =
            maps.into_iter().map(|(id, dn, role, ch)| json!({ "id": id, "groupDn": dn, "role": role, "channelIds": ch })).collect();
        let synced: i64 = sqlx::query_scalar("SELECT count(*) FROM ldap_synced_members WHERE workspace_id = $1").bind(ws).fetch_one(db).await?;
        let runs: Vec<(i64, i64, Option<i64>, String, Option<bool>, Value, Option<String>)> = sqlx::query_as(
            "SELECT id, started_at, finished_at, trigger, ok, summary, error FROM ldap_sync_runs ORDER BY id DESC LIMIT 10",
        )
        .fetch_all(db)
        .await?;
        let runs: Vec<Value> = runs
            .into_iter()
            .map(|(id, started, finished, trigger, ok, summary, error)| {
                json!({ "id": id, "startedAt": started, "finishedAt": finished, "trigger": if trigger == "schedule" { "schedule" } else { "admin" }, "ok": ok, "summary": summary, "error": error })
            })
            .collect();
        return Ok((
            json!({
                "enabled": true,
                "server": c.url,
                "intervalMins": c.interval_mins,
                "provision": c.provision,
                "maxRemovals": c.max_removals,
                "syncedMembers": synced,
                "maps": maps,
                "runs": runs,
            }),
            false,
        ));
    }
    let c = cfg.ok_or_else(|| bad("Directory sync is not set up (LDAP_URL)"))?;
    match name {
        "ldap.searchGroups" => {
            #[derive(Deserialize)]
            struct A {
                query: Option<String>,
            }
            let a: A = serde_json::from_value(a)?;
            let q = a.query.unwrap_or_default();
            let filter = if q.trim().is_empty() {
                c.group_filter.clone()
            } else {
                format!("(&{}(cn=*{}*))", c.group_filter, escape_filter(q.trim()))
            };
            let mut ldap = connect(c).await.map_err(|e| bad(&format!("Can't reach the directory: {e}")))?;
            let found = paged_search(&mut ldap, &c.group_base, &filter, vec!["cn".into(), "description".into()])
                .await
                .map_err(|e| bad(&format!("Directory search failed: {e}")))?;
            let _ = ldap.unbind().await;
            let groups: Vec<Value> = found
                .iter()
                .take(200)
                .map(|e| json!({ "dn": normalize_dn(&e.dn), "name": attr(e, "cn").first(), "description": attr(e, "description").first() }))
                .collect();
            Ok((json!(groups), false))
        }
        "ldap.saveMap" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A {
                id: Option<String>,
                group_dn: String,
                role: String,
                #[serde(default)]
                channel_ids: Vec<String>,
            }
            let a: A = serde_json::from_value(a)?;
            let dn = normalize_dn(&a.group_dn);
            if dn.is_empty() || !dn.contains('=') || dn.len() > 1000 {
                return Err(bad("Enter the group's distinguished name, like cn=OpenPing-Users,ou=Groups,dc=company,dc=example"));
            }
            if !matches!(a.role.as_str(), "admin" | "member" | "guest") {
                return Err(bad("Invalid role"));
            }
            let channels: Vec<String> = a.channel_ids.into_iter().collect::<BTreeSet<_>>().into_iter().collect();
            let known: i64 = sqlx::query_scalar("SELECT count(*) FROM channels WHERE workspace_id = $1 AND id = ANY($2)")
                .bind(ws)
                .bind(&channels)
                .fetch_one(db)
                .await?;
            if known as usize != channels.len() {
                return Err(bad("Unknown channel"));
            }
            let id = match a.id {
                Some(id) => {
                    let n = sqlx::query("UPDATE ldap_group_maps SET group_dn = $3, role = $4, channel_ids = $5 WHERE id = $1 AND workspace_id = $2")
                        .bind(&id)
                        .bind(ws)
                        .bind(&dn)
                        .bind(&a.role)
                        .bind(&channels)
                        .execute(db)
                        .await
                        .map_err(dup)?
                        .rows_affected();
                    if n == 0 {
                        return Err(ApiError::NotFound("Mapping not found".into()));
                    }
                    id
                }
                None => {
                    let id = new_id();
                    sqlx::query("INSERT INTO ldap_group_maps (id, created_at, created_by, workspace_id, group_dn, role, channel_ids) VALUES ($1,$2,$3,$4,$5,$6,$7)")
                        .bind(&id)
                        .bind(now_ms())
                        .bind(admin)
                        .bind(ws)
                        .bind(&dn)
                        .bind(&a.role)
                        .bind(&channels)
                        .execute(db)
                        .await
                        .map_err(dup)?;
                    id
                }
            };
            Ok((json!(id), true))
        }
        "ldap.removeMap" => {
            #[derive(Deserialize)]
            struct A {
                id: String,
            }
            let a: A = serde_json::from_value(a)?;
            let n = sqlx::query("DELETE FROM ldap_group_maps WHERE id = $1 AND workspace_id = $2").bind(&a.id).bind(ws).execute(db).await?.rows_affected();
            if n == 0 {
                return Err(ApiError::NotFound("Mapping not found".into()));
            }
            Ok((json!(true), true))
        }
        "ldap.syncNow" => match sync_now(st, admin).await {
            Ok(v) => Ok((v, true)),
            Err(e) => Err(bad(&format!("Sync failed: {e:#}"))),
        },
        _ => Err(ApiError::NotFound(format!("Unknown function {name}"))),
    }
}

fn dup(e: sqlx::Error) -> ApiError {
    match &e {
        sqlx::Error::Database(d) if d.is_unique_violation() => bad("This group is already mapped in this workspace"),
        _ => e.into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dn_normalization() {
        assert_eq!(normalize_dn("CN=Ops Team , OU=Groups,DC=Company,DC=Example"), "cn=ops team,ou=groups,dc=company,dc=example");
        assert_eq!(normalize_dn("cn=Smith\\, John,ou=People"), "cn=smith\\, john,ou=people");
        assert_eq!(normalize_dn(""), "");
    }

    #[test]
    fn filter_escaping() {
        assert_eq!(escape_filter("a*b(c)\\"), "a\\2ab\\28c\\29\\5c");
    }

    #[test]
    fn disabled_flags() {
        assert!(is_disabled("userAccountControl", &["514".into()]));
        assert!(!is_disabled("userAccountControl", &["512".into()]));
        assert!(!is_disabled("userAccountControl", &[]));
        assert!(is_disabled("employeeType", &["Disabled".into()]));
        assert!(is_disabled("nsAccountLock", &["TRUE".into()]));
        assert!(!is_disabled("employeeType", &["staff".into()]));
    }

    fn user(email: &str, groups: &[&str], disabled: bool) -> DirUser {
        DirUser {
            dn: format!("uid={email}"),
            email: Some(email.into()),
            name: Some(email.into()),
            disabled,
            groups: groups.iter().map(|g| g.to_string()).collect(),
        }
    }

    #[test]
    fn plan_takes_highest_role_and_all_channels() {
        let maps = vec![
            MapRow { workspace_id: "ws".into(), group_dn: "cn=staff".into(), role: "member".into(), channel_ids: vec!["c1".into()] },
            MapRow { workspace_id: "ws".into(), group_dn: "cn=admins".into(), role: "admin".into(), channel_ids: vec!["c2".into()] },
            MapRow { workspace_id: "ws2".into(), group_dn: "cn=staff".into(), role: "guest".into(), channel_ids: vec![] },
        ];
        let users = vec![
            user("a@x", &["cn=staff", "cn=admins"], false),
            user("b@x", &["cn=staff"], false),
            user("c@x", &["cn=staff"], true),
            user("d@x", &["cn=other"], false),
        ];
        let p = plan(&maps, &users);
        let a = &p[&("ws".to_string(), "a@x".to_string())];
        assert_eq!(a.role, "admin");
        assert_eq!(a.channels.iter().cloned().collect::<Vec<_>>(), vec!["c1", "c2"]);
        assert_eq!(p[&("ws".to_string(), "b@x".to_string())].role, "member");
        assert_eq!(p[&("ws2".to_string(), "b@x".to_string())].role, "guest");
        // disabled accounts and people outside mapped groups get nothing
        assert!(!p.keys().any(|(_, e)| e == "c@x" || e == "d@x"));
        assert_eq!(p.len(), 4);
    }
}
