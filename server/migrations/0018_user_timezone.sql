-- The user's IANA time zone (e.g. "Asia/Baku"), reported by their browser;
-- profiles show "Local time" from it, like Slack.
ALTER TABLE users ADD COLUMN timezone TEXT;
