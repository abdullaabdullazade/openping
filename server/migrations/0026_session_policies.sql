-- Session controls: sign out everywhere (sessions issued before this second
-- stop working), a workspace's maximum session length, and an IP allowlist.
ALTER TABLE users ADD COLUMN sessions_valid_after BIGINT NOT NULL DEFAULT 0;
ALTER TABLE workspaces
    ADD COLUMN session_hours INT CHECK (session_hours BETWEEN 1 AND 720),
    ADD COLUMN ip_allowlist CIDR[] NOT NULL DEFAULT '{}';
