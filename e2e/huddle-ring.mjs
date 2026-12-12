// A DM huddle rings the other person (realtime "ring" event), like Slack calls.
// Run: BASE_URL=http://127.0.0.1:4200 node e2e/huddle-ring.mjs
import { execFileSync } from "node:child_process";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:4200";
const ORIGIN = process.env.ORIGIN ?? "http://localhost:4100";
const WS = "ws_main";
const sql = (q) =>
  execFileSync("docker", ["exec", "openping-postgres-1", "psql", "-U", "openping", "-d", "openping", "-tAc", q]).toString().trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (ok, name) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
  if (!ok) failed++;
};

async function signIn(email) {
  const r = await fetch(`${BASE}/api/auth/signin`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN },
    body: JSON.stringify({ email, password: "demo1234" }),
  });
  if (!r.ok) throw new Error(`sign-in ${email}: ${r.status}`);
  return (r.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
}
async function rpc(cookie, name, args) {
  const r = await fetch(`${BASE}/api/rpc/${name}`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie, origin: ORIGIN },
    body: JSON.stringify(args),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(`${name}: ${r.status} ${JSON.stringify(j)}`);
  return j;
}
async function socket(cookie) {
  const { ticket } = await fetch(`${BASE}/api/auth/ws-ticket`, { method: "POST", headers: { cookie, origin: ORIGIN } }).then((r) => r.json());
  const ws = new WebSocket(`${BASE.replace(/^http/, "ws")}/api/ws?ticket=${encodeURIComponent(ticket)}`, { headers: { origin: ORIGIN } });
  const events = [];
  ws.onmessage = (e) => {
    try {
      events.push(JSON.parse(e.data));
    } catch {}
  };
  await new Promise((ok, fail) => ((ws.onopen = ok), (ws.onerror = () => fail(new Error("ws failed")))));
  return { ws, events };
}

const demo = await signIn("demo@openping.local");
const aysel = await signIn("aysel@openping.local");
const ayselMember = sql(`SELECT m.id FROM members m JOIN users u ON u.id=m.user_id WHERE u.email='aysel@openping.local' AND m.workspace_id='${WS}'`);
const conv = await rpc(demo, "conversations.createOrGet", { workspaceId: WS, memberId: ayselMember });
const conversationId = typeof conv === "string" ? conv : conv._id ?? conv.id;

const callee = await socket(aysel);
const caller = await socket(demo);
await rpc(demo, "huddles.leave", { workspaceId: WS });
await rpc(aysel, "huddles.leave", { workspaceId: WS });
await sleep(300);

const huddleId = await rpc(demo, "huddles.join", { workspaceId: WS, conversationId });
await sleep(1500);
const ring = callee.events.find((e) => e.type === "ring");
check(!!ring, "callee gets a ring event when a DM huddle starts");
check(ring?.huddleId === huddleId && ring?.conversationId === conversationId, "ring names the huddle and the DM");
check(!!ring?.name, `ring carries the caller's name (${ring?.name})`);
check(!caller.events.some((e) => e.type === "ring"), "caller does not ring themselves");

// answering doesn't ring the caller back
await rpc(aysel, "huddles.join", { workspaceId: WS, conversationId });
await sleep(1000);
check(!caller.events.some((e) => e.type === "ring"), "joining an ongoing huddle doesn't ring again");

await rpc(demo, "huddles.leave", { workspaceId: WS });
await rpc(aysel, "huddles.leave", { workspaceId: WS });
callee.ws.close();
caller.ws.close();
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
