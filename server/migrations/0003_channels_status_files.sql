-- Slack-style channels: membership, private channels, topic & description.
ALTER TABLE channels
    ADD COLUMN is_private  BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN topic       TEXT    NOT NULL DEFAULT '',
    ADD COLUMN description TEXT    NOT NULL DEFAULT '',
    ADD COLUMN created_by  TEXT    REFERENCES members(id) ON DELETE SET NULL;

CREATE TABLE channel_members (
    channel_id TEXT   NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    member_id  TEXT   NOT NULL REFERENCES members(id)  ON DELETE CASCADE,
    joined_at  BIGINT NOT NULL,
    PRIMARY KEY (channel_id, member_id)
);
CREATE INDEX channel_members_member_idx ON channel_members(member_id);

-- everyone already in a workspace was effectively in every channel
INSERT INTO channel_members (channel_id, member_id, joined_at)
SELECT c.id, m.id, greatest(c.created_at, m.created_at)
FROM channels c JOIN members m ON m.workspace_id = c.workspace_id
ON CONFLICT DO NOTHING;

-- Per-workspace profile bits: job title, custom status, manual "away".
ALTER TABLE members
    ADD COLUMN title             TEXT    NOT NULL DEFAULT '',
    ADD COLUMN status_emoji      TEXT    NOT NULL DEFAULT '',
    ADD COLUMN status_text       TEXT    NOT NULL DEFAULT '',
    ADD COLUMN status_expires_at BIGINT,
    ADD COLUMN away              BOOLEAN NOT NULL DEFAULT false;

-- Attachments of any allowed type, not only images.
ALTER TABLE files ADD COLUMN name TEXT NOT NULL DEFAULT '';
