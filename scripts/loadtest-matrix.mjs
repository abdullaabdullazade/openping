// Run the realtime load test over a matrix of user counts and message rates
// and write one Markdown report (plus the raw JSON of every run).
// For a staging / test server - see docs/LOAD-TESTING.md.
//
//   node scripts/loadtest-matrix.mjs --api http://10.0.0.21:4200 --users 200,500,1000,2000 --rates 1,5 \
//        [--duration 60] [--warmup 15] [--client delta] [--out load-results]
//
// It runs `e2e/load/realtime-load.mjs setup` once for the largest user count,
// every combination with `run`, then `cleanup` (unless --keep). Runs stop
// early once one is clearly saturated (delivery p95 over --stop-p95 ms).

import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const argv = process.argv.slice(2);
const flag = (k, d) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 ? (argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : "1") : d;
};
const api = flag("api", "http://127.0.0.1:4221");
const users = flag("users", "200,500,1000").split(",").map(Number).sort((a, b) => a - b);
const rates = flag("rates", "1,5").split(",").map(Number);
const duration = flag("duration", "60");
const warmup = flag("warmup", "15");
const client = flag("client", "delta");
const stopP95 = Number(flag("stop-p95", "10000"));
const keep = argv.includes("--keep");
const stamp = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 16);
const out = join(flag("out", "load-results"), stamp);
mkdirSync(out, { recursive: true });

const tool = "e2e/load/realtime-load.mjs";
function load(args) {
  console.log(`\n$ node ${tool} ${args.join(" ")}`);
  const r = spawnSync(process.execPath, [tool, ...args], { stdio: "inherit", env: process.env });
  return r.status === 0;
}

if (!load(["setup", "--api", api, "--users", String(users.at(-1))])) {
  console.error("setup failed - see above");
  process.exit(1);
}

const rows = [];
outer: for (const rate of rates) {
  for (const n of users) {
    const file = join(out, `u${n}-r${rate}.json`);
    const ok = load(["run", "--api", api, "--users", String(n), "--rate", String(rate), "--duration", duration, "--warmup", warmup, "--client", client, "--json", file]);
    let res = null;
    try {
      res = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      /* the run failed before writing results */
    }
    rows.push({ n, rate, ok, res });
    if (res && res.deliveryLatency?.p95 > stopP95) {
      console.log(`delivery p95 ${res.deliveryLatency.p95} ms > ${stopP95} ms: saturated, skipping bigger runs at ${rate} msg/s`);
      continue outer;
    }
  }
}

if (!keep) load(["cleanup", "--api", api]);

const ms = (v) => (v == null || Number.isNaN(v) ? "–" : v >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${Math.round(v)} ms`);
const drift = (r) => r.drift.unreadGet + r.drift.channelsGet + (r.drift.messagesGet ?? 0);
const verdict = (r) => {
  if (!r) return "❌ failed";
  if (r.errors > 0) return `⚠️ ${r.errors} errors`;
  if (r.drift && drift(r) > 0) return "⚠️ unread drift";
  if (r.deliveryLatency.p95 <= 1000) return "✅ good";
  if (r.deliveryLatency.p95 <= 3000) return "🟡 slow";
  return "🔴 saturated";
};
const lines = [
  `# OpenPing load test — ${stamp}`,
  "",
  `Server: \`${api}\` · client model: \`${client}\` · ${duration} s per run after ${warmup} s warm-up`,
  "",
  "| Users | Msg/s | Verdict | Delivery p50 / p95 | Send p95 | RPC/s | RPC per msg | Server CPU | Server RAM | PG CPU | PG xact/s | Errors | Unread drift |",
  "|---|---|---|---|---|---|---|---|---|---|---|---|---|",
  ...rows.map(({ n, rate, res: r }) =>
    r
      ? `| ${n} | ${rate} | ${verdict(r)} | ${ms(r.deliveryLatency.p50)} / ${ms(r.deliveryLatency.p95)} | ${ms(r.createLatency.p95)} | ${r.rpcPerSec} | ${r.rpcPerMessage} | ${r.serverCpuCores} | ${r.serverMemPeakMB} MB | ${r.pgCpuCores} | ${r.pgXactPerSec} | ${r.errors} | ${r.drift ? drift(r) : "–"} |`
      : `| ${n} | ${rate} | ❌ failed | – | – | – | – | – | – | – | – | – | – |`
  ),
  "",
  "Verdict: ✅ delivery p95 ≤ 1 s · 🟡 ≤ 3 s · 🔴 slower (saturated). Unread drift (delta client only) must be 0:",
  "it counts clients whose pushed unread state differs from a fresh fetch at the end of the run.",
  "Server CPU / RAM and PG CPU are only measured when this",
  "script runs on the same machine as the server and Postgres (otherwise they read 0 or NaN — use the host's monitoring).",
  "",
  "Top RPCs per run are in the JSON files next to this report.",
];
writeFileSync(join(out, "REPORT.md"), lines.join("\n") + "\n");
console.log(`\n${lines.slice(4).join("\n")}\n\nReport: ${join(out, "REPORT.md")}`);
