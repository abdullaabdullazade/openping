//! Granular permissions (Mattermost-style system roles + custom roles).
//!
//! Model: every member has exactly one *base role* (`members.role`):
//! - `admin`  — every permission, always (can't be edited, so nobody locks the
//!   workspace out of its own settings);
//! - `member` — a default set, editable per workspace (`workspaces.member_permissions`);
//! - `guest`  — no permissions; guests additionally keep their structural
//!   limits (only the channels they were added to, no DMs with strangers…),
//!   which live in rpc.rs and are not permissions.
//!
//! Members (never guests) can additionally hold any number of *custom roles*
//! that only ADD permissions ("Compliance officer", "Helpdesk"). This keeps the
//! guest/member/admin semantics exactly as before, while letting a regulated org
//! delegate narrow admin duties without handing out full admin.
//!
//! Escalation rules (enforced in rpc/governance.rs and rpc.rs):
//! - you can only grant (put into a role, assign a role, set a base role)
//!   permissions you hold yourself;
//! - you can't change a role or a person that holds more than you do;
//! - at least one member must keep `manage_roles`.

use serde::Serialize;
use sqlx::PgPool;

macro_rules! perms {
    ($($v:ident = $name:literal, $group:literal, $label:literal;)*) => {
        #[derive(Clone, Copy, Debug, PartialEq, Eq)]
        pub enum Perm { $($v,)* }
        impl Perm {
            pub const ALL: &'static [Perm] = &[$(Perm::$v,)*];
            pub fn name(self) -> &'static str { match self { $(Perm::$v => $name,)* } }
            pub fn group(self) -> &'static str { match self { $(Perm::$v => $group,)* } }
            pub fn label(self) -> &'static str { match self { $(Perm::$v => $label,)* } }
            pub fn from_name(s: &str) -> Option<Perm> { match s { $($name => Some(Perm::$v),)* _ => None } }
        }
    };
}

// The catalogue: one entry per action rpc.rs used to gate on role.
perms! {
    ManageWorkspace = "manage_workspace", "Workspace", "Rename the workspace";
    DeleteWorkspace = "delete_workspace", "Workspace", "Delete the workspace";
    ManageMembers = "manage_members", "Workspace", "Change account types and remove members";
    InviteMembers = "invite_members", "Workspace", "Invite members by email and reset the join link";
    InviteGuests = "invite_guests", "Workspace", "Invite guests into chosen channels";
    ManageRoles = "manage_roles", "Workspace", "Create roles and assign them";
    ManageSecurity = "manage_security", "Security & compliance", "Two-factor requirement, sessions, IP allowlist, sign people out";
    ManageRetention = "manage_retention", "Security & compliance", "Message retention policy";
    ManageLegalHold = "manage_legal_hold", "Security & compliance", "Place and release legal holds";
    ViewAuditLog = "view_audit_log", "Security & compliance", "View the audit log";
    ExportData = "export_data", "Security & compliance", "Export all messages";
    ManageClassifications = "manage_classifications", "Security & compliance", "Classification labels";
    ManageTerms = "manage_terms", "Security & compliance", "Terms of service and who accepted them";
    ManageAnnouncements = "manage_announcements", "Workspace", "Announcement banner";
    ManageIntegrations = "manage_integrations", "Workspace", "Incoming webhooks";
    ManageFederation = "manage_federation", "Workspace", "Shared channels with other OpenPing servers";
    ManageChannels = "manage_channels", "Moderation", "Rename, delete, change privacy, members and posting rules of any channel";
    ArchiveChannels = "archive_channels", "Moderation", "Archive and unarchive any channel";
    DeleteOthersMessages = "delete_others_messages", "Moderation", "Delete other people's messages";
    ManageEmoji = "manage_emoji", "Moderation", "Remove anyone's custom emoji";
    ManageUserGroups = "manage_user_groups", "Moderation", "Edit and delete anyone's user groups";
    PostInAnnouncement = "post_in_announcement", "Moderation", "Post in announcement-only channels";
    CreatePublicChannel = "create_public_channel", "Everyday", "Create public channels";
    CreatePrivateChannel = "create_private_channel", "Everyday", "Create private channels";
    AddChannelMembers = "add_channel_members", "Everyday", "Add people to channels they're in";
    CreateUserGroups = "create_user_groups", "Everyday", "Create user groups";
    AddEmoji = "add_emoji", "Everyday", "Add custom emoji";
}

/// What a regular member could do before roles existed.
pub const MEMBER_DEFAULT: &[Perm] = &[
    Perm::CreatePublicChannel,
    Perm::CreatePrivateChannel,
    Perm::AddChannelMembers,
    Perm::CreateUserGroups,
    Perm::AddEmoji,
];

/// A set of permissions (bit i = Perm::ALL[i]).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct PermSet(u64);

impl PermSet {
    pub fn all() -> Self {
        Self::of(Perm::ALL.iter().copied())
    }
    pub fn of(it: impl IntoIterator<Item = Perm>) -> Self {
        Self(it.into_iter().fold(0, |acc, p| acc | (1 << p as u64)))
    }
    /// Unknown names are ignored (a permission removed from the catalogue grants nothing).
    pub fn from_names<S: AsRef<str>>(names: &[S]) -> Self {
        Self::of(names.iter().filter_map(|n| Perm::from_name(n.as_ref())))
    }
    pub fn has(self, p: Perm) -> bool {
        self.0 & (1 << p as u64) != 0
    }
    pub fn union(self, o: Self) -> Self {
        Self(self.0 | o.0)
    }
    pub fn contains(self, o: Self) -> bool {
        self.0 & o.0 == o.0
    }
    #[cfg(test)]
    pub fn is_empty(self) -> bool {
        self.0 == 0
    }
    pub fn iter(self) -> impl Iterator<Item = Perm> {
        Perm::ALL.iter().copied().filter(move |p| self.has(*p))
    }
    pub fn names(self) -> Vec<&'static str> {
        self.iter().map(Perm::name).collect()
    }
}

/// Permissions a base role starts with (before custom roles).
pub fn base(role: &str, member_override: Option<&[String]>) -> PermSet {
    match role {
        "admin" => PermSet::all(),
        "member" => member_override.map(PermSet::from_names).unwrap_or_else(|| PermSet::of(MEMBER_DEFAULT.iter().copied())),
        // guests (and anything unknown) get nothing
        _ => PermSet::default(),
    }
}

/// Effective permissions: base role ∪ custom roles (custom roles never apply to guests).
pub fn effective<S: AsRef<str>>(role: &str, member_override: Option<&[String]>, custom: &[S]) -> PermSet {
    let b = base(role, member_override);
    if role == "member" { b.union(PermSet::from_names(custom)) } else { b }
}

/// The member's effective permissions, from the database.
pub async fn load(db: &PgPool, member_id: &str, workspace_id: &str, role: &str) -> sqlx::Result<PermSet> {
    if role != "member" {
        return Ok(base(role, None));
    }
    let (over, custom): (Option<Vec<String>>, Vec<String>) = sqlx::query_as(
        "SELECT (SELECT member_permissions FROM workspaces WHERE id = $2),
                ARRAY(SELECT DISTINCT p FROM member_roles mr JOIN custom_roles r ON r.id = mr.role_id, unnest(r.permissions) p
                       WHERE mr.member_id = $1 AND r.workspace_id = $2)",
    )
    .bind(member_id)
    .bind(workspace_id)
    .fetch_one(db)
    .await?;
    Ok(effective(role, over.as_deref(), &custom))
}

/// Members of a workspace that hold `perm`, counted in SQL (for "can't remove
/// the last holder"). Runs on any executor so it sees uncommitted changes.
pub async fn holders<'e, E: sqlx::PgExecutor<'e>>(ex: E, workspace_id: &str, perm: Perm) -> sqlx::Result<i64> {
    let defaults: Vec<&str> = MEMBER_DEFAULT.iter().map(|p| p.name()).collect();
    sqlx::query_scalar(
        "SELECT count(*) FROM members m JOIN workspaces w ON w.id = m.workspace_id
          WHERE m.workspace_id = $1
            AND (m.role = 'admin'
                 OR (m.role = 'member' AND ($2 = ANY(COALESCE(w.member_permissions, $3::text[]))
                     OR EXISTS (SELECT 1 FROM member_roles mr JOIN custom_roles r ON r.id = mr.role_id
                                 WHERE mr.member_id = m.id AND $2 = ANY(r.permissions)))))",
    )
    .bind(workspace_id)
    .bind(perm.name())
    .bind(&defaults)
    .fetch_one(ex)
    .await
}

/// Catalogue for the admin UI.
#[derive(Serialize)]
pub struct PermInfo {
    pub name: &'static str,
    pub group: &'static str,
    pub label: &'static str,
}

pub fn catalogue() -> Vec<PermInfo> {
    Perm::ALL.iter().map(|p| PermInfo { name: p.name(), group: p.group(), label: p.label() }).collect()
}

/// Validates role permission names from a request: every name must exist.
pub fn parse_names(names: &[String]) -> Result<PermSet, String> {
    for n in names {
        if Perm::from_name(n).is_none() {
            return Err(format!("Unknown permission \"{n}\""));
        }
    }
    Ok(PermSet::from_names(names))
}

/// Channel-level actions an override can deny (to people without manage_channels).
pub const CHANNEL_ACTIONS: &[&str] = &["thread_replies", "reactions", "mention_channel"];

/// Does this message text use a channel-wide mention?
pub fn mentions_everyone(text: &str) -> bool {
    let t = text.to_lowercase();
    ["@channel", "@here", "@everyone"].iter().any(|m| t.contains(m))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalogue_names_round_trip_and_fit_in_bits() {
        assert!(Perm::ALL.len() <= 64);
        for p in Perm::ALL {
            assert_eq!(Perm::from_name(p.name()), Some(*p));
        }
        assert_eq!(Perm::from_name("root"), None);
    }

    #[test]
    fn built_in_roles_keep_old_behaviour() {
        let admin = effective::<&str>("admin", None, &[]);
        assert_eq!(admin, PermSet::all());
        let member = effective::<&str>("member", None, &[]);
        assert!(member.has(Perm::CreatePublicChannel) && member.has(Perm::AddEmoji) && member.has(Perm::AddChannelMembers));
        for p in [Perm::ManageMembers, Perm::ViewAuditLog, Perm::ExportData, Perm::ManageRoles, Perm::DeleteOthersMessages, Perm::PostInAnnouncement] {
            assert!(!member.has(p), "{p:?}");
        }
        assert!(effective::<&str>("guest", None, &[]).is_empty());
    }

    #[test]
    fn custom_roles_add_to_members_only() {
        let compliance = ["view_audit_log", "export_data", "manage_legal_hold"];
        let m = effective("member", None, &compliance);
        assert!(m.has(Perm::ViewAuditLog) && m.has(Perm::ExportData) && m.has(Perm::ManageLegalHold));
        assert!(!m.has(Perm::ManageRetention) && !m.has(Perm::ManageMembers));
        // a guest never gains permissions from custom roles
        assert!(effective("guest", None, &compliance).is_empty());
        // unknown names grant nothing
        assert_eq!(effective("member", Some(&[]), &["superuser"]), PermSet::default());
    }

    #[test]
    fn member_override_replaces_defaults() {
        let over = vec!["create_public_channel".to_string()];
        let m = effective::<&str>("member", Some(&over), &[]);
        assert!(m.has(Perm::CreatePublicChannel) && !m.has(Perm::CreatePrivateChannel));
        // admins ignore the override
        assert_eq!(effective::<&str>("admin", Some(&over), &[]), PermSet::all());
    }

    #[test]
    fn escalation_is_a_subset_check() {
        let helpdesk = PermSet::of([Perm::ManageMembers, Perm::ManageRoles]);
        assert!(helpdesk.contains(PermSet::of([Perm::ManageMembers])));
        assert!(!helpdesk.contains(PermSet::of([Perm::ManageMembers, Perm::ExportData])));
        assert!(!helpdesk.contains(PermSet::all()));
        assert!(PermSet::all().contains(helpdesk));
    }

    #[test]
    fn parse_rejects_unknown() {
        assert!(parse_names(&["export_data".into()]).is_ok());
        assert!(parse_names(&["export_data".into(), "nope".into()]).is_err());
    }

    #[test]
    fn everyone_mentions() {
        assert!(mentions_everyone("hi @Channel"));
        assert!(mentions_everyone("@here please"));
        assert!(!mentions_everyone("email me at a@b.c"));
    }
}
