-- Plain text of each message (for search and notifications).
ALTER TABLE messages ADD COLUMN text TEXT NOT NULL DEFAULT '';
-- body is a Quill delta (JSON); fall back to the raw body if it isn't JSON
DO $$
DECLARE r RECORD;
BEGIN
  FOR r IN SELECT id, body FROM messages LOOP
    BEGIN
      UPDATE messages SET text = coalesce((
          SELECT string_agg(op->>'insert', '')
          FROM jsonb_array_elements(r.body::jsonb->'ops') op
          WHERE jsonb_typeof(op->'insert') = 'string'), '')
      WHERE id = r.id;
    EXCEPTION WHEN others THEN
      UPDATE messages SET text = r.body WHERE id = r.id;
    END;
  END LOOP;
END $$;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX messages_text_trgm ON messages USING gin (lower(text) gin_trgm_ops);

-- Last time a member read a channel or DM (unread counts / bold sidebar).
CREATE TABLE read_state (
    member_id    TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    target_id    TEXT NOT NULL, -- channel id or conversation id
    last_read_at BIGINT NOT NULL,
    PRIMARY KEY (member_id, target_id)
);

-- Online presence: one row per open WebSocket, refreshed by heartbeat.
CREATE TABLE presence (
    conn_id   TEXT PRIMARY KEY,
    user_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    last_seen BIGINT NOT NULL
);
CREATE INDEX presence_user_idx ON presence(user_id);
