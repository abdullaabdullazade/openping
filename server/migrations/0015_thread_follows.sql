-- Slack thread follow / unfollow. Without a row you follow a thread you started
-- or replied in; following = TRUE / FALSE overrides that.
CREATE TABLE thread_follows (
    member_id  TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    following  BOOLEAN NOT NULL,
    PRIMARY KEY (member_id, message_id)
);
CREATE INDEX thread_follows_message_idx ON thread_follows(message_id);
