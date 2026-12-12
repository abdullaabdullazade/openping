-- Slack custom sidebar sections, per member: named groups of channels / DMs.
CREATE TABLE sidebar_sections (
    id         TEXT PRIMARY KEY,
    member_id  TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    name       TEXT NOT NULL,
    position   BIGINT NOT NULL,
    created_at BIGINT NOT NULL
);
CREATE INDEX sidebar_sections_member_idx ON sidebar_sections(member_id);

-- target = channel id or conversation id
CREATE TABLE sidebar_section_items (
    member_id  TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    target_id  TEXT NOT NULL,
    section_id TEXT NOT NULL REFERENCES sidebar_sections(id) ON DELETE CASCADE,
    PRIMARY KEY (member_id, target_id)
);
