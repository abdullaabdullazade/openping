-- Custom terms of service: every version is kept; when a new one is published
-- everybody in the workspace must accept it before using the workspace.
-- terms_version = 0 means the workspace has no terms.
ALTER TABLE workspaces ADD COLUMN terms_version INT NOT NULL DEFAULT 0;

CREATE TABLE terms_versions (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    version      INT NOT NULL,
    body         TEXT NOT NULL,            -- markdown; '' = terms turned off
    created_at   BIGINT NOT NULL,
    created_by   TEXT,                     -- user id (kept if they leave)
    PRIMARY KEY (workspace_id, version)
);

-- who accepted which version, when, from where (auditable / exportable)
CREATE TABLE terms_acceptances (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    version      INT NOT NULL,
    accepted_at  BIGINT NOT NULL,
    ip           TEXT,
    PRIMARY KEY (workspace_id, user_id, version)
);

-- system announcement banner shown at the top of the app (one per workspace)
CREATE TABLE announcement_banners (
    workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
    body         TEXT NOT NULL,
    severity     TEXT NOT NULL DEFAULT 'info' CHECK (severity IN ('info', 'success', 'warning', 'critical')),
    link_url     TEXT,
    link_text    TEXT,
    starts_at    BIGINT,
    ends_at      BIGINT,
    dismissible  BOOLEAN NOT NULL DEFAULT true,
    -- bumps on every save so a changed banner shows again after "dismiss"
    revision     INT NOT NULL DEFAULT 1,
    updated_at   BIGINT NOT NULL,
    updated_by   TEXT
);
