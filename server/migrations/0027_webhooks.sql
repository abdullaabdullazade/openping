-- Slack "Incoming Webhooks": other systems post into a channel through a secret URL.
CREATE TABLE webhooks (
    id           TEXT PRIMARY KEY,
    created_at   BIGINT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    channel_id   TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    name         TEXT NOT NULL,
    -- sha256 of the URL token; the token itself is shown once and never stored
    token_hash   TEXT NOT NULL UNIQUE,
    -- posts are stored under this member (messages.member_id) and shown as the app
    created_by   TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    last_used_at BIGINT
);
CREATE INDEX webhooks_workspace ON webhooks (workspace_id);

-- set on messages posted by an app (webhook): shown with its name and an APP tag
ALTER TABLE messages ADD COLUMN app_name TEXT;
