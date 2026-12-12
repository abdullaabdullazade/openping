-- Shared channels between separate OpenPing servers (federation, like Slack
-- Connect / Mattermost Shared Channels). Off unless FEDERATION_ENABLED=true.

-- This server's identity: a stable id and an Ed25519 signing key. The key may
-- live in FEDERATION_KEY_FILE instead; then private_key stays NULL here.
CREATE TABLE federation_server (
    singleton   BOOLEAN PRIMARY KEY DEFAULT true CHECK (singleton),
    id          TEXT   NOT NULL,
    private_key TEXT,
    created_at  BIGINT NOT NULL
);

-- One-time invites. Only a hash of the secret is kept; the token is shown once.
CREATE TABLE federation_invites (
    id           TEXT PRIMARY KEY,  -- becomes the connection id on both servers
    workspace_id TEXT   NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    secret_hash  TEXT   NOT NULL,
    created_by   TEXT   NOT NULL,
    created_at   BIGINT NOT NULL,
    expires_at   BIGINT NOT NULL,
    used_at      BIGINT
);

-- A connected remote server. The public key is pinned at connect time and
-- every later request must be signed with it.
CREATE TABLE federation_remotes (
    id              TEXT PRIMARY KEY,  -- connection id (same on both servers)
    workspace_id    TEXT   NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    server_id       TEXT   NOT NULL,
    name            TEXT   NOT NULL,
    endpoint        TEXT   NOT NULL,
    public_key      TEXT   NOT NULL,
    state           TEXT   NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'disconnected')),
    created_by      TEXT   NOT NULL,
    created_at      BIGINT NOT NULL,
    disconnected_at BIGINT
);
CREATE INDEX federation_remotes_ws_idx ON federation_remotes(workspace_id);

-- A channel shared over a connection. 'origin' = our channel offered to the
-- remote (pending until they accept); 'subscriber' = the remote's channel
-- offered to us (offered until an admin maps it to a local channel).
CREATE TABLE federation_shares (
    id                  TEXT PRIMARY KEY,  -- same on both servers
    remote_id           TEXT   NOT NULL REFERENCES federation_remotes(id) ON DELETE CASCADE,
    workspace_id        TEXT   NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    role                TEXT   NOT NULL CHECK (role IN ('origin', 'subscriber')),
    state               TEXT   NOT NULL CHECK (state IN ('pending', 'offered', 'active', 'ended')),
    local_channel_id    TEXT   REFERENCES channels(id) ON DELETE SET NULL,
    remote_channel_name TEXT   NOT NULL DEFAULT '',
    -- set when an admin shared a classified channel with an explicit override
    override_reason     TEXT,
    created_by          TEXT,
    created_at          BIGINT NOT NULL,
    ended_at            BIGINT,
    end_reason          TEXT
);
CREATE INDEX federation_shares_active_idx ON federation_shares(local_channel_id) WHERE state = 'active';
CREATE INDEX federation_shares_remote_idx ON federation_shares(remote_id);
-- a channel receives from at most one origin, and is offered to a remote once
CREATE UNIQUE INDEX federation_shares_sub_uq ON federation_shares(local_channel_id)
    WHERE role = 'subscriber' AND state = 'active';
CREATE UNIQUE INDEX federation_shares_origin_uq ON federation_shares(local_channel_id, remote_id)
    WHERE role = 'origin' AND state IN ('pending', 'active');

-- Messages and reactions that came from a remote: who may edit/delete them.
-- Ids are global (the origin's UUIDv7), so every server uses the same id.
CREATE TABLE federation_objects (
    object_id TEXT PRIMARY KEY,
    kind      TEXT NOT NULL CHECK (kind IN ('message', 'reaction')),
    remote_id TEXT NOT NULL REFERENCES federation_remotes(id) ON DELETE CASCADE,
    share_id  TEXT NOT NULL
);

-- Read-only local stand-ins for people on a remote server (guests that can't
-- sign in: no usable password, a reserved SSO subject, an .invalid email).
CREATE TABLE federation_users (
    user_id        TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    remote_id      TEXT NOT NULL REFERENCES federation_remotes(id) ON DELETE CASCADE,
    remote_user_id TEXT NOT NULL,
    display_name   TEXT NOT NULL,
    origin_name    TEXT NOT NULL,
    UNIQUE (remote_id, remote_user_id)
);

-- Durable outbox: events wait here until the remote acknowledges them, in
-- order per (remote, share). Retried with backoff across outages.
CREATE TABLE federation_outbox (
    id              BIGSERIAL PRIMARY KEY,
    event_id        TEXT   NOT NULL UNIQUE,
    remote_id       TEXT   NOT NULL REFERENCES federation_remotes(id) ON DELETE CASCADE,
    share_id        TEXT   REFERENCES federation_shares(id) ON DELETE CASCADE,
    kind            TEXT   NOT NULL,
    object_id       TEXT,
    payload         JSONB  NOT NULL DEFAULT '{}'::jsonb,
    created_at      BIGINT NOT NULL,
    attempts        INT    NOT NULL DEFAULT 0,
    next_attempt_at BIGINT NOT NULL,
    last_error      TEXT
);
CREATE INDEX federation_outbox_group_idx ON federation_outbox(remote_id, share_id, id);

-- Events already applied (retries after a lost response are no-ops).
CREATE TABLE federation_inbox (
    remote_id   TEXT   NOT NULL,
    event_id    TEXT   NOT NULL,
    received_at BIGINT NOT NULL,
    PRIMARY KEY (remote_id, event_id)
);
CREATE INDEX federation_inbox_at_idx ON federation_inbox(received_at);

-- Request nonces seen inside the replay window.
CREATE TABLE federation_nonces (
    server_id TEXT   NOT NULL,
    nonce     TEXT   NOT NULL,
    seen_at   BIGINT NOT NULL,
    PRIMARY KEY (server_id, nonce)
);
CREATE INDEX federation_nonces_at_idx ON federation_nonces(seen_at);
