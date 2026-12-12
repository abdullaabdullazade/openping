-- Channel classification labels (Slack Enterprise "channel classification"):
-- admins define labels like Internal / Confidential; a channel shows its label
-- as a banner. New channels get the workspace default.
CREATE TABLE classifications (
    id           TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name         TEXT NOT NULL,
    color        TEXT NOT NULL,
    description  TEXT NOT NULL DEFAULT '',
    created_at   BIGINT NOT NULL
);
CREATE INDEX classifications_ws_idx ON classifications(workspace_id);
ALTER TABLE channels ADD COLUMN classification_id TEXT REFERENCES classifications(id) ON DELETE SET NULL;
ALTER TABLE workspaces ADD COLUMN default_classification_id TEXT REFERENCES classifications(id) ON DELETE SET NULL;
