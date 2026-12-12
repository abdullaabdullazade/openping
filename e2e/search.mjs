// OpenSearch message search: indexing, search, edit, delete, access control,
// admin reindex and the Postgres fallback.
// Needs: docker compose --profile search up -d, and a server started with
//   OPENSEARCH_URL=http://localhost:4320 BIND_ADDR=127.0.0.1:4221 METRICS_TOKEN=dev-metrics-token-0123456789
// Run: node e2e/search.mjs   (BASE_URL / OS_URL / OS_INDEX to override)
// STOP_OPENSEARCH=1 stops the container at the end to check the fallback.

import { execFileSync } from "node:child_process";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:4221";
const OS = process.env.OS_URL ?? "http://localhost:4320";
const INDEX = process.env.OS_INDEX ?? "openping-messages";
const ORIGIN = process.env.ORIGIN ?? "http://localhost:4100";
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

async function signIn(email) {
  const r = await fetch(`${BASE}/api/auth/signin`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: "demo1234" }),
  });
  const j = await r.json();
  if (!r.ok || j.mfaRequired) throw new Error(`sign-in ${email}: ${r.status} ${JSON.stringify(j)}`);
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
const delta = (t) => JSON.stringify({ ops: [{ insert: `${t}\n` }] });
const search = (cookie, query) => rpc(cookie, "search.messages", { workspaceId: WS, query });
const osCount = async (q) => {
  await fetch(`${OS}/${INDEX}/_refresh`, { method: "POST" });
  const j = await fetch(`${OS}/${INDEX}/_count?q=${encodeURIComponent(q)}`).then((r) => r.json());
  return j.count ?? -1;
};
async function until(fn, ms = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn()) return true;
    await sleep(300);
  }
  return false;
}

const demo = await signIn("demo@openping.local");
const aysel = await signIn("aysel@openping.local");
const tok = `zq${Math.random().toString(36).slice(2, 10)}`;
const members = await rpc(demo, "members.get", { workspaceId: WS });
const rauf = members.find((m) => m.userId === "u_rauf");

const priv = await rpc(demo, "channels.create", { workspaceId: WS, name: `sec-${tok}`, isPrivate: true });
const privMsg = await rpc(demo, "messages.create", { workspaceId: WS, channelId: priv, body: delta(`quarterly budget ${tok} secret`) });
const pubMsg = await rpc(demo, "messages.create", { workspaceId: WS, channelId: "c_0", body: delta(`${tok} public note`) });
const dm = await rpc(demo, "conversations.createOrGet", { workspaceId: WS, memberId: rauf._id });
await rpc(demo, "messages.create", { workspaceId: WS, conversationId: dm, body: delta(`${tok} direct to rauf`) });

await step("New messages are indexed in OpenSearch (async, within seconds)", async () => {
  const ok = await until(async () => (await osCount(`text:${tok}`)) === 3);
  return ok;
});

await step("Search goes through OpenSearch: all 3 hits for the author, with <mark> highlights", async () => {
  const r = await search(demo, tok);
  console.log(`      ${r.length} hits; highlight: ${r[0]?.highlights?.[0]}`);
  return r.length === 3 && r.every((h) => h.highlights?.some((s) => s.includes(`<mark>${tok}</mark>`)));
});

await step("Prefix of the last word matches (quarterly budg…)", async () => {
  const r = await search(demo, `quarterly budg`);
  return r.some((h) => h.message._id === privMsg);
});

await step("ACL: another member sees only the public message (not the private channel, not the DM)", async () => {
  const r = await search(aysel, tok);
  return r.length === 1 && r[0].message._id === pubMsg;
});

await step("ACL: a stale/poisoned index document cannot leak a private message", async () => {
  // pretend the index says the private message is in #general and contains "poisoned"
  await fetch(`${OS}/${INDEX}/_doc/${privMsg}?refresh=true`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ workspace_id: WS, channel_id: "c_0", conversation_id: null, member_id: "x", parent_message_id: null, text: `${tok} poisoned`, created_at: Date.now() }),
  });
  // Postgres re-checks access: aysel gets nothing although the index offers the id
  const r = await search(aysel, `${tok} poisoned`);
  return r.length === 0;
});

await step("Edits are re-indexed", async () => {
  await rpc(demo, "messages.update", { id: pubMsg, body: delta(`${tok} edited wording`) });
  const ok = await until(async () => (await osCount(`text:wording AND text:${tok}`)) === 1);
  const r = await search(aysel, `${tok} wording`);
  return ok && r.length === 1;
});

await step("Deletes are removed from the index", async () => {
  await rpc(demo, "messages.remove", { id: pubMsg });
  const ok = await until(async () => (await (await fetch(`${OS}/${INDEX}/_doc/${pubMsg}`)).status) === 404);
  const r = await search(aysel, tok);
  return ok && r.length === 0;
});

await step("Admin reindex re-queues the workspace and the queue drains", async () => {
  const { queued } = await rpc(demo, "admin.searchReindex", { workspaceId: WS });
  const drained = await until(async () => {
    const t = await fetch(`${BASE}/api/metrics`, { headers: { authorization: `Bearer ${process.env.METRICS_TOKEN ?? "dev-metrics-token-0123456789"}` } }).then((r) => r.text());
    return /openping_search_index_queue 0\b/.test(t);
  }, 30000);
  // the reindex repaired the poisoned document too
  const fixed = (await osCount(`text:poisoned AND text:${tok}`)) === 0;
  console.log(`      queued ${queued}`);
  return queued > 0 && drained && fixed;
});

await step("Non-admins cannot trigger a reindex", async () => {
  try {
    await rpc(aysel, "admin.searchReindex", { workspaceId: WS });
    return false;
  } catch (e) {
    return /403|forbidden/i.test(e.message);
  }
});

if (process.env.STOP_OPENSEARCH === "1") {
  await step("OpenSearch down: search falls back to Postgres", async () => {
    execFileSync("docker", ["compose", "stop", "opensearch"], { stdio: "ignore" });
    const t0 = Date.now();
    const r = await search(demo, tok);
    const ms = Date.now() - t0;
    const r2 = await search(demo, tok);
    console.log(`      ${r.length} hits in ${ms} ms (no highlights: ${!r[0]?.highlights}), then ${r2.length}`);
    return r.length === 2 && !r[0].highlights && r2.length === 2;
  });
}

const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
