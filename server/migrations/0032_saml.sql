-- Direct SAML 2.0 sign-in (server/src/saml/).

-- The identity provider's NameID for this person (kept apart from OIDC
-- subjects: the two namespaces are unrelated).
ALTER TABLE users ADD COLUMN saml_sub TEXT UNIQUE;

-- Assertion ids already used, until they expire: a captured SAML response
-- can't be posted a second time.
CREATE TABLE saml_used_assertions (
    id         TEXT PRIMARY KEY,
    expires_at BIGINT NOT NULL
);
CREATE INDEX saml_used_assertions_exp_idx ON saml_used_assertions(expires_at);
