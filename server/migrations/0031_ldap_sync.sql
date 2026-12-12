-- AD / LDAP group sync (server/src/ldap.rs).

-- Deactivated accounts can't sign in and their sessions stop working.
-- `deactivated_by` says who did it ('ldap' = the directory said the account is
-- disabled; the sync only re-enables accounts it disabled itself).
ALTER TABLE users ADD COLUMN IF NOT EXISTS deactivated_at BIGINT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS deactivated_by TEXT;

-- An admin's mapping: members of this directory group belong to the workspace
-- (with this role) and to these channels.
CREATE TABLE ldap_group_maps (
    id           TEXT PRIMARY KEY,
    created_at   BIGINT NOT NULL,
    created_by   TEXT,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    group_dn     TEXT NOT NULL, -- normalized (lowercase, no spaces around , and =)
    role         TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member', 'guest')),
    channel_ids  TEXT[] NOT NULL DEFAULT '{}',
    UNIQUE (workspace_id, group_dn)
);

-- Memberships the sync created. Only these are changed or removed by it;
-- people an admin added by hand are never touched.
CREATE TABLE ldap_synced_members (
    member_id    TEXT PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL,
    user_id      TEXT NOT NULL,
    created_at   BIGINT NOT NULL
);
CREATE INDEX ldap_synced_members_ws_idx ON ldap_synced_members(workspace_id);

CREATE TABLE ldap_synced_channel_members (
    channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    member_id  TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    created_at BIGINT NOT NULL,
    PRIMARY KEY (channel_id, member_id)
);

-- One row per sync run: what changed, or why it failed (admin console).
CREATE TABLE ldap_sync_runs (
    id          BIGSERIAL PRIMARY KEY,
    started_at  BIGINT NOT NULL,
    finished_at BIGINT,
    trigger     TEXT NOT NULL,          -- 'schedule' or the admin's user id
    ok          BOOLEAN,
    summary     JSONB NOT NULL DEFAULT '{}'::jsonb,
    error       TEXT
);
CREATE INDEX ldap_sync_runs_at_idx ON ldap_sync_runs(started_at DESC);
