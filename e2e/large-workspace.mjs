// The web app in a workspace of a thousand people: only the rows in view are
// in the page, and scrolling, search and keyboard navigation still reach
// everyone. Uses the load-test workspace:
//   node e2e/load/realtime-load.mjs setup --users 1000
//   node e2e/large-workspace.mjs
import { chromium } from "@playwright/test";

const BASE = process.env.BASE_URL ?? "http://localhost:4100";
const results = [];
const check = (name, ok, note = "") => {
  results.push(!!ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${results.length}. ${name}${note !== "" ? ` (${note})` : ""}`);
};
const post = (path, body, cookie) =>
  fetch(`${BASE}/api${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
const signIn = async (n) => (await post("/auth/signin", { email: `load-${String(n).padStart(5, "0")}@load.openping.test`, password: "demo1234" })).headers.get("set-cookie").split(";")[0];
const WS = { workspaceId: "ws_load" };

const cookie = await signIn(1);
const browser = await chromium.launch();
const context = await browser.newContext();
const [name, value] = cookie.split(/=(.*)/s);
await context.addCookies([{ name, value, url: BASE }]);
const page = await context.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
await page.goto(`${BASE}/workspace/ws_load/channel/lc_001`);
const dms = page.locator('[data-sidebar-section="Direct Messages"]');
await dms.getByText("Load User 10", { exact: true }).waitFor();
await page.waitForTimeout(1500);
const rows = () => dms.locator("a[data-nav]").count();
const total = (await (await post("/rpc/members.get", WS, cookie)).json()).length;
check("the sidebar draws the people in view", (await rows()) < 80, `${await rows()} of ${total}`);

const seen = async (text) => {
  const box = await dms.getByText(text, { exact: true }).boundingBox().catch(() => null);
  return !!box && box.y > 0 && box.y < 720;
};
const scroller = page.locator(".os-scroll").first();
/** Rows in view, and whether they reach the bottom of the window. */
const view = () =>
  dms.locator("a[data-nav]").evaluateAll((as) => {
    const ys = as.map((a) => a.getBoundingClientRect()).filter((b) => b.bottom > 60 && b.top < innerHeight).map((b) => b.top).sort((a, b) => a - b);
    return { n: ys.length, full: ys.at(-1) + 28 >= innerHeight - 1 && ys.every((y, i) => !i || y - ys[i - 1] < 29) };
  });
const filled = async (name) => {
  const v = await view();
  check(name, v.full, `${v.n} rows in view`);
};
await scroller.evaluate((e) => (e.scrollTop = e.scrollHeight / 2));
await page.waitForTimeout(200);
await filled("half-way down is filled");
await scroller.evaluate((e) => (e.scrollTop = e.scrollHeight));
await page.waitForTimeout(200);
check("the last person is at the end", await seen("Load User 999"));

// folding a section above moves the list without a scroll event
await scroller.evaluate((e) => (e.scrollTop = 0));
await page.locator('[data-sidebar-section="Channels"] button').first().click();
await page.waitForTimeout(200);
await filled("no gap after folding a section");
await page.locator('[data-sidebar-section="Channels"] button').first().click();

// Alt+arrows
const at = () => page.evaluate(() => location.pathname);
await dms.getByText("Load User 10", { exact: true }).click();
await page.waitForURL(/member/);
const path = [];
for (let i = 0; i < 3; i++) {
  const before = await at();
  await page.keyboard.press("Alt+ArrowDown");
  await page.waitForFunction((b) => location.pathname !== b, before);
  await page.waitForTimeout(150);
  path.push(await dms.locator(`a[href="${await at()}"]`).innerText());
}
check("Alt+Down goes to the next person each time", path.map((x) => x.split("\n").pop()).join() === "Load User 100,Load User 1000,Load User 101", path.map((x) => x.split("\n").pop()).join());
const other = await signIn(2);
const mine = (await (await post("/rpc/members.current", WS, cookie)).json())._id;
const conversationId = await (await post("/rpc/conversations.createOrGet", { ...WS, memberId: mine }, other)).json();
const conv = conversationId._id ?? conversationId;
await post("/rpc/messages.create", { ...WS, conversationId: conv, body: JSON.stringify({ ops: [{ insert: "ping\n" }] }) }, other);
await dms.locator("a[data-unread]", { hasText: "Load User 2" }).waitFor({ state: "attached", timeout: 5000 });
check("an unread person out of view stays reachable", !(await seen("Load User 2")));
let reached = false;
for (let i = 0; i < 25 && !reached; i++) {
  await page.keyboard.press("Alt+Shift+ArrowDown");
  await page.waitForTimeout(250);
  reached = /lm_00002$/.test(await at());
}
check("Alt+Shift+Down gets there", reached);

await page.keyboard.press("Control+k");
await page.locator("[cmdk-input]").waitFor();
check("search opens with a short list", (await page.locator("[cmdk-item]").count()) < 120, `${await page.locator("[cmdk-item]").count()} rows`);
await page.locator("[cmdk-input]").fill("Load User 777");
await page.locator("[cmdk-item]", { hasText: /^Load User 777$/ }).click();
await page.waitForURL(/lm_00777/);
check("and finds anyone", true);

await page.goto(`${BASE}/workspace/ws_load/people`);
await page.getByPlaceholder("Search for people").waitFor();
await page.waitForTimeout(800);
const cards = page.locator('a[href*="/member/"]:has(.h-40)');
const first = await cards.count();
for (let i = 0; i < 40 && (await cards.count()) < total; i++) {
  await cards.last().scrollIntoViewIfNeeded();
  await page.waitForTimeout(60);
}
check("People grows to everyone while scrolling", first < 200 && (await cards.count()) === total, `${first}, then ${await cards.count()}`);
await page.goto(`${BASE}/workspace/ws_load/channel/lc_001`);
await page.getByTitle("View all members of this channel").click();
await page.getByPlaceholder("Find members").fill("Load User 888");
await page.locator("[role=dialog]").getByText("Load User 888", { exact: true }).waitFor({ timeout: 5000 });
check("channel members can be searched", true);
check("no page errors", !errors.length, errors[0] ?? "");
await browser.close();
console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
