-- Slack user groups: "@backend" mentions everyone in the group.
CREATE TABLE user_groups (
    id           TEXT PRIMARY KEY,
    created_at   BIGINT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    handle       TEXT NOT NULL,
    name         TEXT NOT NULL,
    description  TEXT NOT NULL DEFAULT '',
    created_by   TEXT NOT NULL,
    UNIQUE (workspace_id, handle)
);

CREATE TABLE user_group_members (
    group_id  TEXT NOT NULL REFERENCES user_groups(id) ON DELETE CASCADE,
    member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    PRIMARY KEY (group_id, member_id)
);
CREATE INDEX user_group_members_member_idx ON user_group_members(member_id);
