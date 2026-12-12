-- Message retention (Slack Enterprise "Data retention") and legal holds.
-- NULL retention = keep everything.
ALTER TABLE workspaces
    ADD COLUMN retention_days INT CHECK (retention_days BETWEEN 1 AND 36500),
    ADD COLUMN dm_retention_days INT CHECK (dm_retention_days BETWEEN 1 AND 36500);

-- A person on legal hold: nothing they wrote is removed by retention, and
-- their edit/delete history is kept, until the hold is released.
CREATE TABLE legal_holds (
    id           TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    member_id    TEXT NOT NULL, -- no FK: released holds stay as history
    reason       TEXT NOT NULL,
    created_by   TEXT NOT NULL,
    created_at   BIGINT NOT NULL,
    released_at  BIGINT,
    released_by  TEXT
);
CREATE INDEX legal_holds_ws_idx ON legal_holds(workspace_id) WHERE released_at IS NULL;
CREATE UNIQUE INDEX legal_holds_active_uq ON legal_holds(member_id) WHERE released_at IS NULL;

-- edit/delete history per workspace, so retention can purge it per policy
ALTER TABLE message_edits ADD COLUMN workspace_id TEXT;
UPDATE message_edits e SET workspace_id = m.workspace_id FROM messages m WHERE m.id = e.message_id;
CREATE INDEX message_edits_ws_idx ON message_edits(workspace_id, edited_at);
