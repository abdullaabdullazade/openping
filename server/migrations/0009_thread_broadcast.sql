-- Slack "Also send to #channel": a thread reply copied into the channel,
-- pointing back at the thread it belongs to.
ALTER TABLE messages ADD COLUMN broadcast_of TEXT REFERENCES messages(id) ON DELETE SET NULL;
