// File I/O load test: N parallel downloads or uploads of one large file
// against a server, to compare the server's peak memory (measure the
// server process' peak working set / RSS around the run).
//
//   download:  MODE=download FILE_ID=<files.id> N=20 BASE_URL=http://127.0.0.1:4231 node e2e/files-bench.mjs
//   upload:    MODE=upload FILE=./big.mp4 N=20 BASE_URL=http://127.0.0.1:4231 node e2e/files-bench.mjs
//   range:     MODE=range FILE_ID=<id> BASE_URL=... node e2e/files-bench.mjs   (206 checks for video seeking)
//
// Signs in as demo@openping.local (the uploader of FILE_ID must be someone
// demo can read from, e.g. demo itself).

import { openAsBlob } from "node:fs";
import { createHash } from "node:crypto";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:4231";
const MODE = process.env.MODE ?? "download";
const N = Number(process.env.N ?? 20);

const r = await fetch(`${BASE}/api/auth/signin`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ email: process.env.EMAIL ?? "demo@openping.local", password: "demo1234" }),
});
if (!r.ok) throw new Error(`sign-in: ${r.status}`);
const cookie = (r.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");

async function drain(res) {
  const h = createHash("sha256");
  let n = 0;
  for await (const chunk of res.body) {
    n += chunk.length;
    h.update(chunk);
  }
  return { n, sha: h.digest("hex") };
}

const t0 = Date.now();
if (MODE === "download") {
  const id = process.env.FILE_ID;
  const out = await Promise.all(
    Array.from({ length: N }, async () => {
      const res = await fetch(`${BASE}/api/files/${id}`, { headers: { cookie } });
      return { status: res.status, ...(await drain(res)) };
    }),
  );
  const shas = new Set(out.map((o) => o.sha));
  console.log(JSON.stringify({ mode: MODE, n: N, statuses: [...new Set(out.map((o) => o.status))], bytesEach: out[0].n, sameContent: shas.size === 1, sha256: [...shas][0], seconds: (Date.now() - t0) / 1000 }));
} else if (MODE === "upload") {
  const file = process.env.FILE;
  const name = process.env.NAME ?? file.split(/[\\/]/).pop();
  const blob = await openAsBlob(file);
  const out = await Promise.all(
    Array.from({ length: N }, async () => {
      const res = await fetch(`${BASE}/api/upload?name=${encodeURIComponent(name)}`, { method: "POST", headers: { "content-type": "application/octet-stream", cookie }, body: blob });
      return { status: res.status, body: await res.json().catch(() => null) };
    }),
  );
  const ok = out.filter((o) => o.status === 200);
  console.log(JSON.stringify({ mode: MODE, n: N, size: blob.size, ok: ok.length, statuses: [...new Set(out.map((o) => o.status))], errors: [...new Set(out.filter((o) => o.status !== 200).map((o) => o.body?.error))], ids: ok.slice(0, 2).map((o) => o.body.storageId), seconds: (Date.now() - t0) / 1000 }));
} else if (MODE === "range") {
  const id = process.env.FILE_ID;
  const full = await fetch(`${BASE}/api/files/${id}`, { headers: { cookie } });
  const whole = Buffer.from(await full.arrayBuffer());
  const len = whole.length;
  const cases = [
    ["bytes=0-", 0, len - 1],
    ["bytes=0-1023", 0, 1023],
    [`bytes=${len - 100}-`, len - 100, len - 1],
    ["bytes=-500", len - 500, len - 1],
    [`bytes=${Math.floor(len / 2)}-${Math.floor(len / 2) + 65535}`, Math.floor(len / 2), Math.floor(len / 2) + 65535],
    [`bytes=1000-${len + 5000}`, 1000, len - 1],
  ];
  let fails = 0;
  for (const [range, a, b] of cases) {
    const res = await fetch(`${BASE}/api/files/${id}`, { headers: { cookie, range } });
    const body = Buffer.from(await res.arrayBuffer());
    const ok =
      res.status === 206 &&
      res.headers.get("content-range") === `bytes ${a}-${b}/${len}` &&
      Number(res.headers.get("content-length")) === b - a + 1 &&
      body.equals(whole.subarray(a, b + 1));
    if (!ok) fails++;
    console.log(`${ok ? "PASS" : "FAIL"}  ${range} -> ${res.status} ${res.headers.get("content-range")} len=${body.length}`);
  }
  // not satisfiable / malformed / multi-range: the whole file (200), like before
  for (const range of [`bytes=${len}-`, "bytes=5-3", "bytes=0-1,3-4", "items=0-1"]) {
    const res = await fetch(`${BASE}/api/files/${id}`, { headers: { cookie, range } });
    const body = Buffer.from(await res.arrayBuffer());
    const ok = res.status === 200 && body.equals(whole);
    if (!ok) fails++;
    console.log(`${ok ? "PASS" : "FAIL"}  ${range} -> ${res.status} len=${body.length}`);
  }
  console.log(JSON.stringify({ mode: MODE, len, fails, contentType: full.headers.get("content-type"), contentLength: full.headers.get("content-length") }));
  if (fails) process.exit(1);
}
