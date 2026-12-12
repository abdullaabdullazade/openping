-- Slack "Pin to channel": a message pinned in its channel or DM.
CREATE TABLE pins (
    message_id   TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    created_at   BIGINT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    member_id    TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    channel_id   TEXT REFERENCES channels(id) ON DELETE CASCADE,
    conversation_id TEXT REFERENCES conversations(id) ON DELETE CASCADE
);
CREATE INDEX pins_channel ON pins (channel_id, created_at DESC);
CREATE INDEX pins_conversation ON pins (conversation_id, created_at DESC);
