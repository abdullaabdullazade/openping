-- Granular admin roles (Mattermost "system roles" / "permission schemes").
-- Every member keeps one base role in members.role (admin / member / guest,
-- unchanged); custom roles only ADD permissions on top of a 'member' base.
-- The permission names are a fixed catalogue in server/src/perms.rs.

-- custom roles, e.g. "Compliance officer" = view_audit_log + export_data + manage_legal_hold
CREATE TABLE custom_roles (
    id           TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name         TEXT NOT NULL,
    description  TEXT NOT NULL DEFAULT '',
    permissions  TEXT[] NOT NULL DEFAULT '{}',
    created_at   BIGINT NOT NULL,
    created_by   TEXT REFERENCES members(id) ON DELETE SET NULL,
    UNIQUE (workspace_id, name)
);

CREATE TABLE member_roles (
    member_id  TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    role_id    TEXT NOT NULL REFERENCES custom_roles(id) ON DELETE CASCADE,
    granted_at BIGINT NOT NULL,
    granted_by TEXT REFERENCES members(id) ON DELETE SET NULL,
    PRIMARY KEY (member_id, role_id)
);
CREATE INDEX member_roles_role_idx ON member_roles(role_id);

-- the built-in 'member' role's permissions for this workspace (NULL = defaults);
-- 'admin' (everything) and 'guest' (nothing extra) are fixed
ALTER TABLE workspaces ADD COLUMN member_permissions TEXT[];

-- per-channel overrides: actions denied in this channel to everyone without
-- manage_channels (thread_replies / reactions / mention_channel)
ALTER TABLE channels ADD COLUMN denied_actions TEXT[] NOT NULL DEFAULT '{}';
