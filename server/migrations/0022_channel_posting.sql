-- Slack "Posting permissions": who can start messages in a channel, and
-- whether everyone may still reply in threads (announcement channels).
ALTER TABLE channels
    ADD COLUMN posting TEXT NOT NULL DEFAULT 'everyone' CHECK (posting IN ('everyone', 'admins')),
    ADD COLUMN thread_replies BOOLEAN NOT NULL DEFAULT true;
