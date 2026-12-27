// High availability: two server nodes on one database act as one.
// Start two nodes against the dev database, e.g. (in server/):
//   BIND_ADDR=127.0.0.1:4221 CLUSTER_NODE_ID=node-a METRICS_TOKEN=dev-metrics-token-0123456789 cargo run
//   BIND_ADDR=127.0.0.1:4222 CLUSTER_NODE_ID=node-b METRICS_TOKEN=dev-metrics-token-0123456789 cargo run
// Run: node e2e/ha.mjs   (NODE_A / NODE_B / ORIGIN / METRICS_TOKEN / PG_CONTAINER to override;
//      REDIS_CONTAINER=<name> when both nodes run with REALTIME_REDIS_URL)
//
// Checks: cross-node realtime (invalidate + typing), no double delivery on the
// emitting node, events over NOTIFY's 8000-byte limit, cluster-wide presence,
// both nodes heartbeating, and each background job led by exactly one session.

import { execFileSync } from "node:child_process";

const A = process.env.NODE_A ?? "http://127.0.0.1:4221";
const B = process.env.NODE_B ?? "http://127.0.0.1:4222";
const ORIGIN = process.env.ORIGIN ?? "http://localhost:4100";
const METRICS_TOKEN = process.env.METRICS_TOKEN ?? "dev-metrics-token-0123456789";
const WS = "ws_main";

const results = [];
async function step(name, fn) {
  let ok = false;
  let err = "";
  try {
    ok = (await fn()) !== false;
  } catch (e) {
    err = String(e.message).split("\n")[0];
  }
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${results.length}. ${name}${err ? `\n      ${err}` : ""}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function signIn(base, email) {
  const r = await fetch(`${base}/api/auth/signin`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: "demo1234" }),
  });
  const j = await r.json();
  if (!r.ok || j.mfaRequired) throw new Error(`sign-in ${email} on ${base}: ${r.status} ${JSON.stringify(j)}`);
  return (r.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
}

async function rpc(base, cookie, name, args) {
  const r = await fetch(`${base}/api/rpc/${name}`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie, origin: ORIGIN },
    body: JSON.stringify(args),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(`${name} on ${base}: ${r.status} ${JSON.stringify(j)}`);
  return j;
}

/** A WebSocket like the browser's, recording every event it receives. */
async function socket(base, cookie, label, caps = "") {
  const { ticket } = await fetch(`${base}/api/auth/ws-ticket`, { method: "POST", headers: { cookie } }).then((r) => r.json());
  const url = `${base.replace(/^http/, "ws")}/api/ws?ticket=${encodeURIComponent(ticket)}${caps ? `&caps=${caps}` : ""}`;
  const ws = new WebSocket(url, { headers: { origin: ORIGIN } });
  const events = [];
  ws.onmessage = (e) => {
    try {
      events.push(JSON.parse(e.data));
    } catch {
      /* ignore */
    }
  };
  await new Promise((ok, fail) => {
    ws.onopen = ok;
    ws.onerror = () => fail(new Error(`${label}: WebSocket failed`));
  });
  return { ws, events, label };
}

async function waitFor(sock, pred, ms = 5000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const hit = sock.events.find(pred);
    if (hit) return hit;
    await sleep(50);
  }
  throw new Error(`${sock.label}: expected event not received within ${ms} ms`);
}

function psql(sql) {
  const container =
    process.env.PG_CONTAINER ?? execFileSync("docker", ["ps", "-qf", "publish=4210"], { encoding: "utf8" }).trim().split("\n")[0];
  return execFileSync("docker", ["exec", "-i", container, "psql", "-U", "openping", "-tAq", "-v", "ON_ERROR_STOP=1"], {
    input: sql,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  }).trim();
}

const delta = (t) => JSON.stringify({ ops: [{ insert: `${t}\n` }] });

const demoA = await signIn(A, "demo@openping.local");
const ayselB = await signIn(B, "aysel@openping.local");
const ayselA = await signIn(A, "aysel@openping.local");

await step("Session cookie from node A works on node B (shared JWT secret)", async () => {
  const me = await rpc(B, demoA, "users.current", {});
  return !!me && (me._id === "u_demo" || me.email === "demo@openping.local");
});

const sB = await socket(B, ayselB, "aysel@B");
const sA2 = await socket(A, ayselA, "aysel@A");
const dA = await socket(A, demoA, "demo@A");
await sleep(300);

await step("Message sent through node A reaches a socket on node B", async () => {
  sB.events.length = 0;
  await rpc(A, demoA, "messages.create", { workspaceId: WS, channelId: "c_0", body: delta(`ha check ${Date.now()}`) });
  await waitFor(sB, (e) => e.type === "invalidate" && e.workspaceId === WS);
});

await step("Message events are scoped: that channel's queries, not a full refresh", async () => {
  sB.events.length = 0;
  await rpc(A, demoA, "messages.create", { workspaceId: WS, channelId: "c_0", body: delta(`scoped ${Date.now()}`) });
  const e = await waitFor(sB, (e) => e.type === "invalidate" && e.scope?.channelId === "c_0");
  // a client without deltas refetches unread.get / channels.get (sidebar), never everything
  return Array.isArray(e.only) && e.only.includes("messages.get") && e.only.includes("unread.get") && !e.only.includes("members.get") && !e.delta;
});

await step("Delta clients on the other node get facts and the message itself instead of refetching", async () => {
  const d = await socket(B, ayselB, "aysel@B (deltas)", "delta,facts");
  try {
    const hello = await waitFor(d, (e) => e.type === "hello");
    if (!hello.caps?.includes("facts")) throw new Error("node B did not offer deltas");
    d.events.length = 0;
    const id = await rpc(A, demoA, "messages.create", { workspaceId: WS, channelId: "c_0", body: delta(`delta ${Date.now()}`) });
    const e = await waitFor(d, (e) => e.type === "invalidate" && e.scope?.channelId === "c_0" && Array.isArray(e.delta));
    const msg = e.delta.find((x) => x.kind === "message");
    const act = e.delta.find((x) => x.kind === "activity");
    const posted = e.delta.find((x) => x.kind === "posted");
    console.log(`      only: ${e.only.join(", ")}; delta: ${e.delta.map((x) => x.kind).join(", ")}`);
    return msg?.id === id && msg.target === "c_0" && msg.mention === false && act?.channelId === "c_0" &&
      posted?.message._id === id &&
      !["unread.get", "channels.get", "messages.get"].some((q) => e.only.includes(q));
  } finally {
    d.ws.close();
  }
});

await step("Private channel: only its members hear; a new member is heard on the other node at once (member cache cleared)", async () => {
  const name = `ha-${Date.now().toString(36)}`;
  const ch = await rpc(A, demoA, "channels.create", { workspaceId: WS, name, isPrivate: true });
  try {
    const hit = (e) => e.type === "invalidate" && e.scope?.channelId === ch;
    // node B resolves (and caches) the member list: demo only
    sB.events.length = 0;
    await rpc(A, demoA, "messages.create", { workspaceId: WS, channelId: ch, body: delta("before") });
    await sleep(1500);
    if (sB.events.some(hit)) throw new Error("non-member got a private channel event");
    const members = await rpc(A, demoA, "members.get", { workspaceId: WS });
    const aysel = members.find((m) => m.userId === "u_aysel" || m.user?.email === "aysel@openping.local");
    await rpc(A, demoA, "channels.addMembers", { id: ch, memberIds: [aysel._id] });
    sB.events.length = 0;
    await rpc(A, demoA, "messages.create", { workspaceId: WS, channelId: ch, body: delta("after") });
    await waitFor(sB, hit, 3000);
  } finally {
    await rpc(A, demoA, "channels.remove", { id: ch }).catch(() => {});
  }
});

await step("Typing on node B reaches a socket on node A", async () => {
  dA.events.length = 0;
  const marker = `pm-${Date.now()}`;
  sB.ws.send(JSON.stringify({ type: "typing", workspaceId: WS, channelId: "c_0", parentMessageId: marker }));
  await waitFor(dA, (e) => e.type === "typing" && e.parentMessageId === marker);
});

await step("An event is delivered exactly once on the emitting node and on the other node", async () => {
  const marker = `once-${Date.now()}`;
  sA2.events.length = 0;
  sB.events.length = 0;
  dA.ws.send(JSON.stringify({ type: "typing", workspaceId: WS, channelId: "c_0", parentMessageId: marker }));
  await waitFor(sA2, (e) => e.parentMessageId === marker);
  await waitFor(sB, (e) => e.parentMessageId === marker);
  await sleep(1500); // a duplicate via our own NOTIFY would arrive by now
  const nA = sA2.events.filter((e) => e.parentMessageId === marker).length;
  const nB = sB.events.filter((e) => e.parentMessageId === marker).length;
  console.log(`      same node: ${nA}, other node: ${nB}`);
  return nA === 1 && nB === 1;
});

// REALTIME_REDIS_URL nodes: same check through Redis (no size limit there)
const REDIS = process.env.REDIS_CONTAINER;
if (REDIS)
  await step("Redis bus: an event published by another node reaches both nodes", async () => {
    sA2.events.length = 0;
    sB.events.length = 0;
    const body = "y".repeat(9000);
    const ev = JSON.stringify({ node: "e2e-node", direct: { users: ["u_aysel"], event: { type: "notify", title: "big", body } } });
    execFileSync("docker", ["exec", "-i", REDIS, "redis-cli", "-x", "PUBLISH", "openping_events"], { input: ev });
    const a = await waitFor(sA2, (e) => e.title === "big");
    const b = await waitFor(sB, (e) => e.title === "big");
    return a.body.length === 9000 && b.body.length === 9000;
  });
else await step("Events over NOTIFY's 8000-byte limit travel by reference", async () => {
  const body = "x".repeat(9000);
  // a plain NOTIFY this big is rejected by Postgres...
  let rejected = false;
  try {
    psql(`SELECT pg_notify('openping_events', '${body}');`);
  } catch {
    rejected = true;
  }
  // ...so a node parks it in realtime_events and notifies the id (here: a fake third node)
  sA2.events.length = 0;
  sB.events.length = 0;
  const ev = JSON.stringify({ node: "e2e-node", direct: { users: ["u_aysel"], event: { type: "notify", title: "big", body } } });
  psql(`WITH e AS (INSERT INTO realtime_events (payload, created_at) VALUES ('${ev}', ${Date.now()}) RETURNING id)
        SELECT pg_notify('openping_events', json_build_object('node','e2e-node','ref',(SELECT id FROM e))::text);`);
  const a = await waitFor(sA2, (e) => e.title === "big");
  const b = await waitFor(sB, (e) => e.title === "big");
  return rejected && a.body.length === 9000 && b.body.length === 9000;
});

await step("Presence is cluster-wide: node A sees aysel online while she is only on node B", async () => {
  sA2.ws.close();
  await sleep(500);
  const members = await rpc(A, demoA, "members.get", { workspaceId: WS });
  const aysel = members.find((m) => m.userId === "u_aysel" || m.user?.email === "aysel@openping.local");
  const online = await rpc(A, demoA, "presence.get", { workspaceId: WS });
  return !!aysel && online.includes(aysel._id);
});

await step("Both nodes heartbeat; metrics report the cluster", async () => {
  const text = await fetch(`${A}/api/metrics`, { headers: { authorization: `Bearer ${METRICS_TOKEN}` } }).then((r) => r.text());
  const nodes = Number(/openping_cluster_nodes (\d+)/.exec(text)?.[1] ?? -1);
  const online = Number(/openping_cluster_people_online (\d+)/.exec(text)?.[1] ?? -1);
  console.log(`      nodes=${nodes} online=${online}`);
  return nodes >= 2 && online >= 2;
});

await step("Each background job is led by exactly one database session", async () => {
  // advisory locks are taken lazily on the job's first run (housekeeping: within a minute)
  const rows = psql(
    `SELECT k || ':' || count(*) FROM (SELECT ((classid::bigint << 32) | objid::bigint)::text AS k FROM pg_locks
      WHERE locktype = 'advisory' AND objsubid = 1 AND granted
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())) l GROUP BY k;`,
  );
  console.log(`      advisory locks held (key:holders): ${rows.split("\n").join(", ") || "none"}`);
  const counts = rows.split("\n").filter(Boolean).map((l) => Number(l.split(":")[1]));
  return counts.length >= 3 && counts.every((c) => c === 1);
});

for (const s of [sB, dA]) s.ws.close();
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
