// Does every realtime event name all the queries it changed? Four people keep
// every list open; after each mutation, whatever answer changed for someone
// must be covered by an event they got (or the caller's own hint).
// FACTS=1: as a current client, which applies deltas. What it then shows must
// equal the new answer, unless it was also told to refetch.
// Changes demo data: use a fresh database, and a server on it, e.g. in server/
//   DATABASE_URL=.../coverage BIND_ADDR=127.0.0.1:4250 cargo run
// Run: DB_NAME=coverage node e2e/realtime-coverage.mjs   (BASE_URL / ORIGIN / PG_CONTAINER to override)

import { execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { applyToQuery, isDelta, trackUnread } from "../src/lib/backend/delta.ts";
import { covers } from "../src/lib/backend/scope.ts";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:4250";
const ORIGIN = process.env.ORIGIN ?? "http://localhost:4100";
const PG = process.env.PG_CONTAINER ?? "openping-postgres-1";
const DB = process.env.DB_NAME;
if (!DB) throw new Error("DB_NAME required: the test changes the data");
const WS = { workspaceId: "ws_main" };
const HOUR = 3600e3;
const FACTS = process.env.FACTS === "1";

const sql = (q) => execFileSync("docker", ["exec", PG, "psql", "-U", "openping", "-d", DB, "-tAc", q]).toString().trim();
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const post = (path, body, cookie) =>
  fetch(`${BASE}/api${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(body ?? {}),
  });
const text = (t) => JSON.stringify({ ops: [{ insert: `${t}\n` }] });
const idOf = (x) => x?._id ?? x?.id ?? x;

// ---- people: an admin, two members and a guest who isn't in #finance

sql("UPDATE members SET role = 'guest' WHERE id = 'm_nigar'; DELETE FROM channel_members WHERE member_id = 'm_nigar' AND channel_id = 'c_2'");
let guestTold = false; // a guest was sent facts about people they may not see
let watchContent = null;
const users = {};
for (const name of ["demo", "aysel", "rauf", "nigar"]) {
  const r = await post("/auth/signin", { email: `${name}@openping.local`, password: "demo1234" });
  const user = { cookie: r.headers.get("set-cookie").split(";")[0], events: [] };
  const { ticket } = await (await post("/auth/ws-ticket", {}, user.cookie)).json();
  const ws = new WebSocket(`${BASE.replace("http", "ws")}/api/ws?ticket=${ticket}${FACTS ? "&caps=delta,facts" : ""}`, { headers: { origin: ORIGIN } });
  ws.onmessage = (m) => {
    const e = JSON.parse(m.data);
    user.events.push(e);
    watchContent?.(e);
    if (name === "nigar" && e.delta?.some((d) => d.kind === "person" || d.kind === "joined")) guestTold = true;
  };
  users[name] = user;
}
await sleep(800);
if (!Object.values(users).every((u) => u.events.length)) throw new Error("a socket didn't connect");
const clearEvents = () => Object.values(users).forEach((u) => (u.events.length = 0));

// ---- every query a page can have open

const places = [{ channelId: "c_0" }, { channelId: "c_1" }, { channelId: "c_2" }, { conversationId: "conv_demo_aysel" }];
const LISTS = [
  "threads.list", "activity.get", "files.get", "saved.list", "saved.ids", "messages.sent", "unread.get", "unread.messages",
  "members.get", "members.current", "channels.get", "dms.list", "presence.get", "groups.list", "emoji.list", "sections.get",
  "prefs.get", "scheduled.list", "reminders.list", "huddles.current", "huddles.recording", "dnd.get", "dnd.getSchedule",
  "classifications.list",
];
const paginationOpts = { numItems: 50, cursor: null };
const queries = () => [
  ...LISTS.map((name) => [name, WS]),
  ["workspaces.getById", { id: WS.workspaceId }],
  ["messages.get", { parentMessageId: "msg_1", paginationOpts }],
  ...places.flatMap((p) => [
    ["messages.get", { ...p, paginationOpts }],
    ["huddles.get", p],
    ["bookmarks.list", p],
    ["pins.list", p],
    ...(p.channelId ? [["channels.getById", { id: p.channelId }], ["channels.members", { id: p.channelId }]] : []),
  ]),
];

// parts of an answer no page shows there: they may go stale
const STATUS_SHOWN = ["members.get", "members.current", "messages.get", "threads.list"];
function visible(name, answer) {
  if (!name.startsWith("members.")) answer = answer.replace(/"away":(true|false),?/g, "");
  if (!STATUS_SHOWN.includes(name)) answer = answer.replace(/"status(Emoji|Text)":"[^"]*",?/g, "");
  return answer;
}

/** What a client that held `answer` shows after these events. */
function withDeltas(name, args, answer, events) {
  const data = JSON.parse(answer.slice(4)); // after "200 "
  const q = { name, args, data, loaded: true, inflight: false, track: name === "unread.get" ? trackUnread(data) : null };
  for (const e of events) {
    const r = applyToQuery(q, (e.delta ?? []).filter(isDelta));
    if (r.refetch) return "refetch";
    q.data = r.data;
  }
  return q.data;
}
/** Same content; people online are a set. */
const sameAnswer = (name, a, b) => (name === "presence.get" ? isDeepStrictEqual([...a].sort(), [...b].sort()) : isDeepStrictEqual(a, b));

async function snapshot() {
  const all = {};
  await Promise.all(
    Object.entries(users).map(async ([who, u]) => {
      all[who] = new Map();
      for (const [name, args] of queries()) {
        const r = await post(`/rpc/${name}`, args, u.cookie);
        all[who].set(JSON.stringify([name, args]), `${r.status} ${visible(name, await r.text())}`);
      }
    })
  );
  return all;
}

// ---- steps

const results = [];
async function step(name, who, args, { run, wait = 350, mayBeQuiet = false } = {}) {
  const before = await snapshot();
  clearEvents();
  let data = null;
  let hint = null;
  let missed = [];
  if (run) run();
  else {
    const r = await post(`/rpc/${name}`, args, users[who].cookie);
    data = await r.json().catch(() => null);
    if (!r.ok) missed.push(`call failed: ${r.status} ${JSON.stringify(data)}`);
    hint = JSON.parse(r.headers.get("x-openping-invalidate") ?? "{}");
  }
  await sleep(wait);
  const after = await snapshot();
  let changed = 0;
  for (const [person, u] of Object.entries(users)) {
    const heard = u.events.filter((e) => e.type === "invalidate");
    if (person === who) heard.push(FACTS && hint.only ? { ...hint, only: hint.only.filter((q) => !hint.covered?.includes(q)) } : hint);
    for (const [key, answer] of after[person]) {
      if (!before[person].has(key) || before[person].get(key) === answer) continue;
      changed++;
      const [query, queryArgs] = JSON.parse(key);
      const told = heard.some((e) => covers(query, queryArgs, e.only, e.scope));
      if (!told && FACTS) {
        const shown = withDeltas(query, queryArgs, before[person].get(key), heard);
        if (shown === "refetch" || sameAnswer(query, JSON.parse(visible(query, JSON.stringify(shown))), JSON.parse(answer.slice(4)))) continue;
      }
      if (!told) missed.push(`${person} wasn't told about ${key}`);
    }
  }
  if (!changed && !mayBeQuiet) missed.push("nothing changed: the step tests nothing");
  results.push(!missed.length);
  console.log(`${missed.length ? "FAIL" : "PASS"}  ${results.length}. ${name} (${changed} answers changed)`);
  missed.forEach((m) => console.log(`      ${m}`));
  return idOf(data);
}

const now = Date.now();
await step("members.setStatus", "aysel", { ...WS, emoji: "🌴", text: "away", expiresAt: null });
await step("members.setAway", "aysel", { ...WS, away: true }, { wait: 1500 }); // presence goes out once a second
await step("members.updateProfile", "rauf", { ...WS, title: "Lead" });
await step("dnd.set", "aysel", { ...WS, until: now + HOUR });
await step("dnd.setSchedule", "rauf", { ...WS, startMin: 0, endMin: 1439, tzOffset: 0 });
for (const place of [places[0], places[3]]) {
  const id = await step("bookmarks.add", "demo", { ...place, title: "x", url: "example.com" });
  await step("bookmarks.update", "demo", { id, title: "y", url: "example.org" });
  await step("bookmarks.remove", "demo", { id });
}
await step("conversations.createOrGet", "nigar", { ...WS, memberId: "m_rauf" });

await step("huddles.join", "demo", { ...WS, channelId: "c_0" });
await step("huddles.join", "aysel", { ...WS, channelId: "c_0" });
await step("huddles.join", "aysel", { ...WS, conversationId: "conv_demo_aysel" });
await step("huddles.leave", "demo", WS);
await step("huddles.leave", "aysel", WS);

await step("channels.leave", "rauf", { id: "c_2" });
await step("channels.join", "rauf", { id: "c_2" });
await step("channels.addMembers", "demo", { id: "c_2", memberIds: ["m_nigar"] });
await step("messages.create", "aysel", { ...WS, channelId: "c_2", body: text("hello") });
await step("channels.removeMember", "demo", { id: "c_2", memberId: "m_nigar" });

const secret = await step("channels.create", "demo", { ...WS, name: "secret", isPrivate: true });
places.push({ channelId: secret });
await step("channels.addMembers", "demo", { id: secret, memberIds: ["m_rauf"] });
await step("messages.create", "demo", { ...WS, channelId: secret, body: text("secret") });
await step("channels.removeMember", "demo", { id: secret, memberId: "m_rauf" });
clearEvents();
await post("/rpc/messages.create", { ...WS, channelId: secret, body: text("after removal") }, users.demo.cookie);
await sleep(400);
results.push(!users.rauf.events.length);
console.log(`${results.at(-1) ? "PASS" : "FAIL"}  ${results.length}. someone removed from a private channel hears nothing of it`);

const reminder = await step("reminders.create", "aysel", { ...WS, text: "tea", remindAt: now + HOUR });
await step("reminders.snooze", "aysel", { id: reminder, remindAt: now + 2 * HOUR });
await step("reminders.complete", "aysel", { id: reminder, completed: true });
await step("reminders.remove", "aysel", { id: reminder });

const later = { ...WS, channelId: "c_0", body: text("later"), sendAt: now + HOUR };
const scheduled = await step("scheduled.create", "aysel", later);
await step("scheduled.reschedule", "aysel", { id: scheduled, sendAt: now + 2 * HOUR });
await step("scheduled.sendNow", "aysel", { id: scheduled });
await step("scheduled.remove", "aysel", { id: idOf(await (await post("/rpc/scheduled.create", later, users.aysel.cookie)).json()) });

await post("/rpc/reminders.create", { ...WS, text: "due", remindAt: now + HOUR }, users.aysel.cookie);
await post("/rpc/scheduled.create", later, users.aysel.cookie);
const signup = await post("/auth/signup", { name: "Leyla New", email: `leyla-${now}@openping.local`, password: "demo1234" });
const joiner = signup.headers.get("set-cookie")?.split(";")[0];
const joinCode = sql("SELECT join_code FROM workspaces WHERE id = 'ws_main'");
await step("someone new joins", null, null, { wait: 1500, run: () => post("/rpc/workspaces.join", { ...WS, joinCode }, joiner) });

await step("the scheduler sends and reminds", null, null, {
  wait: 16_000,
  run: () => sql("UPDATE reminders SET remind_at = 1 WHERE NOT fired; UPDATE scheduled_messages SET send_at = 1"),
});

// with an IP allowlist (2FA, terms) being a member isn't enough to read, and
// only queries check the rest: the socket must not carry the message itself
await step("admin.setSessionPolicy", "demo", { ...WS, sessionHours: null, ipAllowlist: ["127.0.0.0/8", "::1/128"] }, { mayBeQuiet: true });
let carried = false;
watchContent = (e) => (carried ||= e.delta?.some((d) => d.kind === "posted" || d.kind === "person"));
await step("messages.create", "aysel", { ...WS, channelId: "c_0", body: text("restricted") });
await step("members.setStatus", "aysel", { ...WS, emoji: "🔒", text: "restricted", expiresAt: null });
watchContent = null;
results.push(!carried);
console.log(`${carried ? "FAIL" : "PASS"}  ${results.length}. a restricted workspace gets no content over the socket`);

results.push(!guestTold);
console.log(`${guestTold ? "FAIL" : "PASS"}  ${results.length}. guests are never sent facts about people`);
console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
