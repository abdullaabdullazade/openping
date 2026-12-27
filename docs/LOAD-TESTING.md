# Load testing OpenPing on a test server

How to measure how many people one OpenPing installation carries, on a
**staging / test server** that looks like production. Never run this against
production: it creates up to a few thousand test accounts and floods a test
workspace with messages.

## What it simulates

Each simulated person signs in, opens a WebSocket and holds the same live
queries a real browser holds on a channel page (about 32). Messages are sent at
a fixed rate across 20 channels and some DMs. The tool measures:

- **Delivery latency** — from one person sending until another person who is
  looking at that channel has the message. This is what people feel.
- **Send latency** (`messages.create`), **RPC requests per second**, errors.
- **Server CPU / RAM and Postgres CPU / transactions** — only when the tool runs
  on the same machine as the server and Postgres.

## 1. Prepare the test server

1. Install OpenPing as in production (`docker compose up -d`, the server binary
   or the HA compose), with the production settings you want to measure
   (number of nodes, PgBouncer, Redis bus, S3 …).
2. Note the URL of the API server (or the load balancer), e.g.
   `http://10.0.0.21:4200`.
3. `ALLOWED_ORIGINS` in the server's environment must contain the origin the
   tool sends (default `http://localhost:4100`; change it with `ORIGIN=`).
4. The tool creates its test users directly in Postgres. It needs `docker` on
   the machine it runs on and the name of the Postgres container
   (`PG_CONTAINER`, default `openping-postgres-1`). Simplest: run the tool on
   the database host. With a managed / non-Docker Postgres, run it on a host
   that has a Postgres container pointing at the same database, or create the
   users with your own SQL (see `setup` in `e2e/load/realtime-load.mjs`).

## 2. Run the test

On the test server (Node.js 22 or newer, repository checked out):

```sh
cd openping
PG_CONTAINER=openping-postgres-1 ORIGIN=http://localhost:4100 \
node scripts/loadtest-matrix.mjs --api http://127.0.0.1:4200 \
     --users 200,500,1000,2000 --rates 1,5 --duration 60 --warmup 15
```

- `--users` / `--rates`: the matrix. 5 msg/s across the org is a busy day;
  1 msg/s is normal.
- Several API nodes behind no load balancer: `--api http://a:4200,http://b:4200`
  spreads the simulated people over the nodes.
- A run whose delivery p95 is over 10 s counts as saturated; bigger user counts
  at that rate are skipped (`--stop-p95` to change).
- Takes about `(duration + warmup + ~30 s) × runs`: the default matrix is
  roughly 15–20 minutes.
- Afterwards the test workspace `ws_load` and its users are deleted
  (`--keep` to keep them). Audit log rows of `ws_load` stay — the audit log is
  append-only by design.

The machine running the tool needs CPU too: about 1 core per 500 simulated
people. For 2000+ people run it from a separate client machine (then server
CPU/RAM columns are empty — read them from the server's monitoring, e.g. the
Prometheus metrics at `/api/metrics`).

## 3. Read the result

The report is written to `load-results/<date>/REPORT.md`, with the raw JSON of
every run beside it. Send the folder back to the OpenPing team.

| Verdict | Meaning |
|---|---|
| ✅ good | delivery p95 ≤ 1 s — feels instant |
| 🟡 slow | delivery p95 ≤ 3 s — usable, close to the limit |
| 🔴 saturated | slower — this size needs more capacity |
| ⚠️ unread drift | a simulated client's unread badges differ from the server — a bug, report it |

The **Unread drift** column must always be 0. The test clients keep their
unread counts from the server's pushed updates (like the real app does) and
compare them with a fresh fetch at the end of each run.

The largest ✅ row is the capacity of this setup. If it saturates, look at which
column hits its limit first:

- **Server CPU** near the core count → add API nodes (see "High availability"
  in the README).
- **PG CPU** high / many transactions → bigger database machine, PgBouncer,
  read replica (see "Postgres HA").
- Neither → network or the load-test machine itself; run the tool from a
  separate machine.

## Reference: 1000 people on 6 CPUs

December 2026. API server and Postgres 17 pinned to the same 6 logical CPUs of
an i7-13700H (Postgres capped at 4 GB), 300,000 messages, 1000 connected
people, 25 s per run, tool on the other CPUs. Next.js and nginx not included;
rented vCPUs may be slower.

| Msg/s, whole org | Delivery p50 / p95 before | after | RPC/s after |
|---|---|---|---|
| 1 | 370 / 666 ms | 32 / 44 ms | 31 |
| 5 | 518 / 1172 ms | 34 / 56 ms | 89 |
| 15 | 6757 / 9865 ms | 51-58 / 106-175 ms | 124-156 |
| 40 | not measured | 82 / 184 ms | 176 |

"After" = new messages, presence, names and new members pushed over the
WebSocket instead of refetched, and open channels marked read every 5-10 s.
No errors or drift. Connecting all 1000 took 24-34 s (before: 112-122 s).
Server memory stayed under 750 MB. The 5 and 40 msg/s runs predate the last
server change (no content over the socket in restricted workspaces). Such
workspaces (IP allowlist, required 2FA, terms) still refetch messages.

100 people on 2 of those CPUs (Postgres capped at 1 GB): 34 / 120 ms at
1 msg/s, 18 / 28 ms at 10 msg/s, about 0.1 cores in all once connected.

Opening a channel in that 1000-person workspace, in Chromium slowed down 4x:
1.5-2.0 s (3.4-3.7 s before the sidebar drew only the people in view). Check
the web app at this size with `node e2e/large-workspace.mjs`.

LiveKit on the same 6 CPUs, 5 people per call:

| Calls | CPU cores | RAM | Outgoing |
|---|---|---|---|
| 20 audio | 1.2 | 400 MB | 20 Mbit/s |
| 3 video (720p) | 0.6 | 680 MB | 54 Mbit/s |
| 10 video (720p) | 1.7 | 480 MB | 266 Mbit/s |

With 20 audio and 5 video calls running beside 15 msg/s, delivery was 60 / 632 ms
and calls lost under 0.05 % of packets. Network is the first limit for video.

## Reference: developer laptop

Postgres in Docker on WSL2, one API node — far below a real server (about 290
simple requests/s in total). With targeted realtime fan-out plus pushed
unread updates, 200 people at 5 msg/s deliver in ~0.17 s (p50) at about 20
requests per message; the first version needed 10 s and ~1500 requests per
message for the same load. 1000 people at 5 msg/s saturate this laptop
(delivery ~5 s), limited by the database connection pool. See the commit
history for the full numbers.
