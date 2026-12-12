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

## Reference: developer laptop

Postgres in Docker on WSL2, one API node — far below a real server (about 290
simple requests/s in total). With targeted realtime fan-out plus pushed
unread updates, 200 people at 5 msg/s deliver in ~0.17 s (p50) at about 20
requests per message; the first version needed 10 s and ~1500 requests per
message for the same load. 1000 people at 5 msg/s saturate this laptop
(delivery ~5 s), limited by the database connection pool. See the commit
history for the full numbers.
