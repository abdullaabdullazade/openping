// Realtime load test: N simulated users, each with a WebSocket and the live
// queries a real browser holds on a channel page, refetching them the way
// src/lib/backend/remote.ts does when the server says "invalidate".
//
// Needs the dev database (docker container openping-postgres-1) and a server
// you started yourself (never the shared one on 4200), e.g. in server/:
//   BIND_ADDR=127.0.0.1:4221 CLUSTER_NODE_ID=rt-a ./openping-server.exe
//
//   node e2e/load/realtime-load.mjs setup   --users 1000          # test users + workspace ws_load
//   node e2e/load/realtime-load.mjs run     --users 200 --rate 5 --duration 60 [--client legacy|scoped|delta]
//   node e2e/load/realtime-load.mjs cleanup                        # drop ws_load and its users
//
// Options (flags or env): --api http://127.0.0.1:4221[,http://127.0.0.1:4222] (clients spread over nodes),
// --users, --channels 20, --per-user 5 (channels each user is in, besides #general),
// --rate msgs/s (whole run), --duration s, --warmup s, --workers N, --client
// (legacy = old remote.ts: every event refetches everything, no debounce;
//  scoped = remote.ts before deltas: scope/only matching + 50 ms coalescing;
//  delta = current remote.ts: scoped + applies the server's deltas
//  (src/lib/backend/delta.ts) instead of refetching, sends the tags of the
//  answers it holds and marks an open channel read every 5-10 s; at the end checks every client's kept unread.get / channels.get against a
//  fresh answer: "drift" in the output must be 0),
// --dm 0.1 (share of messages / viewers in a DM), --mentions 0 (share of
// messages with @here or @load = every load user's first name), --json out.json.
//
// Measures (only inside the measurement window, after warm-up): RPC requests/s
// hitting the server (by name), latency of messages.create, delivery latency
// (send -> a recipient viewing that channel has it in its messages.get), server
// CPU + memory (process found by its listening port), Postgres CPU (container
// cgroup) and transactions / rows read (pg_stat_database).
//
// Leaves rows in audit_log (append-only by design) for workspace ws_load.

import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import http from "node:http";
import os from "node:os";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
// the app's own matching rule (plain TypeScript, loaded with node's type stripping)
import { covers } from "../../src/lib/backend/scope.ts";
import { applyToQuery, concerns, forgetRead, isDelta, trackUnread, unreadView } from "../../src/lib/backend/delta.ts";

const WS_ID = "ws_load";
const ORIGIN = process.env.ORIGIN ?? "http://localhost:4100";
const PG = process.env.PG_CONTAINER ?? "openping-postgres-1";
const execFileP = promisify(execFile);
const pad = (n, w = 5) => String(n).padStart(w, "0");
const userId = (i) => `lu_${pad(i)}`;
const memberId = (i) => `lm_${pad(i)}`;
const email = (i) => `load-${pad(i)}@load.openping.test`;
const chanId = (j) => `lc_${pad(j, 3)}`;

function opts() {
  const a = process.argv.slice(2);
  const o = { cmd: a[0] };
  for (let i = 1; i < a.length; i++) if (a[i].startsWith("--")) o[a[i].slice(2)] = a[i + 1]?.startsWith("--") || a[i + 1] === undefined ? "1" : a[++i];
  const env = (k, d) => o[k] ?? process.env[`LOAD_${k.toUpperCase().replace(/-/g, "_")}`] ?? d;
  return {
    cmd: o.cmd,
    api: env("api", "http://127.0.0.1:4221").split(","),
    users: +env("users", 200),
    channels: +env("channels", 20),
    perUser: +env("per-user", 5),
    rate: +env("rate", 5),
    duration: +env("duration", 60),
    warmup: +env("warmup", 15),
    workers: +env("workers", Math.max(1, Math.min(6, Math.floor(os.cpus().length / 4)))),
    client: env("client", "scoped"),
    dm: +env("dm", 0.1),
    mentions: +env("mentions", 0),
    json: env("json", ""),
    seed: +env("seed", 42),
  };
}

// deterministic layout shared by setup and run
function channelsOf(i, o) {
  const set = new Set([1]); // #general (everyone)
  for (let k = 0; set.size < Math.min(o.perUser + 1, o.channels); k++) set.add(2 + ((i * 7 + k * 13 + Math.floor(i / 3)) % (o.channels - 1)));
  return [...set].map(chanId);
}
const dmOf = (i) => `lv_${pad(Math.ceil(i / 2))}`; // users (2k-1, 2k) share one DM

function psql(sql) {
  return execFileSync("docker", ["exec", "-i", PG, "psql", "-U", "openping", "-d", "openping", "-tAq", "-v", "ON_ERROR_STOP=1"], {
    input: sql,
    encoding: "utf8",
    maxBuffer: 64 << 20,
  }).trim();
}

function setup(o) {
  const n = o.users;
  const rows = [];
  for (let i = 1; i <= n; i++) for (const c of channelsOf(i, o)) rows.push(`('${c}','${memberId(i)}',0)`);
  psql(`
BEGIN;
INSERT INTO users (id, created_at, name, email, password_hash)
  SELECT 'lu_'||lpad(i::text,5,'0'), 0, 'Load User '||i, 'load-'||lpad(i::text,5,'0')||'@load.openping.test',
         (SELECT password_hash FROM users WHERE email = 'demo@openping.local')
  FROM generate_series(1, ${n}) i ON CONFLICT (id) DO NOTHING;
INSERT INTO workspaces (id, created_at, name, user_id, join_code) VALUES ('${WS_ID}', 0, 'Load test', '${userId(1)}', 'LOADTEST99') ON CONFLICT (id) DO NOTHING;
INSERT INTO members (id, created_at, user_id, workspace_id, role)
  SELECT 'lm_'||lpad(i::text,5,'0'), 0, 'lu_'||lpad(i::text,5,'0'), '${WS_ID}', CASE WHEN i = 1 THEN 'admin' ELSE 'member' END
  FROM generate_series(1, ${n}) i ON CONFLICT (id) DO NOTHING;
INSERT INTO channels (id, created_at, name, workspace_id, is_private)
  SELECT 'lc_'||lpad(j::text,3,'0'), 0, CASE WHEN j = 1 THEN 'general' ELSE 'load-'||j END, '${WS_ID}', j > ${o.channels} - 2
  FROM generate_series(1, ${o.channels}) j ON CONFLICT (id) DO NOTHING;
INSERT INTO channel_members (channel_id, member_id, joined_at) VALUES ${rows.join(",")} ON CONFLICT DO NOTHING;
INSERT INTO conversations (id, created_at, workspace_id, member_one_id, member_two_id)
  SELECT 'lv_'||lpad(k::text,5,'0'), 0, '${WS_ID}', 'lm_'||lpad((2*k-1)::text,5,'0'), 'lm_'||lpad((2*k)::text,5,'0')
  FROM generate_series(1, ${Math.floor(n / 2)}) k ON CONFLICT DO NOTHING;
COMMIT;`);
  console.log(psql(`SELECT 'members: '||count(*) FROM members WHERE workspace_id='${WS_ID}'; SELECT 'channel memberships: '||count(*) FROM channel_members cm JOIN channels c ON c.id=cm.channel_id WHERE c.workspace_id='${WS_ID}';`));
}

function cleanup() {
  psql(`BEGIN; DELETE FROM presence WHERE user_id LIKE 'lu\\_%'; DELETE FROM workspaces WHERE id = '${WS_ID}'; DELETE FROM users WHERE id LIKE 'lu\\_%' AND email LIKE '%@load.openping.test'; COMMIT;`);
  console.log("removed ws_load and load users (audit_log rows stay: it is append-only)");
}

// ---- histogram (1 ms buckets to 10 s, 100 ms buckets to 120 s) ---------------
const HB = 10000 + 1100;
const hNew = () => new Uint32Array(HB);
const hAdd = (h, ms) => h[ms < 10000 ? Math.max(0, Math.round(ms)) : Math.min(HB - 1, 10000 + Math.floor((ms - 10000) / 100))]++;
function hPct(h, p) {
  let total = 0;
  for (const x of h) total += x;
  if (!total) return null;
  let want = Math.ceil(total * p), acc = 0;
  for (let i = 0; i < HB; i++) if ((acc += h[i]) >= want) return i < 10000 ? i : 10000 + (i - 10000) * 100;
  return null;
}
const hCount = (h) => h.reduce((a, b) => a + b, 0);

// ---- client side (workers) ----------------------------------------------------

/** The live queries a channel page holds (recorded from a real browser, see
 * e2e/load/README in the report: 32 queries + auto mark-read). */
function liveQueries(view) {
  const ws = { workspaceId: WS_ID };
  const q = [
    ["users.current", {}], ["workspaces.get", {}], ["workspaces.getById", { id: WS_ID }], ["mfa.status", {}],
    ["dnd.getSchedule", {}], ["members.current", ws], ["members.get", ws], ["channels.get", ws], ["unread.get", ws],
    ["presence.get", ws], ["sections.get", ws], ["prefs.get", ws], ["dnd.get", ws], ["dms.list", ws], ["huddles.current", ws],
    ["emoji.list", ws], ["groups.list", ws], ["classifications.list", ws], ["scheduled.list", ws], ["activity.get", ws],
    ["banner.get", ws], ["terms.get", ws], ["federation.remoteMembers", ws], ["saved.ids", ws],
  ];
  const t = view.channelId ? { channelId: view.channelId } : { conversationId: view.conversationId };
  q.push(["messages.get", { ...t, paginationOpts: { numItems: 20, cursor: null } }], ["pins.list", t], ["bookmarks.list", t], ["huddles.get", t]);
  if (view.channelId)
    q.push(["channels.getById", { id: view.channelId }], ["channels.members", { id: view.channelId }], ["federation.channelShares", { ...ws, channelId: view.channelId }]);
  return q;
}

async function workerMain() {
  const { o, users, apis } = workerData;
  // the main thread sends the schedule once every worker is connected
  let t0 = Infinity, windowStart = Infinity, windowEnd = Infinity;
  const started = new Promise((ok) => parentPort.once("message", (m) => ((({ t0, windowStart, windowEnd } = m), ok()))));
  const agents = apis.map(() => new http.Agent({ keepAlive: true, maxSockets: 96 }));
  const inWindow = () => Date.now() >= windowStart && Date.now() < windowEnd;
  const stats = { reqs: {}, errors: 0, attempted: 0, sent: 0, createLat: hNew(), deliveryLat: hNew(), rpcLat: hNew(), events: 0, wsBytes: 0, drift: null };
  const delta = o.client === "delta";
  const KEPT = new Set(["unread.get", "channels.get", "messages.get", "presence.get"]);

  function request(api, ai, path, body, cookie, etag) {
    return new Promise((resolve, reject) => {
      const u = new URL(api + path);
      const data = JSON.stringify(body ?? {});
      const req = http.request(
        { host: u.hostname, port: u.port, path: u.pathname, method: "POST", agent: agents[ai],
          headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data), origin: ORIGIN, ...(cookie ? { cookie } : {}), ...(etag === undefined ? {} : { "x-openping-etag": etag }) } },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString() }));
          res.on("error", reject);
        }
      );
      req.on("error", reject);
      req.end(data);
    });
  }

  class Client {
    constructor(i) {
      this.i = i;
      this.ai = i % apis.length;
      this.api = apis[this.ai];
      this.mine = channelsOf(i, o);
      const r = rnd(i * 7919 + o.seed);
      this.view = r() < o.dm && i <= 2 * Math.floor(o.users / 2) ? { conversationId: dmOf(i) } : { channelId: this.mine[Math.floor(r() * this.mine.length)] };
      this.entries = new Map();
      for (const [name, args] of liveQueries(this.view))
        this.entries.set(`${name}|${JSON.stringify(args)}`, { name, args, inflight: false, dirty: false, pending: false, seen: null, loaded: false, data: undefined, track: null });
      this.deltaCaps = false;
      this.pendingTimer = null;
    }
    async rpc(name, args, etag) {
      const t = Date.now();
      let res;
      try {
        res = await request(this.api, this.ai, `/api/rpc/${name}`, args, this.cookie, etag);
      } catch {
        if (inWindow()) stats.errors++;
        return null;
      }
      if (inWindow()) {
        stats.reqs[name] = (stats.reqs[name] ?? 0) + 1;
        hAdd(stats.rpcLat, Date.now() - t);
        if (res.status >= 400) stats.errors++;
      }
      return res;
    }
    async load(key) {
      const e = this.entries.get(key);
      if (e.inflight) return void (e.dirty = true);
      e.inflight = true;
      e.dirty = false;
      const res = await this.rpc(e.name, e.args, delta ? (e.etag ?? "") : undefined);
      e.inflight = false;
      if (res?.status === 204 && e.etag === undefined) e.dirty = true; // a delta came in meanwhile
      if (res?.status === 200) {
        e.etag = res.headers["x-openping-etag"];
        if (e.name === "messages.get") this.sawMessages(e, JSON.parse(res.text).page);
      }
      // delta clients keep these two (remote.ts load())
      if (delta && res?.status === 200 && KEPT.has(e.name)) {
        const fresh = JSON.parse(res.text);
        if (e.name === "unread.get") {
          e.track = trackUnread(fresh, e.track);
          e.data = unreadView(e.track);
          e.etag = undefined;
        } else e.data = fresh;
        e.loaded = true;
      }
      if (e.dirty) void this.load(key);
    }
    sawMessages(e, page = []) {
      const first = e.seen === null;
      e.seen ??= new Set();
      let fresh = false;
      for (const m of page) {
        if (e.seen.has(m._id)) continue;
        e.seen.add(m._id);
        if (first) continue;
        const hit = /LT\|(\d+)\|/.exec(m.body ?? "");
        if (hit && m.memberId !== memberId(this.i)) {
          fresh = true;
          if (inWindow()) hAdd(stats.deliveryLat, Date.now() - Number(hit[1]));
        }
      }
      if (e.seen.size > 400) e.seen = new Set(page.map((m) => m._id));
      // the open channel is marked read when a new message shows (useMarkRead)
      if (fresh && delta && this.deltaCaps) {
        // the app clears the badge itself and tells the server a bit later
        const at = page[0]._creationTime;
        this.applyDeltas(WS_ID, [{ kind: "read", target: this.view.channelId ?? this.view.conversationId, at }]);
        this.readTimer ??= setTimeout(() => this.flushRead(), 5000 * (1 + Math.random()));
      } else if (fresh) {
        void this.rpc("unread.markRead", { workspaceId: WS_ID, ...this.view }).then(() => {
          if (!(delta && this.deltaCaps)) this.invalidate(["unread.get"]); // with deltas: the server's "read" event
        });
      }
    }
    async flushRead() {
      if (!this.readTimer) return;
      clearTimeout(this.readTimer);
      this.readTimer = null;
      await this.rpc("unread.markRead", { workspaceId: WS_ID, ...this.view });
    }
    /** remote.ts applyDeltas */
    applyDeltas(ws, list) {
      const deltas = list.filter(isDelta);
      for (const [k, e] of this.entries) {
        const mine = KEPT.has(e.name) ? deltas.filter((d) => concerns(e, d)) : [];
        if (!mine.length) continue;
        const r = applyToQuery(e, mine);
        if (r.data !== e.data) e.etag = undefined;
        e.data = r.data;
        if (e.name === "messages.get" && r.data) this.sawMessages(e, r.data.page);
        if (r.refetch) void this.load(k);
      }
    }
    invalidate(only, scope) {
      if (delta && !Array.isArray(only)) for (const e of this.entries.values()) if (e.track) forgetRead(e.track);
      if (o.client === "legacy") {
        for (const [k, e] of this.entries) if (!only || only.includes(e.name)) void this.load(k);
        return;
      }
      for (const e of this.entries.values()) if (covers(e.name, e.args, only, scope)) e.pending = true;
      // coalesce a burst into one refetch per query (remote.ts INVALIDATE_DEBOUNCE_MS)
      this.pendingTimer ??= setTimeout(() => {
        this.pendingTimer = null;
        for (const [k, e] of this.entries) if (e.pending) (e.pending = false), void this.load(k);
      }, 50);
    }
    async start() {
      const r = await request(this.api, this.ai, "/api/auth/signin", { email: email(this.i), password: "demo1234" });
      if (r.status !== 200) throw new Error(`sign-in ${email(this.i)}: ${r.status} ${r.text.slice(0, 200)}`);
      this.cookie = [].concat(r.headers["set-cookie"] ?? []).map((c) => c.split(";")[0]).join("; ");
      for (const k of this.entries.keys()) void this.load(k);
      const { ticket } = JSON.parse((await request(this.api, this.ai, "/api/auth/ws-ticket", {}, this.cookie)).text);
      const caps = delta ? "&caps=delta,facts" : "";
      const ws = new WebSocket(`${this.api.replace(/^http/, "ws")}/api/ws?ticket=${encodeURIComponent(ticket)}${caps}`, { headers: { origin: ORIGIN } });
      this.ws = ws;
      ws.onmessage = (ev) => {
        if (inWindow()) (stats.events++, (stats.wsBytes += ev.data.length));
        let m;
        try {
          m = JSON.parse(ev.data);
        } catch {
          return;
        }
        if (m.type === "hello") this.deltaCaps = Array.isArray(m.caps) && m.caps.includes("delta");
        if (m.type === "invalidate") {
          if (delta && Array.isArray(m.delta)) this.applyDeltas(m.workspaceId, m.delta);
          this.invalidate(m.only, m.scope);
        }
      };
      await new Promise((ok, fail) => ((ws.onopen = ok), (ws.onerror = () => fail(new Error("ws failed")))));
    }
    async send() {
      const toDm = this.i <= 2 * Math.floor(o.users / 2) && Math.random() < o.dm;
      const target = toDm ? { conversationId: dmOf(this.i) } : { channelId: this.mine[Math.floor(Math.random() * this.mine.length)] };
      const mention = Math.random() < o.mentions ? (Math.random() < 0.5 ? " @here" : " @load") : "";
      const body = JSON.stringify({ ops: [{ insert: `LT|${Date.now()}| load message ${Math.random().toString(36).slice(2, 8)}${mention}\n` }] });
      const t = Date.now();
      if (inWindow()) stats.attempted++;
      const res = await this.rpc("messages.create", { workspaceId: WS_ID, ...target, body });
      if (!res) return;
      if (inWindow()) (stats.sent++, hAdd(stats.createLat, Date.now() - t));
      // useMutation: refetch right away (scoped by the server's hint when it gives one)
      const hint = res.headers["x-openping-invalidate"];
      if (o.client === "legacy" || !hint) return this.invalidate();
      try {
        const h = JSON.parse(hint);
        const covered = delta && this.deltaCaps && Array.isArray(h.covered) ? h.covered : [];
        this.invalidate(h.only.filter((n) => !covered.includes(n)), h.scope);
      } catch {
        this.invalidate();
      }
    }
  }

  const clients = users.map((i) => new Client(i));
  // sign in + connect, a few at a time (argon2 per sign-in)
  let next = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (next < clients.length) {
      const c = clients[next++];
      for (let attempt = 1; ; attempt++) {
        try {
          await c.start();
          break;
        } catch (e) {
          // Windows refuses bursts of new loopback connections now and then
          if (attempt < 5) {
            await sleep(500 * attempt);
            continue;
          }
          console.error(String(e.message));
          c.dead = true;
          break;
        }
      }
    }
  }));
  parentPort.postMessage({ ready: clients.filter((c) => !c.dead).length });
  const live = clients.filter((c) => !c.dead);
  await started;
  // message load: this worker's share, Poisson-ish
  const perSec = (o.rate * users.length) / o.users;
  const stopAt = windowEnd;
  const tick = async () => {
    while (Date.now() < stopAt) {
      await sleep(-Math.log(1 - Math.random()) * (1000 / Math.max(perSec, 0.001)));
      if (Date.now() >= t0 && Date.now() < stopAt && live.length) void live[Math.floor(Math.random() * live.length)].send();
    }
  };
  await tick();
  await sleep(delta ? 4000 : 1500);
  // delta clients: does what they kept match a fresh answer?
  if (delta) {
    await Promise.all(live.map((c) => c.flushRead())); // what leaving the channel does
    await sleep(1000);
    stats.drift = await checkDrift(live);
  }
  for (const c of live) c.ws?.close();
  parentPort.postMessage({ stats });

  async function checkDrift(cs) {
    const out = { clients: 0, unreadGet: 0, channelsGet: 0, messagesGet: 0, examples: [] };
    const ids = (d) => [d?.page?.map((m) => m._id), d?.isDone, d?.continueCursor];
    const strip = (m) => JSON.stringify(Object.fromEntries(Object.entries(m ?? {}).sort().map(([k, v]) => [k, [v.unread, v.mentions, v.last]])));
    // lastActivity matters for the channels you're in (sidebar sort); others'
    // only refresh with the list itself, as before deltas
    const acts = (l) => JSON.stringify((l ?? []).filter((c) => c.isMember).map((c) => [c._id, c.lastActivity]).sort());
    for (let i = 0; i < cs.length; i += 8) {
      await Promise.all(cs.slice(i, i + 8).map(async (c) => {
        for (const e of c.entries.values()) {
          if (!["unread.get", "channels.get", "messages.get"].includes(e.name) || e.inflight || e.dirty) continue;
          const res = await request(c.api, c.ai, `/api/rpc/${e.name}`, e.args, c.cookie).catch(() => null);
          if (!res || res.status >= 400) continue;
          const fresh = JSON.parse(res.text);
          const same =
            e.name === "unread.get" ? strip(e.data) === strip(fresh) : e.name === "channels.get" ? acts(e.data) === acts(fresh) : JSON.stringify(ids(e.data)) === JSON.stringify(ids(fresh));
          if (!same) {
            out[{ "unread.get": "unreadGet", "channels.get": "channelsGet", "messages.get": "messagesGet" }[e.name]]++;
            if (out.examples.length < 3) out.examples.push({ user: c.i, query: e.name, kept: e.name === "unread.get" ? e.data : undefined, fresh: e.name === "unread.get" ? fresh : undefined });
          }
        }
        out.clients++;
      }));
    }
    return out;
  }
}

function rnd(seed) {
  let s = seed >>> 0 || 1;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- main --------------------------------------------------------------------

function pidOnPort(port) {
  if (process.platform === "linux") {
    const out = execFileSync("ss", ["-ltnpH", `sport = :${port}`], { encoding: "utf8" });
    return +(/pid=(\d+)/.exec(out)?.[1] ?? 0) || null;
  }
  const out = execFileSync("netstat", ["-ano", "-p", "TCP"], { encoding: "utf8" });
  for (const l of out.split("\n")) {
    const p = l.trim().split(/\s+/);
    if (p[1]?.endsWith(`:${port}`) && p[3] === "LISTENING") return +p[4];
  }
  return null;
}
/** CPU and memory every 2 s. Windows: one long-lived PowerShell printing "<ms> <pid> <cpu s> <bytes>" every 2 s (no blocking calls). */
function startSampler(pids) {
  const samples = [];
  if (!pids.length) return { samples, stop() {} };
  if (process.platform === "linux") {
    const timer = setInterval(() => {
      for (const pid of pids) {
        // after the name in parentheses: utime and stime (ticks of 10 ms), rss (pages of 4 KB)
        const f = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1).split(" ");
        samples.push({ t: Date.now(), pid, cpu: (+f[11] + +f[12]) / 100, mem: +f[21] * 4096 });
      }
    }, 2000);
    return { samples, stop: () => clearInterval(timer) };
  }
  const ps = `while ($true) { $t = [DateTimeOffset]::Now.ToUnixTimeMilliseconds(); Get-Process -Id ${pids.join(",")} | ForEach-Object { "$t $($_.Id) $($_.CPU) $($_.WorkingSet64)" }; Start-Sleep -Milliseconds 2000 }`;
  const child = spawn("powershell", ["-NoProfile", "-Command", ps], { stdio: ["ignore", "pipe", "ignore"] });
  let buf = "";
  child.stdout.on("data", (d) => {
    buf += d;
    const lines = buf.split(/\r?\n/);
    buf = lines.pop();
    for (const l of lines) {
      const [t, pid, cpu, mem] = l.trim().split(/\s+/).map(Number);
      if (t) samples.push({ t, pid, cpu, mem });
    }
  });
  return { samples, stop: () => child.kill() };
}
async function pgStats() {
  const sh = async (args) => (await execFileP("docker", args, { encoding: "utf8" })).stdout.trim();
  const usage = +(await sh(["exec", PG, "sh", "-c", "grep usage_usec /sys/fs/cgroup/cpu.stat | head -1 | cut -d' ' -f2"]));
  const row = await sh(["exec", PG, "psql", "-U", "openping", "-d", "openping", "-tAc", "SELECT xact_commit, tup_returned, tup_fetched FROM pg_stat_database WHERE datname = 'openping'"]);
  const [xact, ret, fetched] = row.split("|").map(Number);
  return { t: Date.now(), usage, xact, ret, fetched };
}

async function run(o) {
  const n = +psql(`SELECT count(*) FROM members WHERE workspace_id = '${WS_ID}'`);
  if (n < o.users) throw new Error(`only ${n} load members: run setup --users ${o.users} first`);
  const pids = o.api.map((a) => pidOnPort(new URL(a).port)).filter(Boolean);
  console.log(`servers: ${o.api.join(", ")} (pids ${pids.join(", ") || "?"}); ${o.users} users, ${o.rate} msg/s, client=${o.client}, workers=${o.workers}`);
  const W = o.workers;
  const slices = Array.from({ length: W }, () => []);
  for (let i = 1; i <= o.users; i++) slices[i % W].push(i);
  // workers start messaging once everyone is connected; the window opens after warm-up
  let t0, windowStart, windowEnd;
  let ready = 0;
  const results = [];
  const tConn = Date.now();
  const sampler = startSampler(pids);
  let pg0 = null, pg1 = null;
  await new Promise((done, fail) => {
    let finished = 0, reported = 0;
    const workers = [];
    for (const users of slices) {
      const w = new Worker(fileURLToPath(import.meta.url), { workerData: { o, users, apis: o.api } });
      workers.push(w);
      w.on("message", (m) => {
        if (m.ready !== undefined) {
          ready += m.ready;
          if (++reported < W) return;
          console.log(`${ready}/${o.users} users connected in ${((Date.now() - tConn) / 1000).toFixed(1)} s`);
          // messages start 5 s after everyone is connected; measure after the warm-up
          t0 = Date.now() + 5000;
          windowStart = t0 + o.warmup * 1000;
          windowEnd = windowStart + o.duration * 1000;
          for (const x of workers) x.postMessage({ t0, windowStart, windowEnd });
          const at = (t, fn) => setTimeout(fn, Math.max(0, t - Date.now()));
          at(windowStart, async () => (pg0 = await pgStats()));
          at(windowEnd, async () => (pg1 = await pgStats()));
        }
        if (m.stats) results.push(m.stats);
      });
      w.on("error", fail);
      w.on("exit", () => ++finished === W && done());
    }
  });
  sampler.stop();
  if (ready < o.users) console.log(`WARNING: only ${ready}/${o.users} connected`);
  const merge = (k) => {
    const h = hNew();
    for (const r of results) for (let i = 0; i < HB; i++) h[i] += r[k][i];
    return h;
  };
  const reqs = {};
  for (const r of results) for (const [k, v] of Object.entries(r.reqs)) reqs[k] = (reqs[k] ?? 0) + v;
  const total = Object.values(reqs).reduce((a, b) => a + b, 0);
  const secs = o.duration;
  // server CPU: per pid, CPU seconds between the samples nearest the window edges
  let cpuCores = 0, memPeak = 0;
  for (const pid of pids) {
    const xs = sampler.samples.filter((x) => x.pid === pid);
    const a = xs.filter((x) => x.t <= windowStart).at(-1) ?? xs[0];
    const b = xs.filter((x) => x.t <= windowEnd).at(-1) ?? xs.at(-1);
    if (a && b && b.t > a.t) cpuCores += (b.cpu - a.cpu) / ((b.t - a.t) / 1000);
  }
  const byT = new Map();
  for (const x of sampler.samples) if (x.t >= windowStart && x.t <= windowEnd) byT.set(x.t, (byT.get(x.t) ?? 0) + x.mem);
  memPeak = Math.max(0, ...byT.values());
  const pgSecs = pg0 && pg1 ? (pg1.t - pg0.t) / 1000 : NaN;
  const create = merge("createLat"), deliv = merge("deliveryLat"), rpcLat = merge("rpcLat");
  const out = {
    users: o.users, connected: ready, client: o.client, rate: o.rate, windowSecs: +secs.toFixed(1),
    attempted: results.reduce((a, r) => a + r.attempted, 0),
    sent: results.reduce((a, r) => a + r.sent, 0),
    rpcPerSec: +(total / secs).toFixed(1),
    rpcPerMessage: +(total / Math.max(1, results.reduce((a, r) => a + r.attempted, 0))).toFixed(1),
    errors: results.reduce((a, r) => a + r.errors, 0),
    wsEventsPerSec: +(results.reduce((a, r) => a + r.events, 0) / secs).toFixed(1),
    rpcLatency: { p50: hPct(rpcLat, 0.5), p95: hPct(rpcLat, 0.95), p99: hPct(rpcLat, 0.99) },
    createLatency: { n: hCount(create), p50: hPct(create, 0.5), p95: hPct(create, 0.95), p99: hPct(create, 0.99) },
    deliveryLatency: { n: hCount(deliv), p50: hPct(deliv, 0.5), p95: hPct(deliv, 0.95), p99: hPct(deliv, 0.99) },
    serverCpuCores: +cpuCores.toFixed(2),
    serverMemPeakMB: Math.round(memPeak / 1048576),
    pgCpuCores: +((pg1?.usage - pg0?.usage) / 1e6 / pgSecs).toFixed(2),
    pgXactPerSec: Math.round((pg1?.xact - pg0?.xact) / pgSecs),
    pgRowsReadPerSec: Math.round((pg1?.ret + pg1?.fetched - pg0?.ret - pg0?.fetched) / pgSecs),
    drift: o.client === "delta"
      ? results.reduce((a, r) => ({ clients: a.clients + r.drift.clients, unreadGet: a.unreadGet + r.drift.unreadGet, channelsGet: a.channelsGet + r.drift.channelsGet, messagesGet: a.messagesGet + r.drift.messagesGet, examples: a.examples.concat(r.drift.examples).slice(0, 3) }), { clients: 0, unreadGet: 0, channelsGet: 0, messagesGet: 0, examples: [] })
      : undefined,
    topRpcs: Object.fromEntries(Object.entries(reqs).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, v]) => [k, +(v / secs).toFixed(1)])),
  };
  console.log(JSON.stringify(out, null, 2));
  if (o.json) writeFileSync(o.json, JSON.stringify(out, null, 2));
}

if (isMainThread) {
  const o = opts();
  if (o.cmd === "setup") setup(o);
  else if (o.cmd === "cleanup") cleanup();
  else if (o.cmd === "run") await run(o);
  else console.log("usage: node e2e/load/realtime-load.mjs setup|run|cleanup [--users N --rate R --duration S --client legacy|scoped|delta]");
} else {
  await workerMain();
}
