// Operations checks: antivirus on uploads (ClamAV) and Prometheus metrics.
// Needs the server started with CLAMAV_ADDR and METRICS_TOKEN, ClamAV running
// (docker compose --profile av up -d).
// Run: BASE_URL=http://localhost:4101 METRICS_TOKEN=... node e2e/ops.mjs

import dgram from "node:dgram";
import { existsSync } from "node:fs";

const BASE = process.env.BASE_URL ?? "http://localhost:4100";
// SIEM: the server is started with SIEM_SYSLOG_ADDR=127.0.0.1:5514; we play the collector
const syslog = [];
const collector = dgram.createSocket("udp4");
collector.on("message", (m) => syslog.push(m.toString()));
await new Promise((ok) => collector.bind(Number(process.env.SIEM_PORT ?? 5514), "127.0.0.1", ok));
const TOKEN = process.env.METRICS_TOKEN ?? "";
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

const r = await fetch(`${BASE}/api/auth/signin`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ email: "demo@openping.local", password: "demo1234" }),
});
const cookie = (r.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
const upload = (name, bytes) =>
  fetch(`${BASE}/api/upload?name=${encodeURIComponent(name)}`, { method: "POST", headers: { "content-type": "text/plain", cookie }, body: bytes });

// the standard antivirus test file, assembled at runtime so this script itself
// is not flagged by the local antivirus
const eicar = ["X5O!P%@AP[4\\PZX54(P^)7CC)7}$", "EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*"].join("");

await step("Clean text file uploads", async () => {
  const res = await upload("notes.txt", "quarterly figures attached\n");
  const j = await res.json();
  return res.status === 200 && !!j.storageId;
});

await step("EICAR test virus is blocked with the signature name", async () => {
  const res = await upload("invoice.txt", eicar);
  const j = await res.json();
  console.log("   ", res.status, j.error);
  return res.status === 400 && /virus was found/i.test(j.error ?? "") && /eicar/i.test(j.error ?? "");
});

await step("Blocked upload is in the audit log", async () => {
  const log = await fetch(`${BASE}/api/rpc/admin.auditLog`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ workspaceId: "ws_main", q: "files.blocked" }),
  }).then((x) => x.json());
  return (log.items ?? []).some((e) => e.action === "files.blocked");
});

await step("Metrics: 404 without the token, Prometheus text with it", async () => {
  const no = await fetch(`${BASE}/api/metrics`);
  const bad = await fetch(`${BASE}/api/metrics`, { headers: { authorization: "Bearer wrong-token-wrong-token" } });
  const yes = await fetch(`${BASE}/api/metrics`, { headers: { authorization: `Bearer ${TOKEN}` } });
  const text = await yes.text();
  return no.status === 404 && bad.status === 404 && yes.status === 200 && /openping_up 1/.test(text) && /openping_messages \d+/.test(text);
});

await step("Upload goes to object storage (S3) and downloads byte-for-byte", async () => {
  const body = `ledger ${Date.now()}\n`;
  const { storageId } = await upload("ledger.txt", body).then((x) => x.json());
  const back = await fetch(`${BASE}/api/files/${storageId}`, { headers: { cookie } }).then((x) => x.text());
  const onDisk = existsSync(`server/data/uploads/${storageId}`);
  const anonymous = await fetch(`${process.env.S3_PUBLIC ?? "http://localhost:4300"}/openping/${storageId}`).then((x) => x.status);
  console.log("   ", { onDisk, anonymousBucketRead: anonymous });
  // private bucket: anonymous read refused, and nothing written to the local folder
  return back === body && !onDisk && anonymous === 403;
});

await step("Audit events reach the SIEM collector as RFC 5424 syslog", async () => {
  await new Promise((r) => setTimeout(r, 500));
  const line = syslog.find((l) => l.includes('"action":"files.blocked"')) ?? "";
  console.log("   ", line.slice(0, 110));
  return /^<108>1 \d{4}-\d\d-\d\dT\S+ \S+ openping - audit - \{/.test(line) && syslog.some((l) => l.includes('"action":"auth.signin"'));
});

collector.close();
console.log(`\n${results.filter(Boolean).length}/${results.length} passed.`);
process.exit(results.every(Boolean) ? 0 : 1);
