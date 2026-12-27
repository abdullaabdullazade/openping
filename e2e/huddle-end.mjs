// "End for all" and the workspace switch for huddles, in real browsers with
// LiveKit. Needs the web app, the server and LiveKit; use a throwaway database.
// Run: node e2e/huddle-end.mjs [screenshot folder]
import { chromium } from "@playwright/test";

const BASE = process.env.BASE_URL ?? "http://localhost:4100";
const shots = process.argv[2];
const WS = { workspaceId: "ws_main" };
const results = [];
const check = (name, ok, note = "") => {
  results.push(!!ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${results.length}. ${name}${note !== "" ? ` (${note})` : ""}`);
};
const post = async (path, body, cookie) => {
  const r = await fetch(`${BASE}/api${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
  return { status: r.status, cookie: r.headers.get("set-cookie")?.split(";")[0], data: await r.json().catch(() => null) };
};
const signIn = async (name) => (await post("/auth/signin", { email: `${name}@openping.local`, password: "demo1234" })).cookie;
const [demo, aysel, rauf] = [await signIn("demo"), await signIn("aysel"), await signIn("rauf")];
const rpc = (name, args, cookie) => post(`/rpc/${name}`, { ...WS, ...args }, cookie);
const join = (cookie, to = { channelId: "c_0" }) => rpc("huddles.join", to, cookie);
const current = async (cookie) => (await rpc("huddles.current", {}, cookie)).data;
const end = (huddleId, cookie) => rpc("huddles.end", { huddleId }, cookie);

await rpc("admin.setHuddles", { audio: true, video: true }, demo); // whatever an earlier run left
// ---- who may end it (aysel starts, rauf joins, demo is an admin)
const first = (await join(aysel)).data;
check("someone outside can't end it, not even an admin", (await end(first, demo)).status === 403);
await join(rauf);
check("the starter can, a participant can't", (await current(aysel)).canEnd && !(await current(rauf)).canEnd && (await end(first, rauf)).status === 403);
await rpc("huddles.leave", {}, aysel);
check("once the starter leaves, the next one can", (await current(rauf)).canEnd);
check("ending twice is fine", (await end(first, rauf)).status === 200 && (await end(first, rauf)).status === 200 && (await current(rauf)) === null);
check("members can't turn huddles off", (await rpc("admin.setHuddles", { audio: false, video: false }, rauf)).status === 403);

// ---- two people in a real call
const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] });
const open = async (cookie) => {
  const context = await browser.newContext({ permissions: ["microphone", "camera"] });
  await context.addCookies([{ name: cookie.split("=")[0], value: cookie.slice(cookie.indexOf("=") + 1), url: BASE }]);
  // keep the connections, to see that they really close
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
  page.on("crash", () => console.log("the browser page crashed"));
  await page.goto(`${BASE}/workspace/ws_main/channel/c_0`);
  return page;
};
const connected = (page) => page.waitForFunction(() => window.peers.some((p) => p.connectionState === "connected"), null, { timeout: 20000 });
const closed = (page) => page.waitForFunction(() => window.peers.every((p) => p.connectionState === "closed"), null, { timeout: 8000 }).then(() => true, () => false);
const gone = (locator) => locator.waitFor({ state: "detached", timeout: 8000 }).then(() => true, () => false);
const button = (page) => page.getByRole("button", { name: /^(Huddle|Join · \d+|In huddle)$/ });
const call = async (a, b) => {
  await button(b).waitFor();
  await b.waitForTimeout(1500); // its socket is open: it will ring
  await button(a).click();
  await a.waitForURL(/huddle$/);
  await connected(a);
  // it rings: answer from the card
  await b.getByRole("alertdialog").getByRole("button", { name: "Join" }).click();
  await b.waitForURL(/huddle$/);
  await connected(b);
};

const [a, b] = [await open(aysel), await open(rauf)];
await call(a, b);
const endButton = a.getByRole("button", { name: "End for all" });
await endButton.waitFor();
check("only the starter sees the button", (await b.getByRole("button", { name: "End for all" }).count()) === 0);
if (shots) await a.screenshot({ path: `${shots}/end.png` });
await endButton.click();
await a.getByText("End huddle for everyone?").waitFor();
await a.waitForTimeout(2500); // the call's clock redraws the page every second
await a.getByRole("button", { name: "Confirm" }).click();
check("it hangs up for both", (await closed(a)) && (await closed(b)));
check("and tells the other one", await b.getByText("The huddle has ended").waitFor({ timeout: 5000 }).then(() => true, () => false));
check("both are back in the channel", (await gone(a.locator("[data-huddle-view]"))) && (await gone(b.locator("[data-huddle-view]"))));

// ---- the workspace switch
await Promise.all([a, b].map((p) => p.goto(`${BASE}/workspace/ws_main/channel/c_0`)));
await call(a, b);
const admin = await open(demo);
await admin.goto(`${BASE}/workspace/ws_main/admin`);
await admin.getByRole("button", { name: "Authentication" }).click();
const toggle = (name) => admin.getByRole("switch", { name: `${name} in huddles` });
const until = (page, fn, arg) => page.waitForFunction(fn, arg, { timeout: 8000 }).then(() => true, () => false);
// what a page sends right now, by kind
const sending = (page, kind, on) =>
  until(page, ([k, want]) => window.peers.some((p) => p.connectionState === "connected" && p.getSenders().some((s) => s.track?.kind === k && s.track.readyState === "live")) === want, [kind, on]);

await a.getByRole("button", { name: "Turn on video" }).click();
check("before: microphone and camera are on", (await sending(a, "audio", true)) && (await sending(a, "video", true)) && (await b.locator("[data-huddle-person] video").first().waitFor({ timeout: 8000 }).then(() => true, () => false)));
await toggle("Camera").click();
check("camera off: it stops in the call in progress, the voice stays", (await sending(a, "video", false)) && (await gone(b.locator("[data-huddle-person] video"))) && (await sending(a, "audio", true)));
check("and can't be turned on", await a.locator('button[aria-label="Turn on video"]:disabled').waitFor({ timeout: 8000 }).then(() => true, () => false));
if (shots) await a.screenshot({ path: `${shots}/camera-off.png` });
// LiveKit itself must refuse, whatever the app does
const grants = JSON.parse(atob((await rpc("huddles.token", {}, aysel)).data.token.split(".")[1])).video.canPublishSources;
check("the call server's pass has no camera either", !grants.includes("camera") && grants.includes("microphone"));
await toggle("Camera").click();
await until(admin, () => document.querySelector('[aria-label="Camera in huddles"]').getAttribute("aria-checked") === "true");
await toggle("Microphone").click();
check("microphone off: silent in the call in progress, which goes on", (await sending(a, "audio", false)) && (await sending(b, "audio", false)) && !!(await current(aysel)));
await a.getByRole("button", { name: "Turn on video" }).click();
check("the camera works without it", await sending(a, "video", true));
await toggle("Camera").click();
await admin.getByRole("button", { name: "Confirm" }).click();
await admin.getByText("Huddles turned off").waitFor();
if (shots) await admin.screenshot({ path: `${shots}/switch.png` });
check("both off ends the calls", (await closed(a)) && (await closed(b)));
await Promise.all([a, b].map((p) => gone(p.locator("[data-huddle-view]")))); // each goes back by itself
await Promise.all([a, b].map((p) => p.goto(`${BASE}/workspace/ws_main/channel/c_0`)));
await a.locator(".ql-editor").first().waitFor();
check("the huddle button is gone", (await gone(button(a))) && (await gone(button(b))));
check("nobody can call, admins included", (await join(aysel)).status === 400 && (await join(demo)).status === 400);
await toggle("Microphone").click();
check("turning one on brings the button back without a reload", await button(a).waitFor({ timeout: 8000 }).then(() => true, () => false));
await toggle("Camera").click();
await until(admin, () => document.querySelector('[aria-label="Camera in huddles"]').getAttribute("aria-checked") === "true");
await call(a, b);
check("and calls work again", (await sending(a, "audio", true)) && (await sending(b, "audio", true)));
await Promise.all([rpc("huddles.leave", {}, aysel), rpc("huddles.leave", {}, rauf)]);
const log = JSON.stringify((await rpc("admin.auditLog", { limit: 100 }, demo)).data);
check("both are in the audit log", log.includes("huddles.end") && log.includes("admin.setHuddles"));
await browser.close();
console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
