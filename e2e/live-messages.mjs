// A channel that stays open: new messages arrive over the WebSocket without
// fetching the list again, and what was read there reaches the server a few
// seconds later, or at once on reload and sign-out.
// Needs the server and the web app. Run: node e2e/live-messages.mjs
import { chromium } from "@playwright/test";

const BASE = process.env.BASE_URL ?? "http://localhost:4100";
const WS = { workspaceId: "ws_main" };
const CH = "c_0";
const results = [];
const check = (name, ok, note = "") => {
  results.push(!!ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${results.length}. ${name}${note ? ` (${note})` : ""}`);
};
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const post = (path, body, cookie) =>
  fetch(`${BASE}/api${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
const session = async (name) => {
  const r = await post("/auth/signin", { email: `${name}@openping.local`, password: "demo1234" });
  return r.headers.get("set-cookie").split(";")[0];
};
const aysel = await session("aysel");
const demo = await session("demo");
const say = (t) => post("/rpc/messages.create", { ...WS, channelId: CH, body: JSON.stringify({ ops: [{ insert: `${t}\n` }] }) }, aysel);
/** unread messages in the channel, as the server counts them for demo */
const unread = async () => {
  const r = await (await post("/rpc/unread.get", WS, demo)).json();
  return r[CH]?.unread ?? 0;
};

const browser = await chromium.launch();
const page = await browser.newPage();
const calls = [];
page.on("request", (r) => r.url().includes("/api/rpc/") && calls.push(r.url().split("/rpc/")[1]));
const refused = [];
page.on("response", (r) => r.status() === 401 && refused.push(r.url()));
await page.goto(`${BASE}/auth`);
await page.fill('input[type="email"]', "demo@openping.local");
await page.fill('input[type="password"]', "demo1234");
await page.keyboard.press("Enter");
await page.waitForURL(/workspace/);
await page.goto(`${BASE}/workspace/ws_main/channel/${CH}`);
await page.waitForSelector(".ql-editor");
await sleep(4000);

const tag = Date.now().toString(36);
calls.length = 0;
for (let i = 1; i <= 25; i++) await say(`${tag}-${i}`);
await page.getByText(`${tag}-25`, { exact: true }).first().waitFor({ timeout: 5000 });
await sleep(800);
const count = (n) => calls.filter((c) => c === n).length;
check("25 messages show without fetching the list each time", count("messages.get") <= 2, `messages.get: ${count("messages.get")}`);
check("the server isn't told about each one", count("unread.markRead") <= 1, `unread.markRead: ${count("unread.markRead")}`);
const shown = await page.evaluate((t) => [...document.body.innerText.matchAll(new RegExp(`${t}-(\\d+)`, "g"))].map((m) => +m[1]), tag);
check("in order, once each", shown.length > 5 && shown.every((n, i) => !i || n === shown[i - 1] + 1), `${shown[0]}..${shown.at(-1)}`);
await sleep(10_500);
check("then it hears they were read", (await unread()) === 0, `unread: ${await unread()}`);

await say(`${tag}-reload`);
await page.getByText(`${tag}-reload`, { exact: true }).first().waitFor();
await page.goto("about:blank");
await sleep(700);
check("closing the page right after reading keeps it read", (await unread()) === 0, `unread: ${await unread()}`);

await page.goto(`${BASE}/workspace/ws_main/channel/${CH}`);
await page.waitForSelector(".ql-editor");
await sleep(4000);
await say(`${tag}-bye`);
await page.getByText(`${tag}-bye`, { exact: true }).first().waitFor();
refused.length = 0;
await page.getByRole("button", { name: "Account menu" }).click();
await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
await page.waitForURL(/auth/);
await sleep(700);
check("so does signing out", (await unread()) === 0 && !refused.some((u) => u.includes("markRead")), `unread: ${await unread()}`);

await browser.close();
await say(`${tag}-unseen`);
check("a message nobody looked at counts as unread", (await unread()) === 1, `unread: ${await unread()}`);
console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
