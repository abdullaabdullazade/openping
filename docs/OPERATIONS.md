# Operations guide

Full configuration for every optional subsystem: SSO, directory sync, antivirus, object storage, SIEM, compliance export, huddle recording, federation, high availability and production secrets. See the [README](../README.md) for the quick local setup.

## Installing on one server, without internet

`deploy/package.sh` builds the images and makes `release/openping.iso`, a disc
with everything a Linux server (x86_64, Docker with Compose) needs. On Windows,
open the disc and start `send-to-server.bat`: it copies the package over SSH and
runs `manage.sh install`. The same file installs a newer version; a backup is
written first, and messages, files and settings stay. The site is away for a few
seconds then.

- Open in the firewall: the site's port (443), UDP 7882 for calls, and TCP 7881
  for calls where UDP is blocked. Everything else, signalling included, goes
  through the site's own address.
- `NODE_IP` in `openping/.env` is the address calls go to. It is the one the
  server was reached at over SSH; change it if people reach the server at another
  one, then run `./manage.sh start`.
- A certificate of your own: `openping/certs/site.crt` and `site.key`, then
  install again. Without one OpenPing makes its own, and `certs/root.crt` has to
  be trusted on the computers.
- Further settings from this guide go into `openping/server.env`, then
  `./manage.sh start`.
- Backups are written every night into `openping/backups/` (14 are kept, uploaded
  files are copied once). Copy that folder and `.env` to another machine.
  `./manage.sh restore FILE` loads one; a file that cannot be read changes nothing.
- Anyone who can open the site can create an account, but sees a workspace only
  with its join code.
- Check an installation: `BASE_URL=https://... node e2e/installed.mjs` (it creates
  two accounts and a workspace).

## Single sign-on (Active Directory via Keycloak / ADFS / Entra ID)

Any OpenID Connect provider works (authorization code + PKCE, id_token checked
against the provider's keys). People are matched by `sub`, then by email (an
existing password account is linked); new people get an account and join
`OIDC_WORKSPACE`.

```
OIDC_ISSUER=https://sso.acmecorp.local/realms/acmecorp
OIDC_CLIENT_ID=openping
OIDC_CLIENT_SECRET=...
OIDC_REDIRECT_URL=https://chat.acmecorp.local/api/auth/oidc/callback
OIDC_LABEL=Sign in with Acmecorp SSO
OIDC_WORKSPACE=<workspace id>
OIDC_ONLY=true        # turn password sign-in and sign-up off
OIDC_IDP_MFA=true     # with OIDC_ONLY: the IdP's MFA satisfies "Require 2FA"
```

Local test IdP: `docker compose --profile sso up -d` (Keycloak on :4290, realm
`acmecorp`, users `leyla` / `demo`, password `demo1234`; admin/admin), then
`node e2e/sso.mjs`.

## Direct SAML 2.0 sign-in

For identity providers that only speak SAML (ADFS, Entra ID, Shibboleth), without a Keycloak broker.
Set `SAML_SP_ENTITY_ID`, `SAML_ACS_URL` (public URL of `/api/auth/saml/acs`) and `SAML_IDP_METADATA_URL`
or `SAML_IDP_METADATA_FILE`; give the IdP our metadata from `/api/auth/saml/metadata`. The sign-in page
then shows `SAML_LABEL`. Optional: `SAML_IDP_CERT_FILE` (pin the signing certificate instead of trusting
the metadata's - recommended when the metadata URL is not HTTPS), `SAML_WORKSPACE`, `SAML_ONLY=true`.

- SP-initiated only (HTTP-Redirect AuthnRequest, HTTP-POST Response). AuthnRequests are not signed, so
  the IdP must not require signed requests. Encrypted assertions are not supported.
- The Response or the Assertion must be signed (RSA/ECDSA with SHA-256+, exclusive C14N); Destination,
  InResponseTo (bound to a signed 10-minute cookie), Audience, Recipient and validity times (60 s skew)
  are checked, each assertion is accepted once. Signature-wrapping defences: one assertion per response,
  a signature only covers its own parent, unique IDs. Tests: `cargo test saml`, `e2e/saml.mjs`.
- Accounts are matched by NameID (`users.saml_sub`), else linked by email.
- Local demo: the `openping-saml` client in `infra/keycloak/acmecorp-realm.json`, IdP metadata at
  `http://localhost:4290/realms/acmecorp/protocol/saml/descriptor`.

## Directory sync (Active Directory / LDAP groups)

Set `LDAP_URL` (`ldaps://` or `ldap://` + `LDAP_STARTTLS=true`; `LDAP_CA_FILE` for an internal CA),
`LDAP_BIND_DN` / `LDAP_BIND_PASSWORD` (read-only account; `_FILE` works), `LDAP_BASE_DN`. All options are
in `server/.env.example`. In the admin console, **Directory sync** maps a group DN to workspace membership
(with a role) and channels; the sync runs every `LDAP_SYNC_INTERVAL_MINS` (on one node of the cluster)
and on **Sync now**.

- People in mapped groups are added (an SSO-only account is created for anyone who never signed in, so
  their first SSO login lands them in the right channels). Membership comes from the user's `memberOf`
  and the group's `member` / `uniqueMember` (AD ranged retrieval supported; nested groups are not).
- Leaving a group removes only memberships the sync created - hand-made ones are never touched, people
  on legal hold are kept. **Removing a member deletes their messages**, so a run that would remove more
  than `LDAP_MAX_REMOVALS`, a missing mapped group, or a failed directory read removes nobody.
- Accounts disabled in the directory (AD `userAccountControl` bit 2, or e.g. `employeeType: disabled`)
  are deactivated and signed out everywhere; re-enabled ones come back. Every change is in the audit log.
- Demo: `docker compose --profile ldap up -d` (OpenLDAP on 4389, seed in `infra/ldap/`), then
  `LDAP_URL=ldap://127.0.0.1:4389 LDAP_BIND_DN=cn=openping-sync,dc=openping,dc=local
  LDAP_BIND_PASSWORD=dev-ldap-sync LDAP_BASE_DN=dc=openping,dc=local LDAP_ATTR_DISABLED=employeeType`.
  Test: `node e2e/ldap.mjs`.

## Antivirus

`docker compose --profile av up -d` starts ClamAV; set `CLAMAV_ADDR=localhost:3310`
and `CLAMAV_REQUIRED=true` (uploads are refused while the scanner is down).
Every upload is scanned before it is stored; blocked files appear in the audit
log as `files.blocked` (with the file's SHA-256).

- Several scanners: `CLAMAV_ADDR=clamd-1:3310,clamd-2:3310`. Scans go
  round-robin; a scanner that can't be reached is skipped for
  `CLAMAV_BACKOFF_SECS` (default 15) and the scan moves to the next one. Only
  when every scanner fails is the scan an error (refused with
  `CLAMAV_REQUIRED=true`). A virus or a clamd error reply is an answer, not an
  outage, so it never fails over.
- Upload limit: `UPLOAD_MAX_MB` (default 25). clamd's `StreamMaxLength`
  (default 100M; in the clamav image set `CLAMD_CONF_StreamMaxLength=300M`)
  must be at least that, or bigger files are refused as "too large to be
  checked for viruses". Uploads are streamed to a private temp folder
  (`UPLOAD_DIR/.incoming`), never held in memory: size limit, type check and
  SHA-256 on the way in, then the ClamAV scan from that file, then a streamed
  copy into storage. The temp file is always removed.

## Turning huddles off, ending a call

- Admin console › Authentication › *Huddles* has a switch for the microphone
  and one for the camera. They apply to everyone at once, also in calls in
  progress, and LiveKit enforces them. With both off there are no huddles: the
  ones in progress end and the huddle button disappears. Screen sharing stays
  available while huddles are on. Cameras take most of the line: about 27 Mbit/s
  for a call of five, against 1 Mbit/s for voices.
- *End for all* in the huddle window closes one call for everyone. In a channel
  the person who started it (or, once they leave, whoever has been in it
  longest) and admins in the call have it; in a DM both people do.

The server also tells LiveKit to disconnect the room, at `LIVEKIT_API_URL`
(default: `LIVEKIT_PUBLIC_URL`). It must reach that address.

## Huddles across NAT / VPN

LiveKit's built-in TURN is on (`infra/livekit.yaml`, UDP 3478). For production
use `infra/livekit.prod.example.yaml` (TURN over TLS on 443).

## Monitoring

Set `METRICS_TOKEN` (16+ chars) and scrape `GET /api/metrics` with
`Authorization: Bearer <token>` (Prometheus text: up, users, messages, messages
in 24h, file bytes, people online, websockets, DB pool). `GET /api/health` for
load balancers.

## Backups

`node scripts/backup.mjs [dir]` writes `db-<time>.dump` (pg_dump) and
`uploads-<time>.tar.gz`, keeps 14 days (`BACKUP_KEEP_DAYS`). Run it nightly
(Task Scheduler / cron) and copy the folder off the host. Restore steps are at
the top of the script.

## Object storage (S3 / MinIO / Ceph)

Set `S3_ENDPOINT`, `S3_BUCKET` (default `openping`), `S3_ACCESS_KEY`,
`S3_SECRET_KEY` (and `S3_REGION` if needed). The bucket is created on start and
stays private; files are served only through the app's permission checks. Files
uploaded before the switch are still read from `UPLOAD_DIR`. Local test store:
`docker compose --profile s3 up -d` (RustFS on :4300, console :4301,
openping / openping-dev-s3).

Files are streamed both ways, so memory doesn't grow with file size or the
number of downloads: a download's `Range` header (video seeking) is passed
through as an S3 range GET (or a seek on disk) and the body is streamed to the
client; uploads, recordings and compliance archives are sent from a file on
disk, as one PUT up to `S3_PART_SIZE_MB` (default 64) and as a multipart
upload above it. Every request is signed with SigV4 over the real SHA-256 of
its payload. Measured (20 parallel downloads of a 200 MB file from S3): server
peak working set 44 MB, where reading whole files into memory needed 2.9 GB
for 10 parallel downloads.

## SIEM / log shipping

`SIEM_SYSLOG_ADDR=siem.acmecorp.local:514` (+ `SIEM_SYSLOG_PROTO=tcp` if wanted)
sends every audit event (sign-ins, failed sign-ins, 2FA, admin changes,
exports, blocked files...) as RFC 5424 syslog with a JSON body.
`LOG_FORMAT=json` makes the server log one JSON object per line for
Filebeat / Fluent Bit.

## Compliance export (Actiance / Global Relay / CSV)

Admin console → Export → *Compliance export*: pick a format and a UTC date
range, run it, download the ZIP later (each run, its SHA-256 and every
download are audited). Archives contain every message, each previous version
of an edited message, deletions (edit/delete history is kept, see legal hold)
and the attachments:

- `actiance` — `actiance_export.xml` (Smarsh/Actiance Vantage `FileDump` →
  `Conversation` per channel with `ParticipantEntered/Left`, `Message`,
  `FileTransferStarted/Ended`, times in Unix seconds UTC) + `files/`
- `globalrelay` — `globalrelay/<day>/<channel>-<id>.eml`, one MIME message per
  channel per day (text + HTML transcript, attachments as parts,
  `X-GlobalRelay-MsgType: Chat`)
- `csv` — `posts.csv` (one row per message / version / deletion) + `files/`

Daily job for the previous UTC day (one server instance runs it):

```
COMPLIANCE_EXPORT_FORMAT=actiance   # or globalrelay / csv; unset = no daily job
COMPLIANCE_EXPORT_TIME=01:00        # UTC
COMPLIANCE_EXPORT_DIR=/srv/compliance  # unset: file storage (UPLOAD_DIR or S3)
```

Test: `BASE_URL=http://localhost:4200 node e2e/compliance-export.mjs`.

## Huddle recording (LiveKit Egress)

Anyone in a huddle can record it; everyone in it sees a red *Recording* badge.
When it stops (or the huddle ends, or after `RECORDING_MAX_MINUTES`) the file
is moved into file storage and posted in the huddle's channel / DM. Admins can
turn recording off per workspace (Admin console → Export). Everything stays
on-prem.

Egress needs Redis, and LiveKit must use the same Redis, so start LiveKit with
`infra/livekit-recording.yaml` (= `livekit.yaml` + `redis:`):

```
LIVEKIT_CONFIG=livekit-recording.yaml docker compose --profile recording up -d
HUDDLE_RECORDING=local          # egress writes to ./server/data/recordings (/out in the container)
RECORDING_VIDEO=false           # true: MP4 with the video grid (headless Chrome, ~1 GB RAM more)
RECORDING_TEMPLATE_URL=http://host.docker.internal:4100/recording-template  # video: film the huddle page (avatars for people without a camera)
RECORDING_MAX_MINUTES=120
LIVEKIT_API_URL=http://localhost:4280   # default: LIVEKIT_PUBLIC_URL with ws -> http
```

Default output is audio-only OGG/Opus. `HUDDLE_RECORDING=s3` makes egress
upload to the S3 bucket instead of a shared folder (when the server and egress
don't share a disk; `RECORDING_S3_ENDPOINT` if egress reaches S3 at another
address). Production: egress keys in `infra/egress.yaml` must match LiveKit's.

## Shared channels with other OpenPing servers (federation)

Like Slack Connect between two self-hosted servers (e.g. Acmecorp and a
subsidiary). Off by default:

```
FEDERATION_ENABLED=true
FEDERATION_PUBLIC_URL=https://chat.acmecorp.example   # how the other server reaches /api/federation/*
FEDERATION_SERVER_NAME=Acmecorp                   # remote people show as "Aysel@Acmecorp"
FEDERATION_KEY_FILE=/run/secrets/federation_key      # optional; default: key stored in the database
```

Each server gets a stable id and an Ed25519 key on first start (published at
`GET /api/federation/.well-known`). Admin console → *Shared channels*: one
admin creates a one-time invite (24 h), the other pastes it; the servers pin
each other's keys. Then share a channel; the other admin maps it to a new or
existing channel. Messages, edits, deletes, reactions, thread replies and
attachments sync both ways (attachments are fetched from the origin with a
signed request and re-checked: type allow-list + ClamAV). Remote people are
read-only guests (can't sign in or be DMed, "EXTERNAL" badge); the channel
shows "Shared with X". Every request is signed (Ed25519 over method, path,
both server ids, timestamp, nonce and the canonical-JSON body hash); replays
and requests older than 5 minutes are refused. Events wait in a durable
outbox, retried with backoff and kept in order per channel, so an outage
loses nothing. Retention and legal holds apply locally (a retention purge is
not sent as a delete). Channels classified Confidential / Restricted / Secret
(`FEDERATION_BLOCKED_CLASSIFICATIONS`) can't be shared;
`FEDERATION_CONFIDENTIAL_OVERRIDE=true` allows it with a reason, audited.
Reclassifying a shared channel that way stops the share. All federation
actions and received events are in the audit log. Only new messages sync (no
history from before the share). Test: `node e2e/federation.mjs` (starts two
servers on ports 4261/4262 with databases `openping_fed_a` / `openping_b`).

## High availability (several server nodes)

Run any number of server nodes against the same Postgres behind a load
balancer; there is nothing to switch on. Example with two nodes and nginx:
`docker-compose.ha.example.yml` + `infra/nginx-ha.conf` (WebSocket upgrade,
`least_conn`, no sticky sessions needed).

- Realtime events cross nodes via Postgres `LISTEN/NOTIFY`. Each node delivers
  its own events to its sockets directly and skips them when they come back
  (node id in the payload). Events over NOTIFY's 8000-byte limit are parked in
  the unlogged `realtime_events` table and sent by id. A lost listener
  connection is detected (self-ping every 20 s) and reconnected; its sockets
  are then told to refetch everything, so nothing is missed.
- Optional `REALTIME_REDIS_URL=redis://[user:password@]host:6379[/db]` uses
  Redis pub/sub as that bus instead (same events, same self-ping, reconnect
  and refetch-everything-after-a-gap; no size limit). Plain TCP only: keep
  Redis on the private network. Without it, `LISTEN/NOTIFY` is used.
- Fan-out is targeted: a message, edit, reaction or pin only reaches that
  channel's members (plus, for public channels, everyone else who may open
  it, who refetch just that channel's messages) or the DM's two people, and
  names the queries to refetch and the channel / DM / thread they belong to,
  so clients refetch a handful of queries instead of all of them (bursts are
  coalesced for 50 ms). Anything else still refreshes the whole workspace.
  Member lists are cached per node and dropped on every membership change
  (and after 60 s). Load test: `node e2e/load/realtime-load.mjs` (see its
  header).
- Unread badges and the sidebar's "most recent activity" sort are pushed as
  small deltas (a message at time T in channel X, mentioning you or not; you
  read X up to T; X's last activity is T) instead of every member refetching
  `unread.get` / `channels.get` on every message. The server works out who is
  mentioned with the same rule `unread.get` uses; clients add up and refetch
  whenever they can't be sure, plus on reconnect, on focus after a minute and
  every 5 minutes. Only clients that ask for deltas get them; everyone else
  (and nodes from before deltas) still refetches, so web and server can be
  upgraded in any order. `REALTIME_DELTAS=0` turns deltas off.
- Presence and huddles live in Postgres (heartbeat every 25 s, 70 s window),
  so online status and huddle cleanup are correct across nodes.
- Background jobs (retention, scheduled messages/reminders, huddle sweeper,
  search indexer, housekeeping) run on one node only: each job is a
  `pg_try_advisory_lock` held on a dedicated connection. If that node dies,
  Postgres drops its locks and another node takes the jobs within a minute
  (the scheduler within seconds). The lock session is checked before every
  run; jobs are idempotent, so a brief overlap during failover is harmless.
- Requirements: the same `JWT_SECRET` on every node (sessions and WebSocket
  tickets are signed tokens, checked by any node), shared file storage (S3;
  a local `UPLOAD_DIR` exists on one node only), and `TRUSTED_PROXIES` set to
  the load balancer's address so audit logs and IP allowlists see the real
  client IP. Optional `CLUSTER_NODE_ID` names a node in logs.
- Don't let people reach the Next.js port (4100) directly in production: it
  passes on whatever `X-Forwarded-For` a browser sends, so a made-up address
  would reach the audit log, IP allowlists and the sign-in limit. Put a proxy
  in front that overwrites the header, as `infra/nginx-ha.conf` does.
- New messages, names and statuses travel over the realtime bus (Postgres
  NOTIFY or `REALTIME_REDIS_URL`), so protect Redis like the database: private
  network, password, TLS. Workspaces with an IP allowlist, required 2FA or
  terms never get message content over the WebSocket; their clients fetch it.
- Wrong passwords are limited per node: 10 in 15 minutes for one account from
  one address, 100 for one account, 300 for one address.
- Postgres is the one shared component: make it highly available itself
  (Patroni / your org's managed cluster; see "Postgres HA" below). Each node
  uses its pool plus a few extra direct connections (listener, job locks).
- Metrics: `openping_cluster_nodes`, `openping_cluster_people_online`
  (`people_online` / `websockets` are per node).
- Test: start two nodes on ports 4221/4222, then `node e2e/ha.mjs`.

## Postgres HA (PgBouncer, streaming replica)

Many server nodes each keep a pool of 20 connections
(`DATABASE_MAX_CONNECTIONS`); put PgBouncer in front
of Postgres so they share a small number of real ones. Use **transaction
pooling** with PgBouncer **1.21 or newer** and `max_prepared_statements` set
(sqlx uses prepared statements). A transaction pooler can't hold a session,
so the few things that need one go to Postgres directly:

```
DATABASE_URL=postgres://openping:...@pgbouncer:6432/openping     # every query (pooled)
DATABASE_DIRECT_URL=postgres://openping:...@pg-primary:5432/openping  # LISTEN/NOTIFY, advisory locks, migrations
```

`DATABASE_DIRECT_URL` carries the realtime `LISTEN` connection, the session
advisory locks (background job leader election, compliance export and LDAP
sync locks) and the migration lock: about 3-6 connections per node. Without
it everything uses `DATABASE_URL`, which is right when that is Postgres itself
(or PgBouncer in session mode).

The server turns Postgres JIT off for its connections (`SET jit = off`: it
costs these short queries far more than it saves). Behind a transaction pooler
a session setting doesn't stay with the client, so set it on the role instead:
`ALTER ROLE openping SET jit = off;`

- Local test: `docker compose --profile pgbouncer up -d` (PgBouncer on :4211
  in front of the dev Postgres on :4210), then
  `DATABASE_URL=postgres://openping:openping@localhost:4211/openping
  DATABASE_DIRECT_URL=postgres://openping:openping@localhost:4210/openping`.
  Verified: `e2e/ops.mjs` (6/6) and `e2e/ha.mjs` with two nodes (10/10)
  through PgBouncer 1.26.
- `docker-compose.db-ha.example.yml`: a Postgres 17 primary, a hot-standby
  streaming replica (physical slot, `pg_basebackup -R`) and PgBouncer.
  Failover there is manual (`pg_ctl promote`, then repoint); in production use
  Patroni (etcd/Consul) or your org's managed cluster, with a virtual IP / DNS
  name that follows the primary so neither URL changes. After a failover the
  realtime listener reconnects and tells clients to refetch, and job locks
  are re-taken on the new primary.

## Scaling huddles, recording and antivirus

`docker-compose.scale.example.yml` sketches the layout: two LiveKit nodes
sharing Redis, two egress workers, two ClamAV scanners.

- **LiveKit**: nodes register in Redis; a room lives on one node and clients
  can connect to any node (the signal connection is relayed), so a plain
  TCP/HTTPS load balancer over the nodes works (`LIVEKIT_PUBLIC_URL` points at
  it). One huddle must fit on one node. Each node needs its own UDP range
  reachable by clients (`node_ip`) and TURN for locked-down networks
  (`infra/livekit.prod.example.yaml`).
- **Egress** (recording): workers take jobs from Redis while they have CPU
  headroom (`cpu_cost` in the egress config), so capacity grows with workers.
  With workers on other hosts use `HUDDLE_RECORDING=s3` (no shared folder).
  The server streams the finished file into storage (moved on one disk,
  multipart upload to S3), so recording length doesn't affect its memory.
- **ClamAV**: `CLAMAV_ADDR=a:3310,b:3310` (round-robin, failover, backoff; see
  Antivirus). Each clamd holds the signatures in memory.

Sizing, measured on the dev box (20 logical CPUs, Docker Desktop) with
`docker stats` while `e2e/huddle-recording.mjs` recorded one 1-video +
1-audio huddle, and the server's peak working set under the file benchmarks:

| Component | Per unit | Measured |
|---|---|---|
| Egress, video recording (room composite, headless Chrome, 720p MP4) | 2-3 cores, ~1 GB RAM per concurrent recording | avg 1.7 / peak 2.2 cores, peak 677 MiB (47 MiB idle) |
| Egress, audio-only recording (OGG) | ~0.5 core, ~200 MB | not measured here (no Chrome; LiveKit's guidance) |
| LiveKit SFU | scales with tracks forwarded; 1 small huddle | peak 0.16 core, 57 MiB |
| clamd | ~1-1.2 GB RAM each (signatures), 1 core per concurrent scan | 1.0 GiB resident |
| OpenPing server, 20 parallel 200 MB downloads (S3) | flat, independent of file size | peak working set 44 MB |
| OpenPing server, 20 parallel 200 MB uploads | flat (2 MB in memory, rest on disk) | peak working set 48 MB |

Rule of thumb: one egress worker VM with 8 cores / 4 GB handles 2-3
concurrent video recordings or ~10 audio ones; add workers for more. Keep
UDP and TURN reachable for every LiveKit node.

## Load testing / capacity

`node scripts/loadtest-matrix.mjs --api <server> --users 200,500,1000,2000 --rates 1,5` runs the realtime load
test over a matrix on a **test server** and writes `load-results/<date>/REPORT.md` (delivery latency, RPC/s,
server and Postgres CPU, errors, an "Unread drift" check that must be 0, a verdict per size). Step-by-step guide for IT: [docs/LOAD-TESTING.md](docs/LOAD-TESTING.md).

## Search (OpenSearch, optional)

Message search runs on Postgres by default. For large installs set
`OPENSEARCH_URL` (plus `OPENSEARCH_INDEX`, default `openping-messages`;
`OPENSEARCH_USERNAME` / `OPENSEARCH_PASSWORD` / `OPENSEARCH_CA_FILE` for a
secured cluster). Local test instance: `docker compose --profile search up -d`
then `OPENSEARCH_URL=http://localhost:4320` - that container has the security
plugin **off and is for development only**; in production use a TLS-enabled
cluster with a dedicated user that may only write/read this index.

- Every message insert/edit/delete (any path: app, webhooks, retention,
  cascades) is recorded by a database trigger in `search_outbox`; the cluster
  leader ships it with the bulk API and retries with backoff while OpenSearch
  is down. Sending a message never waits for OpenSearch.
- Access control is never taken from the index: queries are limited to the
  channels and DMs the user can see now, and every hit is re-checked by the
  same Postgres query (membership, private channels, guests, filters) as the
  plain search. Results carry `highlights` (HTML-escaped, `<mark>` around
  matches).
- If OpenSearch errors or times out, search falls back to Postgres and skips
  OpenSearch for 30 s.
- A new, empty index is filled automatically. Rebuild from scratch:
  `openping-server --reindex` (drops and recreates the index, then exits);
  per workspace: admin RPC `admin.searchReindex`. Queue size:
  `openping_search_index_queue` in /api/metrics.
- All nodes must share the same `OPENSEARCH_URL` setting (a node started
  without it switches the outbox trigger off).
- Test: `STOP_OPENSEARCH=1 node e2e/search.mjs` against a server with
  `OPENSEARCH_URL` set.

## Forgotten passwords

OpenPing sends no e-mail; a Workspace Admin resets the password in admin
console › Members › *Reset password*. That signs the person out everywhere and
shows a temporary password once. It is valid for 24 hours and only lets them
choose a new one; two-factor authentication stays on, and the reset is in the
audit log. An account is shared by all workspaces, so the admin must be an
admin of every workspace the person is in. SSO accounts are reset in the
identity provider. If the only admin is locked out, another account can be made
admin in the database: `UPDATE members SET role = 'admin' WHERE id = '...'`.

## Pictures and security headers

Chats and avatars load small versions of uploaded pictures, made on first use
and stored beside the originals as `<file id>_w128` / `_w720`. They can be
deleted at any time; they are made again when needed.

The web app sends a Content-Security-Policy and forbids framing
(`next.config.mjs`). Turn on Strict-Transport-Security in the proxy once HTTPS
works (commented line in `infra/nginx-ha.conf`).

## Roles & permissions, terms of service, announcement banner

No configuration needed; everything is set in the admin console and is off
until an admin uses it.

- **Roles & permissions** (admin console › Roles & permissions): everyone keeps
  one account type (Workspace Admin = every permission, Member = an editable
  default set, Guest = none plus the usual guest limits). Members can also hold
  custom roles that add permissions from a fixed catalogue
  (`server/src/perms.rs`), e.g. a *Compliance officer* with `view_audit_log`,
  `export_data`, `manage_legal_hold`. Nobody can grant a permission they don't
  hold or change someone who holds more, and at least one person always keeps
  `manage_roles`. Channel settings › Channel permissions can turn off thread
  replies, reactions or @channel/@here in one channel (people with
  `manage_channels` are exempt). Every change is in the audit log.
- **Terms of service** (admin console › Terms of service, markdown): publishing
  a version makes everyone else accept it before they can use the workspace;
  until then every workspace call fails with `403 {"code":"terms_required"}`.
  Acceptances (person, version, time, IP) are listed there and export as CSV;
  publishing empty text turns the terms off.
- **Announcement banner** (admin console › Announcement): text, colour, optional
  link, start/end time, dismissible or not; appears live for everyone.
- Test: `BASE_URL=http://127.0.0.1:4200 node e2e/roles.mjs` (uses fresh accounts
  and a throwaway workspace; needs password sign-up).

## Secrets and production mode

Any of `DATABASE_URL`, `JWT_SECRET`, `LIVEKIT_API_SECRET`, `OIDC_CLIENT_SECRET`,
`S3_ACCESS_KEY`, `S3_SECRET_KEY`, `METRICS_TOKEN`, `OPENSEARCH_PASSWORD` can be read from a file:
`JWT_SECRET_FILE=/run/secrets/jwt` (Docker / Kubernetes secrets, Vault agent).
`APP_ENV=production` refuses to start with development values: short or
default secrets, `COOKIE_SECURE=false`, or demo data enabled.

