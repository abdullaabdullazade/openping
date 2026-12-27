// An installation made with deploy/ works: accounts, live messages, files and a
// call, all through its own address. Creates accounts and a workspace there.
// Run: BASE_URL=https://192.168.1.10 node e2e/installed.mjs
import { chromium } from "@playwright/test";

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"; // its own certificate
const BASE = process.env.BASE_URL;
const results = [];
const check = (name, ok, note = "") => {
  results.push(!!ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${results.length}. ${name}${note !== "" ? ` (${note})` : ""}`);
};
const run = Date.now().toString(36);
const post = async (path, body, cookie) => {
  const r = await fetch(`${BASE}/api${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
  const session = r.headers.get("set-cookie");
  return { status: r.status, session, cookie: session?.split(";")[0], data: await r.json().catch(() => null) };
};
check("no demo accounts", (await post("/auth/signin", { email: "demo@openping.local", password: "demo1234" })).status === 400);
const [one, two] = [
  await post("/auth/signup", { email: `one-${run}@example.test`, name: "One", password: "a long password" }),
  await post("/auth/signup", { email: `two-${run}@example.test`, name: "Two", password: "a long password" }),
];
check("people can sign up, with a cookie for https only", one.cookie && two.cookie && /Secure/i.test(one.session));
const ws = (await post("/rpc/workspaces.create", { name: `Test ${run}` }, one.cookie)).data;
const workspaceId = ws?._id ?? ws;
const { joinCode } = (await post("/rpc/workspaces.getById", { id: workspaceId, workspaceId }, one.cookie)).data;
const joined = await post("/rpc/workspaces.join", { workspaceId, joinCode }, two.cookie);
check("and join a workspace", joined.status === 200, joined.status === 200 ? "" : JSON.stringify(joined.data));
const channel = (await post("/rpc/channels.get", { workspaceId }, two.cookie)).data[0]._id;
check("metrics are not public", (await fetch(`${BASE}/api/metrics`)).status === 404);

const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] });
const open = async (cookie) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, permissions: ["microphone", "camera"] });
  const [name, value] = [cookie.slice(0, cookie.indexOf("=")), cookie.slice(cookie.indexOf("=") + 1)];
  await context.addCookies([{ name, value, url: BASE, secure: true }]);
  await context.addInitScript(() => {
    window.peers = [];
    const Native = window.RTCPeerConnection;
    window.RTCPeerConnection = class extends Native {
      constructor(...a) {
        super(...a);
        window.peers.push(this);
      }
    };
  });
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  page.on("console", (m) => m.type() === "error" && console.log("      console:", m.text().slice(0, 200)));
  await page.goto(`${BASE}/workspace/${workspaceId}/channel/${channel}`);
  await page.locator(".ql-editor").first().waitFor();
  await page.waitForTimeout(1500);
  return page;
};
const [a, b] = [await open(one.cookie), await open(two.cookie)];
const t = Date.now();
await post("/rpc/messages.create", { workspaceId, channelId: channel, body: JSON.stringify({ ops: [{ insert: `hello ${run}\n` }] }) }, one.cookie);
check("a message arrives live", await b.getByText(`hello ${run}`).first().waitFor({ timeout: 4000 }).then(() => true, () => false), `${Date.now() - t} ms`);
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const up = await fetch(`${BASE}/api/upload?name=dot.png`, { method: "POST", headers: { Cookie: one.cookie, "Content-Type": "image/png" }, body: png });
const file = (await up.json()).storageId;
const back = await fetch(`${BASE}/api/files/${file}`, { headers: { Cookie: one.cookie } });
check("a file goes up and comes back", back.status === 200 && (await back.arrayBuffer()).byteLength === png.length);

await a.getByRole("button", { name: "Huddle", exact: true }).click();
await a.waitForURL(/huddle$/);
await b.getByRole("alertdialog").getByRole("button", { name: "Join" }).click();
await b.waitForURL(/huddle$/);
await a.getByRole("button", { name: "Turn on video" }).click();
const how = await b.evaluate(async () => {
  for (let i = 0; i < 40; i++) {
    for (const p of window.peers) {
      const stats = [...(await p.getStats()).values()];
      const got = (kind) => stats.find((s) => s.type === "inbound-rtp" && s.kind === kind)?.bytesReceived ?? 0;
      const pair = stats.find((s) => s.type === "candidate-pair" && s.nominated && s.state === "succeeded");
      const to = stats.find((s) => s.id === pair?.remoteCandidateId);
      if (got("audio") > 0 && got("video") > 0 && to) return `${to.protocol} ${to.address}:${to.port}`;
    }
    await new Promise((ok) => setTimeout(ok, 500));
  }
  return null;
});
check("voice and video arrive in a call", !!how, how ?? "");
await browser.close();
console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
