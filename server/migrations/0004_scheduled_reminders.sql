-- Slack "Schedule message" and "/remind" / "Remind me about this".

CREATE TABLE scheduled_messages (
    id                TEXT PRIMARY KEY,
    created_at        BIGINT NOT NULL,
    workspace_id      TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    member_id         TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    body              TEXT NOT NULL,
    image             TEXT,
    channel_id        TEXT REFERENCES channels(id) ON DELETE CASCADE,
    conversation_id   TEXT REFERENCES conversations(id) ON DELETE CASCADE,
    parent_message_id TEXT REFERENCES messages(id) ON DELETE CASCADE,
    send_at           BIGINT NOT NULL
);
CREATE INDEX scheduled_messages_due ON scheduled_messages (send_at);
CREATE INDEX scheduled_messages_member ON scheduled_messages (member_id);

CREATE TABLE reminders (
    id           TEXT PRIMARY KEY,
    created_at   BIGINT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    member_id    TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    text         TEXT NOT NULL,
    remind_at    BIGINT NOT NULL,
    message_id   TEXT REFERENCES messages(id) ON DELETE CASCADE,
    fired        BOOLEAN NOT NULL DEFAULT FALSE,
    completed    BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE INDEX reminders_due ON reminders (remind_at) WHERE NOT fired;
CREATE INDEX reminders_member ON reminders (member_id);
