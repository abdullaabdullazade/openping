-- Slack "Pause notifications": no notifications for this user until `until`.
CREATE TABLE dnd (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    until   BIGINT NOT NULL
);
