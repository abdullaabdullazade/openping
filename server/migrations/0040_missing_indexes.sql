-- Foreign keys into messages / files that had no index: every deleted message
-- (retention, channel removal) scanned these tables once per row, and every
-- file download scanned messages to check access.
CREATE INDEX messages_image_idx ON messages(image) WHERE image IS NOT NULL;
CREATE INDEX messages_broadcast_idx ON messages(broadcast_of) WHERE broadcast_of IS NOT NULL;
CREATE INDEX saved_message_idx ON saved(message_id);
CREATE INDEX reminders_message_idx ON reminders(message_id) WHERE message_id IS NOT NULL;
CREATE INDEX scheduled_messages_parent_idx ON scheduled_messages(parent_message_id) WHERE parent_message_id IS NOT NULL;

-- Activity (mentions): walks only messages with an "@" in them, newest first.
CREATE INDEX messages_mention_idx ON messages(workspace_id, created_at DESC) WHERE text LIKE '%@%';
