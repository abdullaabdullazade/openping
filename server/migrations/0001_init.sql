-- OpenPing schema. Times are unix epoch milliseconds (BIGINT) to match the UI.
-- IDs are text (UUIDv7, time-ordered) so they can be sharded/partitioned later.

CREATE TABLE users (
    id            TEXT PRIMARY KEY,
    created_at    BIGINT NOT NULL,
    name          TEXT,
    email         TEXT NOT NULL UNIQUE,
    image         TEXT,
    password_hash TEXT NOT NULL
);

CREATE TABLE workspaces (
    id         TEXT PRIMARY KEY,
    created_at BIGINT NOT NULL,
    name       TEXT NOT NULL,
    user_id    TEXT NOT NULL REFERENCES users(id),
    join_code  TEXT NOT NULL
);

CREATE TABLE members (
    id           TEXT PRIMARY KEY,
    created_at   BIGINT NOT NULL,
    user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    role         TEXT NOT NULL CHECK (role IN ('admin', 'member')),
    UNIQUE (workspace_id, user_id)
);
CREATE INDEX members_user_idx ON members(user_id);

CREATE TABLE channels (
    id           TEXT PRIMARY KEY,
    created_at   BIGINT NOT NULL,
    name         TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE
);
CREATE INDEX channels_ws_idx ON channels(workspace_id);

CREATE TABLE conversations (
    id            TEXT PRIMARY KEY,
    created_at    BIGINT NOT NULL,
    workspace_id  TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    member_one_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    member_two_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE
);
CREATE INDEX conversations_ws_idx ON conversations(workspace_id);

CREATE TABLE files (
    id           TEXT PRIMARY KEY,
    created_at   BIGINT NOT NULL,
    user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    content_type TEXT NOT NULL,
    size_bytes   BIGINT NOT NULL
);

CREATE TABLE messages (
    id                TEXT PRIMARY KEY,
    created_at        BIGINT NOT NULL,
    body              TEXT NOT NULL,
    image             TEXT REFERENCES files(id),
    member_id         TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    workspace_id      TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    channel_id        TEXT REFERENCES channels(id) ON DELETE CASCADE,
    parent_message_id TEXT REFERENCES messages(id) ON DELETE CASCADE,
    conversation_id   TEXT REFERENCES conversations(id) ON DELETE CASCADE,
    updated_at        BIGINT
);
CREATE INDEX messages_channel_idx ON messages(channel_id, created_at DESC) WHERE parent_message_id IS NULL;
CREATE INDEX messages_conv_idx    ON messages(conversation_id, created_at DESC) WHERE parent_message_id IS NULL;
CREATE INDEX messages_parent_idx  ON messages(parent_message_id, created_at);
CREATE INDEX messages_ws_idx      ON messages(workspace_id, created_at DESC);
CREATE INDEX messages_member_idx  ON messages(member_id);

-- Requirement: edits never lose the previous text.
CREATE TABLE message_edits (
    id         BIGSERIAL PRIMARY KEY,
    message_id TEXT NOT NULL,
    old_body   TEXT NOT NULL,
    edited_at  BIGINT NOT NULL,
    edited_by  TEXT NOT NULL
);
CREATE INDEX message_edits_msg_idx ON message_edits(message_id);

CREATE TABLE reactions (
    id           TEXT PRIMARY KEY,
    created_at   BIGINT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    message_id   TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    member_id    TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    value        TEXT NOT NULL,
    UNIQUE (message_id, member_id, value)
);
CREATE INDEX reactions_msg_idx ON reactions(message_id);

CREATE TABLE saved (
    id           TEXT PRIMARY KEY,
    created_at   BIGINT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    member_id    TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    message_id   TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    UNIQUE (member_id, message_id)
);

CREATE TABLE huddles (
    id              TEXT PRIMARY KEY,
    created_at      BIGINT NOT NULL,
    workspace_id    TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    channel_id      TEXT REFERENCES channels(id) ON DELETE CASCADE,
    conversation_id TEXT REFERENCES conversations(id) ON DELETE CASCADE
);

CREATE TABLE huddle_participants (
    huddle_id TEXT NOT NULL REFERENCES huddles(id) ON DELETE CASCADE,
    member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    joined_at BIGINT NOT NULL,
    PRIMARY KEY (huddle_id, member_id)
);
-- one huddle at a time per member
CREATE UNIQUE INDEX huddle_participants_member_uq ON huddle_participants(member_id);

-- Requirement: append-only audit trail of every state change.
CREATE TABLE audit_log (
    id      BIGSERIAL PRIMARY KEY,
    at      BIGINT NOT NULL,
    user_id TEXT,
    action  TEXT NOT NULL,
    details JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX audit_log_at_idx ON audit_log(at DESC);
