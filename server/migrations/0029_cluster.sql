-- High availability: several server nodes behind a load balancer.

-- Realtime events bigger than a NOTIFY payload (8000 bytes): the publisher
-- stores the event here and notifies its id. Rows live minutes (housekeeping
-- deletes them), so the table is UNLOGGED: no WAL, lost on a crash - fine.
CREATE UNLOGGED TABLE realtime_events (
    id         BIGSERIAL PRIMARY KEY,
    payload    TEXT NOT NULL,
    created_at BIGINT NOT NULL
);
CREATE INDEX realtime_events_created_idx ON realtime_events(created_at);

-- Which node holds each socket (cleanup after a node restarts with the same id).
ALTER TABLE presence ADD COLUMN node_id TEXT;
CREATE INDEX presence_last_seen_idx ON presence(last_seen);

-- Node heartbeats, for monitoring.
CREATE TABLE cluster_nodes (
    node_id    TEXT PRIMARY KEY,
    started_at BIGINT NOT NULL,
    last_seen  BIGINT NOT NULL,
    version    TEXT NOT NULL
);
