<p align="center">
  <img src="public/logo.svg" alt="OpenPing" height="72">
</p>

<p align="center">
  Self-hosted team chat. Every feature chat platforms sell as "Enterprise" —
  included.
</p>

<p align="center">
  <a href="#run-locally"><b>Run it</b></a>
  &nbsp;·&nbsp;
  <a href="#why-not-just-use-x">Why not Slack/Mattermost</a>
  &nbsp;·&nbsp;
  <a href="#architecture">Architecture</a>
  &nbsp;·&nbsp;
  <a href="#operations">Operations</a>
  &nbsp;·&nbsp;
  <a href="https://discord.gg/sWPB3xZ8W">Discord</a>
</p>

<p align="center">
  <a href="https://discord.gg/sWPB3xZ8W"><img src="https://img.shields.io/badge/Discord-join-5865F2?logo=discord&logoColor=white" alt="Discord"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue" alt="License"></a>
</p>

<p align="center">
  <img src=".github/assets/demo.gif" alt="OpenPing demo: sending a message, reacting, and the directory sync and compliance export admin screens" width="800">
</p>

Every other team chat platform treats security and compliance as a revenue
line. OpenPing treats them as table stakes.

Channels, threads, huddles, search, files — the Slack experience your team
already knows — plus the entire identity/compliance/ops stack that Slack,
Mattermost and Rocket.Chat lock behind "Contact Sales": OIDC and SAML SSO,
LDAP/AD directory sync, antivirus on every upload, compliance export
(Actiance / Global Relay / CSV), SIEM log shipping, recorded huddles, and
server-to-server federation. No per-seat enterprise tax, no sales call, no
"talk to us about pricing." Self-hosted, your data never leaves your
infrastructure, zero telemetry, zero vendor lock-in.

If your procurement team has ever said "we'd need SSO and audit logs before
we can approve this chat tool" — that's the entire reason OpenPing exists.

## Why not just use X?

|                                   | OpenPing | Slack      | Mattermost | Rocket.Chat |
| --------------------------------- | :------: | :--------: | :--------: | :---------: |
| Self-hosted                       |    ✓     |     —      |  ✓ (core)  |  ✓ (core)   |
| SSO (OIDC + SAML)                 |    ✓     | Enterprise | Enterprise |  Enterprise |
| LDAP/AD directory sync            |    ✓     | Enterprise | Enterprise |  Enterprise |
| Compliance export (Actiance/GR)   |    ✓     | Enterprise | Enterprise |  Enterprise |
| SIEM log shipping                 |    ✓     | Enterprise | Enterprise |  Enterprise |
| Antivirus on uploads               |    ✓     |     —      |   add-on   |      —      |
| Server-to-server federation       |    ✓     | Slack Connect |    —    |      ✓      |
| Recorded huddles, self-hosted     |    ✓     |     —      |     —      |      —      |
| Source you can read               |    ✓     |     —      | partial (BSL) | partial |

This is a feature comparison, not a maturity claim — Slack has years of
polish OpenPing doesn't. The point: the features companies pay the most for
are the ones OpenPing doesn't paywall.

## Stack

- **Web:** Next.js 16 + React 19 (`src/`)
- **Server:** Rust (axum + sqlx) (`server/`)
- **Database:** PostgreSQL
- **Huddles (voice):** self-hosted LiveKit SFU

### Rust server vs. Slack's Electron client

| | OpenPing server (Rust) | Slack desktop client |
| --- | --- | --- |
| Runtime | native binary, no VM | Electron (bundled Chromium + Node) |
| Binary / install size | 21 MB (measured, release build) | hundreds of MB (Chromium runtime bundled per app) |
| Idle memory | ~14 MB resident (measured) | widely reported to sit in the hundreds of MB just idling |
| Garbage collection | none — no GC pauses on the realtime WebSocket path | V8 GC runs in every Electron window |
| Startup | single process, starts in milliseconds | spins up a full browser engine per window |
| Why it matters | cheap to run on a small VPS, scales to many server nodes without ballooning RAM | fine on a developer laptop, wasteful on a server where every MB is rented |

Our numbers are measured on this repo's release build, today. Slack doesn't
publish server-side numbers to compare against (it's not self-hostable) —
the Electron-vs-native memory gap above is just how Electron apps work,
not a claim about Slack's internals specifically.

## Run locally

Requirements: Docker, Node 20+, Rust (stable).

```bash
npm install
npm run infra                         # Postgres :4210, LiveKit :4280
cp server/.env.example server/.env
npm run server                        # Rust API :4200 (migrates + seeds demo data)
npm run dev                           # web :4100
```

Open http://localhost:4100 and sign in as `demo@openping.local` / `demo1234`
(other demo users: `aysel@`, `rauf@`, `nigar@` with the same password).

UI-only mode (no server, data in browser localStorage): put
`NEXT_PUBLIC_BACKEND=mock` in `.env.local`.

## Architecture

<p align="center">
  <img src=".github/assets/architecture.svg" alt="Architecture: browser calls POST /api (Next.js rewrite) to the Rust server, which queries PostgreSQL and fans out LISTEN/NOTIFY across server nodes; the server pushes WebSocket invalidations back to the browser, and huddles carry WebRTC audio to LiveKit using a token the Rust server issues." width="880">
</p>

One RPC endpoint per UI function, real-time updates over WebSocket, a
Rust core instead of a Node one. Full breakdown — API shape, auth, webhooks
— in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Operations

SSO (OIDC + SAML), LDAP/AD directory sync, antivirus, S3-compatible storage,
SIEM log shipping, compliance export, huddle recording, federation, high
availability — every config flag and demo profile is in the
**[Operations guide](docs/OPERATIONS.md)**.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for dev setup, code style and the PR
process. Found a security issue? Please report it privately — see
[SECURITY.md](SECURITY.md), not a public issue.

## License

[AGPL-3.0](LICENSE). If you run a modified OpenPing as a network service,
you must make your modified source available to its users — including a
hosted/SaaS deployment. This is what keeps the project free for everyone
instead of becoming free R&D for a reseller.

<sub>Not affiliated with or endorsed by Slack Technologies, Salesforce,
Mattermost or Rocket.Chat. "Slack" is a trademark of Slack Technologies, LLC.
OpenPing describes itself as "Slack-compatible" only in the sense that its
incoming-webhook payload format matches Slack's.</sub>
