// CPU-profile channel switches and print the hottest functions (self time).
// Run: node e2e/switch-profile.mjs

import { chromium } from "@playwright/test";

const BASE = process.env.BASE_URL ?? "http://localhost:4100";
const browser = await chromium.launch();
const p = await (await browser.newContext({ viewport: { width: 1360, height: 820 } })).newPage();
await p.goto(`${BASE}/auth`);
await p.getByLabel("Email").fill("demo@openping.local");
await p.getByLabel("Password", { exact: true }).fill("demo1234");
await p.getByRole("button", { name: "Sign In With Email" }).click();
await p.waitForURL(/\/channel\//, { timeout: 30000 });
await p.waitForTimeout(2000);

const reqs = [];
p.on("request", (r) => r.url().includes("/api/rpc/") && reqs.push(r.url().split("/api/rpc/")[1]));

const cdp = await p.context().newCDPSession(p);
await cdp.send("Profiler.enable");
await cdp.send("Profiler.setSamplingInterval", { interval: 200 });
await cdp.send("Profiler.start");
for (const href of ["c_1", "c_2", "c_0", "c_3", "c_1", "c_2"]) {
  await p.locator(`a[href$="/channel/${href}"]`).first().click();
  await p.waitForFunction(() => !document.querySelector('[aria-label="Loading messages"]') && document.querySelector(".ql-editor"));
  await p.waitForTimeout(300);
}
const { profile } = await cdp.send("Profiler.stop");

const byId = new Map(profile.nodes.map((n) => [n.id, n]));
const self = new Map();
const dt = profile.timeDeltas;
profile.samples.forEach((id, i) => {
  const n = byId.get(id);
  const f = n.callFrame;
  const key = `${f.functionName || "(anon)"} ${f.url.split("/").slice(-1)[0]}:${f.lineNumber}`;
  self.set(key, (self.get(key) ?? 0) + (dt[i] ?? 0) / 1000);
});
// inclusive time per app component (nearest frame from our src/ on the stack)
const parent = new Map();
profile.nodes.forEach((n) => (n.children ?? []).forEach((c) => parent.set(c, n.id)));
const appT = new Map();
profile.samples.forEach((id, i) => {
  const seen = new Set();
  for (let cur = id; cur; cur = parent.get(cur)) {
    const f = byId.get(cur).callFrame;
    if (/src_|\/src\//.test(f.url) && f.functionName) {
      const k = f.functionName;
      if (!seen.has(k)) appT.set(k, (appT.get(k) ?? 0) + (dt[i] ?? 0) / 1000);
      seen.add(k);
    }
  }
});
console.log("app functions (inclusive):");
[...appT.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30).forEach(([k, v]) => console.log(`${v.toFixed(0).padStart(6)}ms  ${k}`));
const total = [...self.values()].reduce((a, b) => a + b, 0);
console.log(`total ${Math.round(total)}ms`);
[...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, 35).forEach(([k, v]) => console.log(`${v.toFixed(0).padStart(6)}ms  ${k}`));

const counts = {};
reqs.forEach((r) => (counts[r] = (counts[r] ?? 0) + 1));
console.log("\nrpc calls during 6 switches:");
Object.entries(counts).sort((a, b) => b[1] - a[1]).forEach(([k, v]) => console.log(`${String(v).padStart(4)}  ${k}`));
await browser.close();
