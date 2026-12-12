-- Per-member Slack preferences for a channel or DM: starred (own sidebar
-- section) and muted (greyed out, never bold; @mentions still count).
CREATE TABLE conversation_prefs (
    member_id  TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    target_id  TEXT NOT NULL,
    starred    BOOLEAN NOT NULL DEFAULT FALSE,
    muted      BOOLEAN NOT NULL DEFAULT FALSE,
    starred_at BIGINT,
    PRIMARY KEY (member_id, target_id)
);
