-- Compliance exports (Actiance XML, Global Relay EML, CSV): one row per run,
-- scheduled (daily) or started by an admin. The archive itself lives in
-- COMPLIANCE_EXPORT_DIR or in object storage under `file_key`.
CREATE TABLE compliance_exports (
    id            TEXT PRIMARY KEY,
    workspace_id  TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    format        TEXT NOT NULL CHECK (format IN ('actiance', 'globalrelay', 'csv')),
    trigger       TEXT NOT NULL CHECK (trigger IN ('scheduled', 'manual')),
    range_from    BIGINT NOT NULL,
    range_to      BIGINT NOT NULL,
    status        TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'failed')),
    created_by    TEXT,          -- user id; NULL for the scheduled job
    created_at    BIGINT NOT NULL,
    finished_at   BIGINT,
    file_key      TEXT,          -- file name in the export dir / object key
    size_bytes    BIGINT,
    message_count INT,
    file_count    INT,
    sha256        TEXT,          -- of the archive, for chain of custody
    error         TEXT
);
CREATE INDEX compliance_exports_ws_idx ON compliance_exports(workspace_id, created_at DESC);
-- the daily job exports each day once per workspace and format, even with several server instances
CREATE UNIQUE INDEX compliance_exports_daily_uq ON compliance_exports(workspace_id, format, range_from)
    WHERE trigger = 'scheduled' AND status <> 'failed';

-- Where an edited/deleted message lived and who wrote it. Without this a
-- deleted message's history can't be placed in its channel. Filled by a
-- trigger so every writer of message_edits gets it (the row is inserted while
-- the message still exists, before UPDATE/DELETE).
ALTER TABLE message_edits
    ADD COLUMN channel_id        TEXT,
    ADD COLUMN conversation_id   TEXT,
    ADD COLUMN parent_message_id TEXT,
    ADD COLUMN author_member_id  TEXT;

CREATE FUNCTION message_edits_locate() RETURNS trigger AS $$
BEGIN
    SELECT coalesce(m.channel_id, p.channel_id), coalesce(m.conversation_id, p.conversation_id),
           m.parent_message_id, m.member_id
      INTO NEW.channel_id, NEW.conversation_id, NEW.parent_message_id, NEW.author_member_id
      FROM messages m LEFT JOIN messages p ON p.id = m.parent_message_id
     WHERE m.id = NEW.message_id;
    RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER message_edits_locate BEFORE INSERT ON message_edits
    FOR EACH ROW WHEN (NEW.channel_id IS NULL AND NEW.conversation_id IS NULL)
    EXECUTE FUNCTION message_edits_locate();

UPDATE message_edits e
   SET channel_id = coalesce(m.channel_id, p.channel_id),
       conversation_id = coalesce(m.conversation_id, p.conversation_id),
       parent_message_id = m.parent_message_id,
       author_member_id = m.member_id
  FROM messages m LEFT JOIN messages p ON p.id = m.parent_message_id
 WHERE m.id = e.message_id;
