// Shared channels between two OpenPing servers (federation), end to end over
// plain HTTP: two server processes on two databases, connected with an invite,
// one channel shared, then messages / edits / deletes / reactions / threads /
// attachments both ways, an outage on one side, protocol attacks (bad
// signature, replay, stale, tampered body) from a hand-rolled third server,
// classification policy, unshare and disconnect.
//
// By default it starts both servers itself (a copy of the debug build, so
// `cargo build` isn't blocked by a running exe) and resets their databases:
//   cd server && cargo build && cd .. && node e2e/federation.mjs
// Env: FED_BIN (server binary), FED_PORT_A/B (4261/4262), FED_DB_A/B
// (openping_fed_a / openping_b), PG_CONTAINER (openping-postgres-1),
// CLAMAV_ADDR for B (127.0.0.1:3310 if reachable), S3_* for A (rustfs).

import { spawn, execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign as edSign } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT_A = Number(process.env.FED_PORT_A ?? 4261);
const PORT_B = Number(process.env.FED_PORT_B ?? 4262);
const A = `http://127.0.0.1:${PORT_A}`;
const B = `http://127.0.0.1:${PORT_B}`;
const DB_A = process.env.FED_DB_A ?? "openping_fed_a";
const DB_B = process.env.FED_DB_B ?? "openping_b";
const PG = process.env.PG_CONTAINER ?? "openping-postgres-1";
const PG_URL = (db) => `postgres://openping:openping@localhost:4210/${db}`;
const WS = "ws_main";
const exe = process.platform === "win32" ? "openping-server.exe" : "openping-server";
const BIN = process.env.FED_BIN ?? path.join(ROOT, "server", "target", "debug", exe);
const WORK = path.join(os.tmpdir(), "openping-fed-e2e");

const results = [];
async function step(name, fn) {
  let ok = false;
  let err = "";
  try {
    ok = (await fn()) !== false;
  } catch (e) {
    err = String(e?.message ?? e).split("\n")[0];
  }
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${results.length}. ${name}${err ? `\n      ${err}` : ""}`);
  return ok;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 20000, every = 250) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch {
      /* not yet */
    }
    await sleep(every);
  }
  throw new Error("timed out waiting");
}

// ---- servers -----------------------------------------------------------------

const tcpOpen = (hostPort) =>
  new Promise((ok) => {
    const [h, p] = hostPort.split(":");
    const s = net.connect(Number(p), h, () => (s.destroy(), ok(true)));
    s.on("error", () => ok(false));
    s.setTimeout(1000, () => (s.destroy(), ok(false)));
  });
const CLAMAV = process.env.CLAMAV_ADDR ?? "127.0.0.1:3310";
const haveAv = await tcpOpen(CLAMAV);
const haveS3 = await tcpOpen("127.0.0.1:4300");

function resetDb(db) {
  execFileSync("docker", ["exec", PG, "psql", "-q", "-U", "openping", "-c", `DROP DATABASE IF EXISTS ${db} WITH (FORCE)`, "-c", `CREATE DATABASE ${db}`], {
    stdio: "ignore",
  });
}

const procs = {};
function startServer(which) {
  const port = which === "A" ? PORT_A : PORT_B;
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot ?? "",
    TEMP: os.tmpdir(),
    TMP: os.tmpdir(),
    RUST_LOG: process.env.FED_LOG ?? "openping_server=warn",
    DATABASE_URL: PG_URL(which === "A" ? DB_A : DB_B),
    BIND_ADDR: `127.0.0.1:${port}`,
    JWT_SECRET: `fed-e2e-${which}-secret-0123456789abcdef`,
    LIVEKIT_API_SECRET: "fed-e2e-livekit-secret-0123456789abcdef",
    ALLOWED_ORIGINS: `http://127.0.0.1:${port}`,
    UPLOAD_DIR: path.join(WORK, `uploads-${which}`),
    FEDERATION_ENABLED: "true",
    FEDERATION_ALLOW_HTTP: "true",
    FEDERATION_PUBLIC_URL: `http://127.0.0.1:${port}`,
    FEDERATION_SERVER_NAME: which === "A" ? "Acmecorp" : "Subsidiary",
  };
  // A keeps files in the S3 store (inside Docker, so the EICAR sample never
  // touches this machine's disk); B scans everything it fetches with ClamAV
  if (which === "A" && haveS3) {
    Object.assign(env, { S3_ENDPOINT: "http://127.0.0.1:4300", S3_BUCKET: "openping-fed-e2e", S3_ACCESS_KEY: "openping", S3_SECRET_KEY: "openping-dev-s3" });
  }
  if (which === "B" && haveAv) Object.assign(env, { CLAMAV_ADDR: CLAMAV, CLAMAV_REQUIRED: "true" });
  const p = spawn(path.join(WORK, exe), [], { cwd: WORK, env, stdio: ["ignore", "pipe", "pipe"] });
  p.logs = [];
  const keep = (d) => {
    p.logs.push(String(d));
    if (p.logs.length > 200) p.logs.shift();
  };
  p.stdout.on("data", keep);
  p.stderr.on("data", keep);
  procs[which] = p;
  return waitFor(() => fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.ok), 90000, 500).catch((e) => {
    console.log(p.logs.join(""));
    throw e;
  });
}
function stopServer(which) {
  const p = procs[which];
  if (!p) return Promise.resolve();
  delete procs[which];
  return new Promise((ok) => {
    p.once("exit", ok);
    p.kill();
    setTimeout(ok, 5000);
  });
}
const stopAll = () => Promise.all(Object.keys(procs).map(stopServer));
process.on("exit", () => Object.values(procs).forEach((p) => p.kill()));

if (!process.env.FED_NO_SPAWN) {
  if (!existsSync(BIN)) throw new Error(`server binary not found: ${BIN} (run cargo build in server/)`);
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });
  copyFileSync(BIN, path.join(WORK, exe));
  resetDb(DB_A);
  resetDb(DB_B);
  await Promise.all([startServer("A"), startServer("B")]);
}
console.log(`servers: A=${A} B=${B} (ClamAV on B: ${haveAv ? "yes" : "no"}, S3 on A: ${haveS3 ? "yes" : "no"})`);

// ---- client helpers -----------------------------------------------------------

async function signIn(base, email, password = "demo1234") {
  const r = await fetch(`${base}/api/auth/signin`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  const cookie = (r.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
  return { status: r.status, cookie, body: await r.json().catch(() => ({})) };
}
async function call(base, cookie, name, args = {}) {
  const r = await fetch(`${base}/api/rpc/${name}`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify(args),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${name}: ${r.status} ${j.error ?? ""}`);
  return j;
}
const tryCall = (...a) => call(...a).then((v) => ({ ok: true, v }), (e) => ({ ok: false, error: e.message }));
const delta = (t) => JSON.stringify({ ops: [{ insert: `${t}\n` }] });
const text = (m) => JSON.parse(m.body).ops.map((o) => o.insert).join("").trim();

const sa = await signIn(A, "demo@openping.local");
const sb = await signIn(B, "demo@openping.local");
const ca = sa.cookie;
const cb = sb.cookie;
const a = (n, x) => call(A, ca, n, { workspaceId: WS, ...x });
const b = (n, x) => call(B, cb, n, { workspaceId: WS, ...x });
const page = (base, cookie, args) =>
  call(base, cookie, "messages.get", { ...args, paginationOpts: { numItems: 100, cursor: null } }).then((p) => p.page);

// ---- identity -------------------------------------------------------------------

let idA, idB;
await step("Both servers publish their identity at /.well-known", async () => {
  idA = await fetch(`${A}/api/federation/.well-known`).then((r) => r.json());
  idB = await fetch(`${B}/api/federation/.well-known`).then((r) => r.json());
  return idA.id && idB.id && idA.id !== idB.id && idA.name === "Acmecorp" && idB.name === "Subsidiary" && idA.publicKey?.length === 43;
});

await step("Admins can sign in on both servers", () => sa.status === 200 && sb.status === 200 && !!ca && !!cb);

await step("Unsigned and wrongly signed events are refused (401)", async () => {
  const unsigned = await fetch(`${A}/api/federation/events`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  const forged = await fetch(`${A}/api/federation/events`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-osfed-from": idB.id,
      "x-osfed-conn": "nonexistentconnection",
      "x-osfed-ts": String(Date.now()),
      "x-osfed-nonce": "aaaaaaaaaaaaaaaaaaaaaaaa",
      "x-osfed-sig": "AAAA",
    },
    body: "{}",
  });
  return unsigned.status === 401 && forged.status === 401;
});

// ---- connect ----------------------------------------------------------------------

let token, remoteOnB, remoteOnA;
await step("A creates a one-time invite; B pastes it and both pin each other's key", async () => {
  token = (await a("federation.createInvite")).token;
  const r = await b("federation.acceptInvite", { token });
  remoteOnB = r.remoteId;
  const ra = await a("federation.remotes");
  const rb = await b("federation.remotes");
  remoteOnA = ra[0]?.id;
  return r.name === "Acmecorp" && ra.length === 1 && ra[0].name === "Subsidiary" && ra[0].state === "active" && rb[0]?.serverId === idA.id && remoteOnA === remoteOnB;
});

await step("Pasting the same invite again is refused", async () => {
  const r = await tryCall(B, cb, "federation.acceptInvite", { workspaceId: WS, token });
  return !r.ok;
});

await step("Non-admins can't manage federation", async () => {
  const aysel = await signIn(A, "aysel@openping.local");
  const r = await tryCall(A, aysel.cookie, "federation.createInvite", { workspaceId: WS });
  return !r.ok && /401|403|Unauthorized/.test(r.error);
});

// ---- classification policy ----------------------------------------------------------

await step("A channel classified Confidential can't be shared", async () => {
  const cls = await a("admin.classificationSave", { name: "Confidential", color: "#e01e5a", description: "company secret" });
  const clsId = typeof cls === "string" ? cls : cls.id ?? cls._id;
  const ch = await a("channels.create", { name: "board-room" });
  await call(A, ca, "channels.setClassification", { id: ch, classificationId: clsId });
  const r = await tryCall(A, ca, "federation.shareChannel", { workspaceId: WS, channelId: ch, remoteId: remoteOnA });
  console.log("     ", r.error);
  return !r.ok && /Confidential/.test(r.error);
});

// ---- share -----------------------------------------------------------------------------

let chA, chB, shareId;
await step("A shares #fed-shared; B accepts it as a new channel; both sides go active", async () => {
  chA = await a("channels.create", { name: "fed-shared" });
  shareId = (await a("federation.shareChannel", { channelId: chA, remoteId: remoteOnA })).shareId;
  const offered = await waitFor(async () => (await b("federation.shares")).find((s) => s.id === shareId && s.state === "offered"));
  chB = (await b("federation.acceptShare", { shareId, channelName: offered.remoteChannelName + "-eb" })).channelId;
  await waitFor(async () => (await a("federation.shares")).find((s) => s.id === shareId && s.state === "active"));
  return !!chB;
});

await step("Channel header data: 'shared with' on both sides", async () => {
  const sa_ = await a("federation.channelShares", { channelId: chA });
  const sb_ = await b("federation.channelShares", { channelId: chB });
  return sa_[0]?.remoteName === "Subsidiary" && sb_[0]?.remoteName === "Acmecorp";
});

// ---- messages both ways --------------------------------------------------------------

let mA, mB;
await step("A → B: a message arrives with a namespaced remote author", async () => {
  mA = await a("messages.create", { channelId: chA, body: delta("Salam from Acmecorp") });
  const got = await waitFor(async () => (await page(B, cb, { channelId: chB })).find((m) => m._id === mA));
  console.log("      author on B:", got.user?.name);
  return text(got) === "Salam from Acmecorp" && /@Acmecorp$/.test(got.user?.name ?? "");
});

await step("B → A: a reply message arrives on A", async () => {
  mB = await b("messages.create", { channelId: chB, body: delta("Hello from the subsidiary") });
  const got = await waitFor(async () => (await page(A, ca, { channelId: chA })).find((m) => m._id === mB));
  return text(got) === "Hello from the subsidiary" && /@Subsidiary$/.test(got.user?.name ?? "");
});

await step("Thread replies sync both ways", async () => {
  const rB = await b("messages.create", { channelId: chB, parentMessageId: mA, body: delta("thread reply from B") });
  const rA = await a("messages.create", { channelId: chA, parentMessageId: mA, body: delta("thread reply from A") });
  const onA = await waitFor(async () => (await page(A, ca, { parentMessageId: mA })).find((m) => m._id === rB));
  const onB = await waitFor(async () => (await page(B, cb, { parentMessageId: mA })).find((m) => m._id === rA));
  return !!onA && !!onB;
});

await step("Edits sync both ways (and only the origin can edit)", async () => {
  await a("messages.update", { id: mA, body: delta("Salam (edited on A)") });
  await b("messages.update", { id: mB, body: delta("Hello (edited on B)") });
  const onB = await waitFor(async () => (await page(B, cb, { channelId: chB })).find((m) => m._id === mA && text(m) === "Salam (edited on A)"));
  const onA = await waitFor(async () => (await page(A, ca, { channelId: chA })).find((m) => m._id === mB && text(m) === "Hello (edited on B)"));
  // B's admin can't edit A's message (it isn't theirs locally either)
  const r = await tryCall(B, cb, "messages.update", { id: mA, body: delta("hijack") });
  return !!onB.updatedAt && !!onA.updatedAt && !r.ok;
});

await step("Reactions sync both ways, including removal", async () => {
  await b("reactions.toggle", { messageId: mA, value: "👍" });
  await a("reactions.toggle", { messageId: mB, value: "🎉" });
  await waitFor(async () => (await page(A, ca, { channelId: chA })).find((m) => m._id === mA && m.reactions.some((r) => r.value === "👍")));
  await waitFor(async () => (await page(B, cb, { channelId: chB })).find((m) => m._id === mB && m.reactions.some((r) => r.value === "🎉")));
  await b("reactions.toggle", { messageId: mA, value: "👍" }); // remove
  await waitFor(async () => (await page(A, ca, { channelId: chA })).find((m) => m._id === mA && !m.reactions.some((r) => r.value === "👍")));
  return true;
});

// ---- attachments ---------------------------------------------------------------------

const upload = (base, cookie, name, bytes) =>
  fetch(`${base}/api/upload?name=${encodeURIComponent(name)}`, { method: "POST", headers: { "content-type": "text/plain", cookie }, body: bytes }).then((r) =>
    r.json()
  );

await step(`Attachments are fetched through the origin with signed requests${haveAv ? " and re-scanned by ClamAV" : ""}`, async () => {
  const content = `quarterly figures ${Date.now()}\n`;
  const up = await upload(A, ca, "report.txt", content);
  const id = await a("messages.create", { channelId: chA, body: delta("see attached"), image: up.storageId });
  const got = await waitFor(async () => (await page(B, cb, { channelId: chB })).find((m) => m._id === id && m.file));
  const bytes = await fetch(`${B}${got.file.url}`, { headers: { cookie: cb } }).then((r) => r.text());
  // the file is not reachable without a valid signature
  const direct = await fetch(`${A}/api/federation/files/${up.storageId}`);
  return got.file.name === "report.txt" && bytes === content && got.file.url !== `/api/files/${up.storageId}` && direct.status === 401;
});

if (haveAv && haveS3) {
  // the standard antivirus test file, assembled at runtime (never written to disk here)
  const eicar = ["X5O!P%@AP[4\\PZX54(P^)7CC)7}$", "EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*"].join("");
  await step("A virus attached on A is blocked by B's scanner; the message still arrives without it", async () => {
    const up = await upload(A, ca, "invoice.txt", eicar);
    const id = await a("messages.create", { channelId: chA, body: delta("invoice"), image: up.storageId });
    const got = await waitFor(async () => (await page(B, cb, { channelId: chB })).find((m) => m._id === id));
    const log = await b("admin.auditLog", { q: "federation.file_blocked" });
    return !got.file && !got.image && log.items.some((e) => /eicar/i.test(JSON.stringify(e.details)));
  });
}

// ---- remote users -------------------------------------------------------------------

await step("Remote people are flagged, can't be DMed and can't sign in", async () => {
  const remotes = await b("federation.remoteMembers");
  const fromA = remotes.find((r) => r.origin === "Acmecorp");
  const dm = await tryCall(B, cb, "conversations.createOrGet", { workspaceId: WS, memberId: fromA.memberId });
  const members = await b("members.get");
  const m = members.find((x) => x._id === fromA.memberId);
  const email = m?.user?.email;
  const login = email ? await signIn(B, email, "demo1234") : { status: 400 };
  return !!fromA && !dm.ok && m?.role === "guest" && login.status !== 200 && (!email || email.endsWith("@remote.federation.invalid"));
});

// ---- deletes ---------------------------------------------------------------------------

await step("Deletes sync both ways", async () => {
  await a("messages.remove", { id: mA });
  await b("messages.remove", { id: mB });
  await waitFor(async () => !(await page(B, cb, { channelId: chB })).some((m) => m._id === mA));
  await waitFor(async () => !(await page(A, ca, { channelId: chA })).some((m) => m._id === mB));
  return true;
});

// ---- durability -------------------------------------------------------------------------

if (!process.env.FED_NO_SPAWN) {
  await step("B goes down: A queues messages, B gets them in order after it's back", async () => {
    await stopServer("B");
    const ids = [];
    for (const n of [1, 2, 3]) ids.push(await a("messages.create", { channelId: chA, body: delta(`while B was down #${n}`) }));
    await sleep(2500);
    const pending = (await a("federation.remotes"))[0];
    console.log(`      queued on A: ${pending.pending}, last error: ${(pending.lastError ?? "").slice(0, 60)}`);
    await startServer("B");
    // backoff after a few failed attempts is a few seconds
    const got = await waitFor(
      async () => {
        const p = await page(B, cb, { channelId: chB });
        const mine = p.filter((m) => ids.includes(m._id));
        return mine.length === 3 ? mine : null;
      },
      60000,
      500
    );
    // newest first; created times keep A's order
    const order = got.map((m) => text(m)).reverse();
    return pending.pending >= 1 && order.join("|") === "while B was down #1|while B was down #2|while B was down #3";
  });
}

await step("No loops or leftovers: outboxes drain and nothing is duplicated", async () => {
  await waitFor(async () => (await a("federation.remotes"))[0].pending === 0 && (await b("federation.remotes"))[0].pending === 0, 30000);
  const pa = await page(A, ca, { channelId: chA });
  const pb = await page(B, cb, { channelId: chB });
  const ids = (p) => p.map((m) => m._id).sort().join(",");
  return ids(pa) === ids(pb) && new Set(pa.map((m) => m._id)).size === pa.length;
});

await step("Federation actions are in the audit log on both sides", async () => {
  const la = await a("admin.auditLog", { q: "federation.", limit: 500 });
  const lb = await b("admin.auditLog", { q: "federation.", limit: 500 });
  const actA = new Set(la.items.map((e) => e.action));
  const actB = new Set(lb.items.map((e) => e.action));
  console.log("      A:", [...actA].sort().join(" "));
  return (
    actA.has("federation.invite_created") &&
    actA.has("federation.connected") &&
    actA.has("federation.share_offered") &&
    actA.has("federation.in.message.create") &&
    actB.has("federation.connected") &&
    actB.has("federation.share_accepted") &&
    actB.has("federation.in.message.update")
  );
});

// ---- protocol attacks from a third "server" we control ------------------------------------

const b64u = (buf) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v)
      .sort((x, y) => (Buffer.from(x).compare(Buffer.from(y))))
      .map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`)
      .join(",")}}`;
  return JSON.stringify(v);
}
const evil = generateKeyPairSync("ed25519");
const evilPub = evil.publicKey.export({ format: "jwk" }).x;
const evilId = "evilserver" + randomBytes(4).toString("hex");
function signedRequest(pathName, to, conn, body, { ts = Date.now(), nonce = b64u(randomBytes(18)) } = {}) {
  const canon = canonical(body);
  const hash = createHash("sha256").update(canon).digest("hex");
  const s = ["OSFED1", "POST", pathName, evilId, to, conn, String(ts), nonce, hash].join("\n");
  const sig = b64u(edSign(null, Buffer.from(s), evil.privateKey));
  return {
    method: "POST",
    headers: { "content-type": "application/json", "x-osfed-from": evilId, "x-osfed-conn": conn, "x-osfed-ts": String(ts), "x-osfed-nonce": nonce, "x-osfed-sig": sig },
    body: canon,
  };
}

let evilConn;
await step("A third server redeems an invite with a signed request (canonical JSON from another implementation)", async () => {
  const inv = await a("federation.createInvite");
  const t = JSON.parse(Buffer.from(inv.token.slice("osfed1.".length), "base64url").toString());
  evilConn = t.conn;
  // wrong secret first: refused
  const bad = await fetch(`${A}/api/federation/connect`, signedRequest("/api/federation/connect", idA.id, t.conn, {
    conn: t.conn, secret: "x".repeat(48), server: { id: evilId, name: "Evil", publicKey: evilPub, endpoint: "http://127.0.0.1:9" },
  }));
  const ok = await fetch(`${A}/api/federation/connect`, signedRequest("/api/federation/connect", idA.id, t.conn, {
    conn: t.conn, secret: t.secret, server: { id: evilId, name: "Evil", publicKey: evilPub, endpoint: "http://127.0.0.1:9" },
  }));
  const j = await ok.json();
  // the invite is used up now
  const again = await fetch(`${A}/api/federation/connect`, signedRequest("/api/federation/connect", idA.id, t.conn, {
    conn: t.conn, secret: t.secret, server: { id: evilId, name: "Evil", publicKey: evilPub, endpoint: "http://127.0.0.1:9" },
  }));
  return bad.status === 403 && ok.status === 200 && j.server?.id === idA.id && again.status === 403;
});

await step("Replayed, stale, tampered and cross-server requests are rejected", async () => {
  const body = { v: 1, eventId: b64u(randomBytes(12)), kind: "share.offer", share: "evilshare" + randomBytes(4).toString("hex"), data: { channelName: "evil" } };
  const req = signedRequest("/api/federation/events", idA.id, evilConn, body);
  const first = await fetch(`${A}/api/federation/events`, req);
  const replay = await fetch(`${A}/api/federation/events`, req);
  const stale = await fetch(`${A}/api/federation/events`, signedRequest("/api/federation/events", idA.id, evilConn, body, { ts: Date.now() - 10 * 60 * 1000 }));
  const t = signedRequest("/api/federation/events", idA.id, evilConn, body);
  const tampered = await fetch(`${A}/api/federation/events`, { ...t, body: t.body.replace("evil\"", "EVIL\"") });
  // signed for B, sent to A
  const cross = await fetch(`${A}/api/federation/events`, signedRequest("/api/federation/events", idB.id, evilConn, body));
  console.log(`      first=${first.status} replay=${replay.status} stale=${stale.status} tampered=${tampered.status} cross=${cross.status}`);
  return first.status === 200 && replay.status === 401 && stale.status === 401 && tampered.status === 401 && cross.status === 401;
});

await step("Events for a channel not shared with the sender are refused (410)", async () => {
  const body = { v: 1, eventId: b64u(randomBytes(12)), kind: "message.create", share: shareId, data: { message: { id: "x1", createdAt: Date.now(), body: delta("spoof"), author: { id: "u", name: "x", origin: "Evil" } } } };
  const r = await fetch(`${A}/api/federation/events`, signedRequest("/api/federation/events", idA.id, evilConn, body));
  return r.status === 410;
});

// ---- unshare / disconnect ---------------------------------------------------------------

await step("B stops sharing: A's share ends and new messages stay local", async () => {
  await b("federation.unshare", { shareId });
  await waitFor(async () => (await a("federation.shares")).find((s) => s.id === shareId && s.state === "ended"));
  const id = await a("messages.create", { channelId: chA, body: delta("after unshare") });
  await sleep(2500);
  return !(await page(B, cb, { channelId: chB })).some((m) => m._id === id);
});

await step("A disconnects B: both sides show the connection closed", async () => {
  await a("federation.disconnect", { remoteId: remoteOnA });
  await waitFor(async () => (await b("federation.remotes")).find((r) => r.id === remoteOnB && r.state === "disconnected"));
  return (await a("federation.remotes")).find((r) => r.id === remoteOnA).state === "disconnected";
});

await stopAll();
const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
