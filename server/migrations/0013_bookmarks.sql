-- Slack channel / DM bookmarks: links shown next to the header tabs.
CREATE TABLE bookmarks (
    id              TEXT PRIMARY KEY,
    created_at      BIGINT NOT NULL,
    workspace_id    TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    channel_id      TEXT REFERENCES channels(id) ON DELETE CASCADE,
    conversation_id TEXT REFERENCES conversations(id) ON DELETE CASCADE,
    title           TEXT NOT NULL,
    url             TEXT NOT NULL,
    created_by      TEXT NOT NULL
);
CREATE INDEX bookmarks_channel_idx ON bookmarks(channel_id);
CREATE INDEX bookmarks_conversation_idx ON bookmarks(conversation_id);
