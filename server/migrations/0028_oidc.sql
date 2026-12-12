-- Single sign-on: the identity provider's stable subject id for this person
ALTER TABLE users ADD COLUMN oidc_sub TEXT UNIQUE;
