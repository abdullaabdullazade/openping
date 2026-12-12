-- Link unfurl cache: one row per URL (data NULL = nothing to show).
CREATE TABLE link_previews (
    url        TEXT PRIMARY KEY,
    data       JSONB,
    fetched_at BIGINT NOT NULL
);
