-- Workspace custom emoji (":acmecorp:"), image stored in files.
CREATE TABLE custom_emoji (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name         TEXT NOT NULL,
    file_id      TEXT NOT NULL,
    created_by   TEXT NOT NULL,
    created_at   BIGINT NOT NULL,
    PRIMARY KEY (workspace_id, name)
);
CREATE INDEX custom_emoji_file_idx ON custom_emoji(file_id);
