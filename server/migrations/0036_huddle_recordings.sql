-- Huddle recording (LiveKit Egress). Admins can turn it off per workspace.
ALTER TABLE workspaces ADD COLUMN huddle_recording BOOLEAN NOT NULL DEFAULT true;

CREATE TABLE huddle_recordings (
    id              TEXT PRIMARY KEY,
    huddle_id       TEXT NOT NULL,   -- no FK: the huddle row goes away when everyone leaves
    workspace_id    TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    channel_id      TEXT REFERENCES channels(id) ON DELETE SET NULL,
    conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
    egress_id       TEXT,
    started_by      TEXT NOT NULL,   -- member id
    started_at      BIGINT NOT NULL,
    stopped_by      TEXT,
    stopped_at      BIGINT,
    -- recording -> stopping -> done | failed
    status          TEXT NOT NULL DEFAULT 'recording' CHECK (status IN ('recording', 'stopping', 'done', 'failed')),
    file_id         TEXT,
    message_id      TEXT,
    error           TEXT
);
-- one recording at a time per huddle
CREATE UNIQUE INDEX huddle_recordings_active_uq ON huddle_recordings(huddle_id) WHERE status IN ('recording', 'stopping');
CREATE INDEX huddle_recordings_open_idx ON huddle_recordings(status) WHERE status IN ('recording', 'stopping');
