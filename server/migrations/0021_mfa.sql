-- Two-factor authentication (TOTP) and the workspace "require 2FA" policy.
ALTER TABLE users
    ADD COLUMN totp_secret TEXT,           -- active secret (base32), NULL = 2FA off
    ADD COLUMN totp_pending TEXT,          -- secret being set up, not yet confirmed
    ADD COLUMN totp_last_step BIGINT,      -- last accepted time step (no code replay)
    ADD COLUMN mfa_recovery TEXT[] NOT NULL DEFAULT '{}', -- hashed one-time recovery codes
    ADD COLUMN mfa_failures INT NOT NULL DEFAULT 0,
    ADD COLUMN mfa_locked_until BIGINT;
ALTER TABLE workspaces ADD COLUMN require_mfa BOOLEAN NOT NULL DEFAULT false;
