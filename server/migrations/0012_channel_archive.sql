-- Slack "Archive channel": read-only, hidden from the sidebar, can be unarchived.
ALTER TABLE channels ADD COLUMN archived_at BIGINT;
