# Security Policy

OpenPing handles chat data, credentials, SSO assertions and compliance
exports for organizations that self-host it. We take vulnerability reports
seriously and ask that you report issues privately before any public
disclosure.

## Reporting a vulnerability

**Do not open a public GitHub issue for security vulnerabilities.**

Instead, use GitHub's private vulnerability reporting:
[Security → Advisories → Report a vulnerability](../../security/advisories/new)
on this repository.

Include, where possible:

- A description of the vulnerability and its impact.
- Steps to reproduce (a minimal self-hosted setup is usually enough;
  `npm run infra && npm run server && npm run dev` gets a local instance
  running with demo data in minutes).
- Affected version/commit.
- Any proof-of-concept code or request/response capture.

## What's in scope

- Authentication and session handling (password, OIDC, SAML, LDAP sync).
- Authorization / permission checks (admin console, roles, channel access).
- The SAML signature verification path (`server/src/saml/`) — this is the
  highest-value target in the codebase; see its module doc comments for the
  threat model it already defends against (signature wrapping, XXE, digest
  tampering, certificate substitution).
- File upload handling, antivirus bypass, path traversal.
- Compliance export / audit log integrity and access control.
- Webhook token handling and SSRF via link unfurling.
- Federation (server-to-server) trust and replay protection.

## What's out of scope

- Missing security headers or best-practice nitpicks without a demonstrated
  exploit.
- Issues that require an attacker to already have admin access to a
  workspace they were legitimately given.
- Denial of service via raw traffic volume (this is self-hosted software;
  capacity planning is the operator's responsibility).
- Vulnerabilities in third-party dependencies (Keycloak, LiveKit, ClamAV,
  PostgreSQL, etc.) — please report those upstream.

## Response

We aim to acknowledge reports within 5 business days. There is no bug
bounty program; this is a community open source project.

## Supported versions

OpenPing does not yet have tagged releases. Security fixes land on `main`;
track that branch until a versioning policy is established.
