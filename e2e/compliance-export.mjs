// Compliance export: run Actiance / Global Relay / CSV exports through the
// admin RPC, download each ZIP and check what is inside (messages, the edit
// history, a deletion, the attachment), plus access control and audit.
// Needs the demo seed (demo@openping.local is admin, aysel@ is a member).
// Run: BASE_URL=http://localhost:4251 node e2e/compliance-export.mjs

import { inflateRawSync } from "node:zlib";

const BASE = process.env.BASE_URL ?? "http://localhost:4100";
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

async function signin(email) {
  const r = await fetch(`${BASE}/api/auth/signin`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: "demo1234" }),
  });
  if (!r.ok) throw new Error(`sign in ${email}: ${r.status}`);
  return (r.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
}
const admin = await signin("demo@openping.local");
const member = await signin("aysel@openping.local");
async function rpc(cookie, name, args) {
  const r = await fetch(`${BASE}/api/rpc/${name}`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify(args),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(`${name}: ${r.status} ${j.error ?? ""}`);
  return j;
}
const ws = "ws_main";
const delta = (text) => JSON.stringify({ ops: [{ insert: `${text}\n` }] });

/** Minimal ZIP reader: central directory -> { name: Buffer } (stored + deflate). */
function unzip(buf) {
  let eocd = buf.length - 22;
  while (eocd >= 0 && buf.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  if (eocd < 0) throw new Error("not a zip");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = {};
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("bad central directory");
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28);
    const xlen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nlen).toString("utf8");
    const dataAt = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(dataAt, dataAt + csize);
    out[name] = method === 8 ? inflateRawSync(raw) : Buffer.from(raw);
    p += 46 + nlen + xlen + clen;
  }
  return out;
}

// test data: a message with an attachment, an edited one, a deleted one
const tag = `cx${Date.now()}`;
const channels = await rpc(admin, "channels.get", { workspaceId: ws });
const general = channels.find((c) => c.name === "general")._id;
const attachment = `ledger line for ${tag}\n`;
const up = await fetch(`${BASE}/api/upload?name=${encodeURIComponent(`Hesabat ${tag}.txt`)}`, {
  method: "POST",
  headers: { "content-type": "text/plain", cookie: admin },
  body: attachment,
}).then((r) => r.json());
const start = Date.now() - 1000;
await rpc(admin, "messages.create", { workspaceId: ws, channelId: general, body: delta(`with file <b>${tag}</b> & "quotes"`), image: up.storageId });
const edited = await rpc(member, "messages.create", { workspaceId: ws, channelId: general, body: delta(`first draft ${tag}`) });
await rpc(member, "messages.update", { id: edited, body: delta(`final text ${tag}`) });
const removed = await rpc(member, "messages.create", { workspaceId: ws, channelId: general, body: delta(`regret ${tag}`) });
await rpc(member, "messages.remove", { id: removed });
const range = { from: start, to: Date.now() + 60_000 };

async function runExport(format) {
  const id = await rpc(admin, "compliance.run", { workspaceId: ws, format, ...range });
  for (let i = 0; i < 60; i++) {
    const list = await rpc(admin, "compliance.list", { workspaceId: ws });
    const row = list.items.find((x) => x.id === id);
    if (row?.status === "done") return row;
    if (row?.status === "failed") throw new Error(`export failed: ${row.error}`);
    await new Promise((ok) => setTimeout(ok, 500));
  }
  throw new Error("export timed out");
}
async function download(id, cookie = admin) {
  const r = await fetch(`${BASE}/api/admin/compliance/${id}`, { headers: { cookie } });
  return { status: r.status, type: r.headers.get("content-type"), body: Buffer.from(await r.arrayBuffer()) };
}

let actianceId = "";
await step("Actiance XML export: messages, edit history, deletion, attachment", async () => {
  const row = await runExport("actiance");
  actianceId = row.id;
  const d = await download(row.id);
  const files = unzip(d.body);
  const xml = files["actiance_export.xml"].toString("utf8");
  const attached = Object.keys(files).find((n) => n.startsWith("files/") && n.endsWith(`Hesabat ${tag}.txt`));
  console.log("   ", { entries: Object.keys(files).length, bytes: d.body.length, messages: row.messageCount });
  return (
    d.status === 200 &&
    d.type === "application/zip" &&
    xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>') &&
    xml.includes(`<Content>with file &lt;b&gt;${tag}&lt;/b&gt; &amp; &quot;quotes&quot;</Content>`) &&
    xml.includes(`<Content>first draft ${tag}</Content>`) &&
    xml.includes("<UpdatedType>EditedOriginalMsg</UpdatedType>") &&
    xml.includes(`<Content>regret ${tag}</Content>`) &&
    xml.includes("<UpdatedType>Deleted</UpdatedType>") &&
    xml.includes("<RoomID>public - general - ") &&
    !!attached &&
    files[attached].toString() === attachment &&
    JSON.parse(files["manifest.json"]).format === "actiance"
  );
});

await step("Global Relay export: one EML per channel per day with headers and the attachment", async () => {
  const row = await runExport("globalrelay");
  const files = unzip((await download(row.id)).body);
  const name = Object.keys(files).find((n) => /^globalrelay\/\d{4}-\d{2}-\d{2}\/general-c_0\.eml$/.test(n));
  const eml = name ? files[name].toString("latin1") : "";
  const ok = eml.includes("X-GlobalRelay-MsgType: Chat\r\n") && eml.includes("MIME-Version: 1.0\r\n") && /Content-Type: multipart\/mixed; boundary=/.test(eml);
  const textPart = eml.split("Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n")[1]?.split("--")[0] ?? "";
  const text = Buffer.from(textPart.replace(/\r\n/g, ""), "base64").toString("utf8");
  const attachedOk = eml.includes(`filename*=UTF-8''Hesabat%20${tag}.txt`) && eml.includes(Buffer.from(attachment).toString("base64"));
  console.log("   ", { eml: name });
  return ok && text.includes(`final text ${tag}`) && text.includes("[deleted]") && text.includes("[previous version, replaced]") && attachedOk;
});

await step("CSV export: one row per message / version / deletion", async () => {
  const row = await runExport("csv");
  const files = unzip((await download(row.id)).body);
  const csv = files["posts.csv"].toString("utf8");
  const rows = csv.split("\r\n").filter((l) => l.includes(tag));
  return (
    csv.startsWith("﻿Post Id,Post Created At,Post Type") &&
    rows.some((l) => l.includes('"previous_version"') && l.includes(`first draft ${tag}`)) &&
    rows.some((l) => l.includes('"deleted"') && l.includes(`regret ${tag}`) && l.includes('"public"')) &&
    rows.some((l) => l.includes(`Hesabat ${tag}.txt`)) &&
    Object.keys(files).some((n) => n.endsWith(`Hesabat ${tag}.txt`))
  );
});

await step("Members can't list, run or download exports", async () => {
  const list = await fetch(`${BASE}/api/rpc/compliance.list`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: member },
    body: JSON.stringify({ workspaceId: ws }),
  });
  const run = await fetch(`${BASE}/api/rpc/compliance.run`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: member },
    body: JSON.stringify({ workspaceId: ws, format: "csv", ...range }),
  });
  const dl = await download(actianceId, member);
  const anon = await download(actianceId, "");
  console.log("   ", { list: list.status, run: run.status, download: dl.status, anonymous: anon.status });
  return list.status === 403 && run.status === 403 && dl.status === 404 && anon.status === 401;
});

await step("Bad ranges and formats are refused", async () => {
  const bad = async (args) =>
    fetch(`${BASE}/api/rpc/compliance.run`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: admin },
      body: JSON.stringify({ workspaceId: ws, ...args }),
    }).then((r) => r.status);
  const year = 400 * 86400000;
  return (await bad({ format: "pdf", ...range })) === 400 && (await bad({ format: "csv", from: 10, to: 5 })) === 400 && (await bad({ format: "csv", from: 0, to: year })) === 400;
});

await step("Runs and downloads are in the audit log", async () => {
  const log = await rpc(admin, "admin.auditLog", { workspaceId: ws, q: "compliance" });
  const actions = new Set((log.items ?? []).map((e) => e.action));
  console.log("   ", [...actions]);
  return actions.has("compliance.run") && actions.has("compliance.export_done") && actions.has("compliance.download");
});

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
