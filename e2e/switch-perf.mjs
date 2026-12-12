// Switch between channels/DMs many times and measure how long each switch
// takes to show messages, plus main-thread long tasks (UI freezes).
// Run: node e2e/switch-perf.mjs [rounds]

import { chromium } from "@playwright/test";

const BASE = process.env.BASE_URL ?? "http://localhost:4100";
const ROUNDS = Number(process.argv[2] ?? 4);

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1360, height: 820 } });
const p = await ctx.newPage();
const errors = [];
p.on("pageerror", (e) => errors.push(e.message));
await ctx.addInitScript(() => {
  window.__long = [];
  new PerformanceObserver((l) => {
    for (const e of l.getEntries()) window.__long.push(Math.round(e.duration));
  }).observe({ type: "longtask", buffered: true });
});

await p.goto(`${BASE}/auth`);
await p.getByLabel("Email").fill("demo@openping.local");
await p.getByLabel("Password", { exact: true }).fill("demo1234");
await p.getByRole("button", { name: "Sign In With Email" }).click();
await p.waitForURL(/\/channel\//, { timeout: 30000 });
await p.waitForTimeout(2000);

const links = await p.locator('a[href*="/channel/"], a[href*="/member/"]').evaluateAll((as) =>
  [...new Set(as.map((a) => a.getAttribute("href")))].filter((h) => h && !h.includes("?")).slice(0, 8)
);
console.log("targets:", links.join(" "));

const times = [];
for (let r = 0; r < ROUNDS; r++) {
  for (const href of links) {
    await p.evaluate(() => (window.__long = []));
    // like a person: the pointer rests on the item ~150ms before the click lands
    await p.locator(`a[href="${href}"]`).first().hover();
    await p.waitForTimeout(150);
    const t0 = Date.now();
    await p.locator(`a[href="${href}"]`).first().click();
    let ok = true;
    try {
      await p.waitForURL((u) => u.pathname === href, { timeout: 10000 });
      // composer visible and no skeleton = switched
      await p.waitForFunction(
        () => !document.querySelector('[aria-label="Loading messages"]') && document.querySelector(".ql-editor"),
        null,
        { timeout: 10000 }
      );
    } catch {
      ok = false;
    }
    const ms = Date.now() - t0;
    const long = await p.evaluate(() => window.__long);
    times.push(ms);
    if (!ok || ms > 800 || long.some((x) => x > 200))
      console.log(`${ok ? "SLOW" : "STUCK"} ${href} ${ms}ms longtasks=[${long.join(",")}]`);
  }
}
times.sort((a, b) => a - b);
const pct = (q) => times[Math.min(times.length - 1, Math.floor(q * times.length))];
console.log(`switches=${times.length} p50=${pct(0.5)}ms p90=${pct(0.9)}ms max=${times.at(-1)}ms errors=${errors.length}`);
errors.slice(0, 5).forEach((e) => console.log("  " + e));
await browser.close();
