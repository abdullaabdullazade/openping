-- Guest accounts (Slack multi-channel guests): see only the channels they're
-- added to and the people in them; can't create or join channels.
ALTER TABLE members DROP CONSTRAINT members_role_check;
ALTER TABLE members ADD CONSTRAINT members_role_check CHECK (role IN ('admin', 'member', 'guest'));

-- invite someone as a guest straight into chosen channels
ALTER TABLE invites
    ADD COLUMN role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('member', 'guest')),
    ADD COLUMN channel_ids TEXT[] NOT NULL DEFAULT '{}';
