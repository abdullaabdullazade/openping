// Per-switch timeline: click → first messages.get response → skeleton gone.
import { chromium } from "@playwright/test";
const BASE = process.env.BASE_URL ?? "http://localhost:4100";
const browser = await chromium.launch();
const p = await (await browser.newContext()).newPage();
await p.goto(`${BASE}/auth`);
await p.getByLabel("Email").fill("demo@openping.local");
await p.getByLabel("Password", { exact: true }).fill("demo1234");
await p.getByRole("button", { name: "Sign In With Email" }).click();
await p.waitForURL(/\/channel\//, { timeout: 30000 });
await p.waitForTimeout(2000);
let t0 = 0;
const log = [];
p.on("request", (r) => r.url().includes("/api/rpc/") && log.push(`  +${Date.now() - t0}ms req ${r.url().split("/rpc/")[1]}`));
p.on("requestfinished", async (r) => {
  if (!r.url().includes("/api/rpc/")) return;
  const t = r.timing();
  log.push(`  +${Date.now() - t0}ms done ${r.url().split("/rpc/")[1]} (${Math.round(t.responseEnd)}ms)`);
});
for (const c of ["c_1", "c_2", "c_1", "c_0"]) {
  log.length = 0;
  t0 = Date.now();
  await p.locator(`a[href$="/channel/${c}"]`).first().click();
  await p.waitForURL(new RegExp(c));
  log.push(`  +${Date.now() - t0}ms url`);
  await p.waitForFunction(() => !document.querySelector('[aria-label="Loading messages"]') && document.querySelector(".ql-editor"));
  log.push(`  +${Date.now() - t0}ms READY`);
  console.log(c + "\n" + log.join("\n"));
  await p.waitForTimeout(800);
}
await browser.close();
