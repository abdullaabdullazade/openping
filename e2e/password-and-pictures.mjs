// Password reset by an administrator, small versions of pictures, and the
// security headers. Changes passwords: use a throwaway database.
// Needs the server and the web app. Run: node e2e/password-and-pictures.mjs
import { chromium } from "@playwright/test";

const BASE = process.env.BASE_URL ?? "http://localhost:4100";
const WS = { workspaceId: "ws_main" };
const results = [];
const check = (name, ok, note = "") => {
  results.push(!!ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${results.length}. ${name}${note !== "" ? ` (${note})` : ""}`);
};
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const post = async (path, body, cookie) => {
  const r = await fetch(`${BASE}/api${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
  return { status: r.status, cookie: r.headers.get("set-cookie")?.split(";")[0], data: await r.json().catch(() => null) };
};
const signIn = (name, password = "demo1234", newPassword) => post("/auth/signin", { email: `${name}@openping.local`, password, newPassword });

const demo = (await signIn("demo")).cookie;
const rauf = (await signIn("rauf")).cookie;
const members = (await post("/rpc/members.get", WS, demo)).data;
const idOf = (name) => members.find((m) => m.user.email === `${name}@openping.local`)._id;
const reset = (name, cookie) => post("/rpc/admin.resetPassword", { ...WS, memberId: idOf(name) }, cookie);

check("members can't reset passwords", (await post("/rpc/members.current", WS, rauf)).data?._id === idOf("rauf") && (await reset("aysel", rauf)).status === 403);
const temp = (await reset("rauf", demo)).data.password;
check("an admin gets a temporary password", /^[a-z2-9]{5}(-[a-z2-9]{5}){2}$/.test(temp));
// (a query without a session answers null)
const whoIs = async (cookie) => (await post("/rpc/members.current", WS, cookie)).data?._id ?? null;
check("it ends the person's sessions", (await whoIs(rauf)) === null);
check("the old password stops working", (await signIn("rauf")).status === 400);
const asked = await signIn("rauf", temp);
check("the temporary one only leads to choosing a new one", asked.data.newPasswordRequired && !asked.cookie);
check("a short or the same password is refused", (await signIn("rauf", temp, "short")).status === 400 && (await signIn("rauf", temp, temp)).status === 400);
await sleep(1100);
const chosen = await signIn("rauf", temp, "my own password");
check("choosing one signs in", (await whoIs(chosen.cookie)) === idOf("rauf"));
check("the temporary password works once", (await signIn("rauf", temp, "another password")).status === 400 && !!(await signIn("rauf", "my own password")).cookie);
const log = JSON.stringify((await post("/rpc/admin.auditLog", { ...WS, limit: 100 }, demo)).data);
check("the reset is in the audit log, the password isn't", log.includes("admin.resetPassword") && !log.includes(temp));

const own = await post("/rpc/workspaces.create", { name: "Rauf's own" }, chosen.cookie);
check("not for someone who is also in a workspace the admin doesn't run", own.status === 200 && (await reset("rauf", demo)).status === 403);

// ---- in the browser
const browser = await chromium.launch();
const errors = [];
const open = async (cookie) => {
  const context = await browser.newContext({ permissions: ["clipboard-read", "clipboard-write"] });
  if (cookie) await context.addCookies([{ name: cookie.split("=")[0], value: cookie.slice(cookie.indexOf("=") + 1), url: BASE }]);
  const page = await context.newPage();
  page.on("console", (m) => /Content Security Policy|violates/i.test(m.text()) && errors.push(m.text()));
  return page;
};
const admin = await open(demo);
await admin.goto(`${BASE}/workspace/ws_main/admin`);
await admin.getByRole("button", { name: /^Members$/ }).or(admin.getByRole("tab", { name: "Members" })).first().click().catch(() => {});
await admin.getByRole("button", { name: /Reset password of Nigar/ }).click();
await admin.getByRole("button", { name: /^(Confirm|Continue|OK|Yes)/ }).click();
const shown = await admin.locator("[data-temporary-password]").innerText();
if (process.argv[2]) await admin.screenshot({ path: `${process.argv[2]}/reset.png` });
const page = await open();
await page.goto(`${BASE}/auth`);
await page.fill('input[type="email"]', "nigar@openping.local");
await page.fill('input[type="password"]', shown);
await page.keyboard.press("Enter");
await page.getByLabel("New password").fill("nigar's password");
if (process.argv[2]) await page.screenshot({ path: `${process.argv[2]}/new-password.png` });
await sleep(1100);
await page.getByRole("button", { name: "Save and sign in" }).click();
await page.waitForURL(/workspace/);
check("the whole way through the app", true);

// ---- pictures: a photo-like JPEG, 3000 pixels wide
const photo = Buffer.from(
  await admin.evaluate(async () => {
    const c = new OffscreenCanvas(3000, 2000);
    const g = c.getContext("2d");
    for (let i = 0; i < 40000; i++) {
      g.fillStyle = `hsl(${(i * 47) % 360} 60% ${30 + (i % 50)}%)`;
      g.fillRect((i * 7919) % 3000, (i * 104729) % 2000, 60, 40);
    }
    const bytes = new Uint8Array(await (await c.convertToBlob({ type: "image/jpeg", quality: 0.92 })).arrayBuffer());
    let s = "";
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s);
  }),
  "base64"
);
const up = await fetch(`${BASE}/api/upload?name=photo.jpg`, { method: "POST", headers: { Cookie: demo, "Content-Type": "image/jpeg" }, body: photo });
const { storageId } = await up.json();
const get = async (query, cookie = demo) => {
  const t = Date.now();
  const r = await fetch(`${BASE}/api/files/${storageId}${query}`, { headers: { Cookie: cookie } });
  return { status: r.status, type: r.headers.get("content-type"), size: (await r.arrayBuffer()).byteLength, ms: Date.now() - t };
};
const full = await get("");
const small = await get("?w=720");
const again = await get("?w=720");
const avatar = await get("?w=128");
check("a picture has small versions", small.type === "image/jpeg" && small.size * 5 < full.size && avatar.size < small.size, `${full.size >> 10} KB; 720: ${small.size >> 10} KB in ${small.ms} ms, then ${again.ms} ms; 128: ${avatar.size >> 10} KB`);
check("only the widths we use", (await get("?w=9999")).size === full.size);
check("with the same access rule", (await get("?w=720", chosen.cookie)).status === 404);
await post("/rpc/messages.create", { ...WS, channelId: "c_0", body: JSON.stringify({ ops: [{ insert: "photo\n" }] }), image: storageId }, demo);
const loaded = [];
admin.on("request", (r) => r.url().includes(storageId) && loaded.push(r.url().split(storageId)[1]));
await admin.goto(`${BASE}/workspace/ws_main/channel/c_0`);
const img = admin.locator(`img[src*="${storageId}"]`).first();
await img.waitFor();
await sleep(500);
const seen = await img.evaluate((e) => e.naturalWidth);
const before = loaded.join();
await img.click();
await admin.locator(`[role=dialog] img[src$="${storageId}"]`).waitFor();
check("the chat loads the small one, a click the original", before === "?w=720" && seen === 720 && loaded.includes(""), `${before}, ${seen} px`);

const headers = (await fetch(`${BASE}/auth`)).headers;
check("pages can't be framed", headers.get("x-frame-options") === "DENY" && headers.get("content-security-policy")?.includes("frame-ancestors 'none'"));
check("nothing the app does is blocked by the policy", !errors.length, errors[0]?.slice(0, 200) ?? "");
await browser.close();
console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
