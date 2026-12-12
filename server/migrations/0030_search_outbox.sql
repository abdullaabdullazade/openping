-- Optional OpenSearch backend: a trigger records every message change in an
-- outbox; one node (cluster leader) ships the outbox to OpenSearch and deletes
-- a row only after OpenSearch accepted it, so nothing is lost while the search
-- cluster is down. Catches every write path (RPC, webhooks, retention, cascades).

-- Single row. The server sets it at startup: true when OPENSEARCH_URL is set,
-- so installs without OpenSearch don't accumulate outbox rows.
CREATE TABLE search_state (
    id      BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
    enabled BOOLEAN NOT NULL DEFAULT FALSE
);
INSERT INTO search_state (id, enabled) VALUES (TRUE, FALSE);

CREATE SEQUENCE search_outbox_ver;
CREATE TABLE search_outbox (
    message_id TEXT PRIMARY KEY,
    -- bumped on every change: the indexer only deletes the version it shipped
    ver        BIGINT NOT NULL DEFAULT nextval('search_outbox_ver'),
    attempts   INT NOT NULL DEFAULT 0,
    next_at    BIGINT NOT NULL DEFAULT 0
);
CREATE INDEX search_outbox_next_idx ON search_outbox(next_at);

CREATE FUNCTION search_outbox_enqueue() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE mid TEXT;
BEGIN
    IF NOT (SELECT enabled FROM search_state) THEN
        RETURN NULL;
    END IF;
    IF TG_OP = 'DELETE' THEN mid := OLD.id; ELSE mid := NEW.id; END IF;
    INSERT INTO search_outbox (message_id) VALUES (mid)
    ON CONFLICT (message_id) DO UPDATE SET ver = nextval('search_outbox_ver'), attempts = 0, next_at = 0;
    RETURN NULL;
END $$;

CREATE TRIGGER messages_search_outbox
AFTER INSERT OR DELETE OR UPDATE OF text, channel_id, conversation_id, parent_message_id ON messages
FOR EACH ROW EXECUTE FUNCTION search_outbox_enqueue();
