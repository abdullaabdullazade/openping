// End-to-end check of OpenPing with two real users (Demo + Aysel).
// Needs: npm run infra, npm run server, npm run dev.
// Run:   node e2e/slack-parity.mjs [screenshotDir]

import { chromium } from "@playwright/test";
import { deflateSync } from "node:zlib";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHmac } from "node:crypto";
import { execSync } from "node:child_process";

const BASE = process.env.BASE_URL ?? "http://localhost:4100";
const OUT = process.argv[2] ?? join(tmpdir(), "openping-e2e");
mkdirSync(OUT, { recursive: true });
const RUN = Date.now().toString(36);
// while a workspace requires 2FA, people without it are refused (403) by design
let allow403 = false;

// an earlier run that stopped half-way may have left 2FA on for the test
// accounts (then plain sign-in can't work): reset it in the dev database
try {
  execSync(
    `docker exec openping-postgres-1 psql -U openping -d openping -c "UPDATE users SET totp_secret = NULL, totp_pending = NULL, totp_last_step = NULL, mfa_recovery = '{}', mfa_failures = 0, mfa_locked_until = NULL WHERE email LIKE '%@openping.local'; UPDATE workspaces SET require_mfa = false; UPDATE channels SET posting = 'everyone', thread_replies = true; UPDATE workspaces SET retention_days = NULL, dm_retention_days = NULL; UPDATE legal_holds SET released_at = 0 WHERE released_at IS NULL; UPDATE workspaces SET default_classification_id = NULL, session_hours = NULL, ip_allowlist = '{}'; DELETE FROM channels WHERE name ~ '-m[a-z0-9]{7}$'; DELETE FROM members WHERE user_id IN (SELECT id FROM users WHERE email ~ '^(guest|invitee)-');"`,
    { stdio: "ignore" }
  );
} catch {
  /* no docker here: fine if nothing was left over */
}

// one value from the dev database (test fixtures only)
const sqlValue = (q) =>
  execSync(`docker exec openping-postgres-1 psql -U openping -d openping -tAc "${q}"`).toString().trim();

// TOTP (RFC 6238) like an authenticator app; `ahead` = steps into the future
function totp(secretB32, ahead = 0) {
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const ch of secretB32.replace(/\s|=/g, "").toUpperCase()) bits += A.indexOf(ch).toString(2).padStart(5, "0");
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const step = Math.floor(Date.now() / 1000 / 30) + ahead;
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = createHmac("sha1", key).update(msg).digest();
  const o = h[19] & 0xf;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1_000_000).padStart(6, "0");
}
let expected400 = 0;
const results = [];
const errors = [];

let pages = [];
async function step(name, fn) {
  let ok = false;
  let err = "";
  try {
    ok = (await fn()) !== false;
  } catch (e) {
    const lines = String(e.message).split("\n");
    err = [lines[0], lines.find((l) => l.includes("waiting for"))].filter(Boolean).join(" | ");
  }
  results.push([ok, name]);
  console.log(`${ok ? "PASS" : "FAIL"}  ${results.length}. ${name}${err ? `\n      ${err}` : ""}`);
  if (!ok) {
    for (const [i, p] of pages.entries())
      await p.screenshot({ path: join(OUT, `fail-${results.length}-${i ? "aysel" : "demo"}.png`) }).catch(() => {});
  }
}
const until = async (fn, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await Promise.resolve().then(fn).catch(() => false)) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
};

function png() {
  // 8x8 green PNG
  const n = 8, raw = Buffer.alloc(n * (n * 3 + 1));
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) raw.set([43, 172, 118], y * (n * 3 + 1) + 1 + x * 3);
  const t = new Int32Array(256).map((_, k) => { let c = k; for (let i = 0; i < 8; i++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
  const crc = (b) => { let c = -1; for (const x of b) c = t[(c ^ x) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; };
  const chunk = (ty, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(ty), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const h = Buffer.alloc(13); h.writeUInt32BE(n, 0); h.writeUInt32BE(n, 4); h[8] = 8; h[9] = 2;
  const file = join(OUT, "test.png");
  writeFileSync(file, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", h), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]));
  return file;
}

const browser = await chromium.launch({
  args: [
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
    "--autoplay-policy=no-user-gesture-required",
    // huddle screen share: pick the screen without a picker
    "--auto-select-desktop-capture-source=Entire screen",
    "--enable-usermedia-screen-capturing",
  ],
});

async function newUser(label) {
  const ctx = await browser.newContext({ viewport: { width: 1360, height: 820 }, permissions: ["microphone", "camera"] });
  // count notification sounds (WebAudio oscillators started)
  await ctx.addInitScript(() => {
    window.__sounds = 0;
    const start = OscillatorNode.prototype.start;
    OscillatorNode.prototype.start = function (...a) {
      window.__sounds++;
      return start.apply(this, a);
    };
  });
  const p = await ctx.newPage();
  p.on("pageerror", (e) => {
    const where = (e.stack ?? "").split("\n").slice(1, 3).join(" | ");
    errors.push(`${label}: ${e.message} @ ${p.url()} :: ${where}`);
  });
  p.on("console", (m) => m.type() === "error" && !m.text().startsWith("Failed to load resource") && errors.push(`${label}: ${m.text().slice(0, 200)}`));
  // (the wrong-password step causes one expected 400 on /api/auth/signin;
  // steps that check a refusal bump expected400 first)
  p.on("response", (r) => r.status() >= 400 && !r.url().endsWith("/api/auth/signin") && !(r.status() === 400 && expected400 > 0 && expected400--) && !(r.status() === 403 && allow403) && errors.push(`${label}: HTTP ${r.status()} ${r.request().method()} ${r.url().replace(BASE, "")}`));
  return p;
}
async function login(p, email, password = "demo1234") {
  await p.goto(`${BASE}/auth`);
  await p.getByLabel("Email").fill(email);
  await p.getByLabel("Password", { exact: true }).fill(password);
  await p.getByRole("button", { name: "Sign In With Email" }).click();
}
// admin console: sections in the left-hand navigation
const adminNav = (p, name) => p.getByRole("navigation", { name: "Admin sections" }).getByRole("button", { name, exact: true });
const composer = (p) => p.locator('.ql-editor[data-placeholder^="Message"]');
async function send(p, text) {
  const c = composer(p);
  await c.click();
  await c.pressSequentially(text, { delay: 5 });
  await p.keyboard.press("Enter");
}
// message rows (sonner toasts also carry .group and the same text: skip them)
const msg = (p, text) => p.locator("[data-message-row]", { hasText: text }).last();
// a button of a message's hover bar (the bar mounts on pointer enter/move)
async function barButton(p, row, name) {
  const b = row.getByRole("button", { name });
  // the list may still be settling (scroll to bottom, images): keep moving onto the row
  for (let i = 0; i < 30 && !(await b.isVisible()); i++) {
    await row.scrollIntoViewIfNeeded().catch(() => {});
    const box = await row.boundingBox();
    if (box) await p.mouse.move(box.x + 200 + (i % 5) * 9, box.y + Math.min(14, box.height / 2), { steps: 3 });
    await p.waitForTimeout(200);
  }
  return b;
}
// open a menu and click `name`, re-opening while async state (prefs) loads
async function menuPick(p, trigger, name) {
  for (let i = 0; i < 12; i++) {
    await trigger.click();
    const item = p.getByRole("menuitem", { name, exact: true });
    if (await until(() => item.isVisible(), 600)) return item.click();
    await p.keyboard.press("Escape");
    await p.waitForTimeout(300);
  }
  throw new Error(`menu item not found: ${name}`);
}
const rpcIn = (p, fn, args) =>
  p.evaluate(
    ([fn, args]) =>
      fetch(`/api/rpc/${fn}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(args) }).then((r) => r.json()),
    [fn, args]
  );
// Slack's "⋮ More actions" menu on a message
async function moreAction(p, text, item) {
  await (await barButton(p, msg(p, text), "More actions")).click();
  await p.getByRole("menuitem", { name: item }).click();
}
function pdf() {
  const file = join(OUT, "Hesabat.pdf");
  writeFileSync(file, ["%PDF-1.4", "1 0 obj<<>>endobj", "trailer<<>>", "%%EOF", ""].join(String.fromCharCode(10)));
  return file;
}
const bold = (loc) => loc.evaluate((el) => getComputedStyle(el).fontWeight >= 700);

const A = await newUser("demo");
const B = await newUser("aysel");
pages = [A, B];
const ws = `${BASE}/workspace/ws_main`;

await step("Wrong password is rejected", async () => {
  await login(A, "demo@openping.local", "wrong-password");
  return until(() => A.getByText("Invalid email or password").isVisible());
});

await step("Sign in → lands in a channel", async () => {
  await login(A, "demo@openping.local");
  await A.waitForURL(/\/channel\//, { timeout: 30000 });
  return true;
});

const mention = `@Demo baxa bilərsən? ${RUN}`;
await step("Mention in another channel → bold + red badge in sidebar", async () => {
  await login(B, "aysel@openping.local");
  await B.waitForURL(/\/channel\//, { timeout: 30000 });
  // an interrupted earlier run may have left notifications paused
  for (const p of [A, B]) {
    await rpcIn(p, "dnd.set", { workspaceId: "ws_main", until: null });
    await rpcIn(p, "dnd.setSchedule", { workspaceId: "ws_main", startMin: null, endMin: null, tzOffset: 0 });
  }
  await A.goto(`${ws}/channel/c_0`);
  await B.goto(`${ws}/channel/c_1`);
  await send(B, mention);
  const link = A.locator('a[href$="/channel/c_1"]');
  return until(async () => (await bold(link)) && /\d/.test(await link.innerText()));
});

await step("Opening the channel marks it read", async () => {
  await A.locator('a[href$="/channel/c_1"]').click();
  await A.waitForURL(/c_1/);
  return until(async () => !(await bold(A.locator('a[href$="/channel/c_1"]'))));
});

await step("@mention of me is highlighted yellow", async () =>
  until(() => msg(A, RUN).locator(".os-mention-me", { hasText: "@Demo" }).isVisible())
);

await step("Presence: Aysel is online → green dot for Demo", async () => {
  await A.goto(`${ws}/channel/c_0`);
  await B.goto(`${ws}/channel/c_0`);
  return until(() => A.locator('a[href$="/member/m_aysel"] [title="Active"]').isVisible(), 15000);
});

await step("Typing indicator: Demo sees 'Aysel … is typing'", async () => {
  await composer(B).click();
  await B.keyboard.type("yazıram", { delay: 40 });
  const seen = await until(() => A.getByText("is typing…").isVisible());
  await B.keyboard.press("Control+A");
  await B.keyboard.press("Delete");
  return seen;
});

const live = `Live message ${RUN}`;
await step("Message appears live for the other user", async () => {
  await send(A, live);
  return until(() => B.getByText(live).isVisible());
});

await step("Message in another channel makes it bold for the other user", async () => {
  await A.goto(`${ws}/channel/c_3`);
  await send(A, `Elan ${RUN}`);
  return until(() => bold(B.locator('a[href$="/channel/c_3"]')));
});

await step("DM: badge + toast + notification sound for the receiver", async () => {
  await A.goto(`${ws}/member/m_aysel`);
  await B.locator("body").click(); // a user gesture unlocks audio, like in a real session
  const before = await B.evaluate(() => window.__sounds);
  await send(A, `DM salam ${RUN}`);
  const badge = await until(async () => (await B.locator('a[href$="/member/m_demo"]').innerText()).match(/\d/) !== null);
  const sound = await until(async () => (await B.evaluate(() => window.__sounds)) > before);
  return badge && sound;
});

await step("Sending is instant: composer clears at once, message shows before the server answers", async () => {
  await A.goto(`${ws}/channel/c_0`);
  await composer(A).waitFor();
  // hold the server's answer for 1.5s to see the optimistic row
  await A.route("**/api/rpc/messages.create", async (r) => {
    await new Promise((res) => setTimeout(res, 1500));
    await r.continue().catch(() => {});
  });
  const text = `Ani ${RUN}`;
  const c = composer(A);
  await c.click();
  await c.pressSequentially(text, { delay: 5 });
  await A.keyboard.press("Enter");
  const cleared = await until(async () => ((await c.innerText()).trim() === ""), 400);
  const sending = await until(() => A.locator('[data-pending="sending"]', { hasText: text }).isVisible(), 800);
  const delivered = await until(async () => (await A.locator("[data-pending]").count()) === 0);
  await A.unroute("**/api/rpc/messages.create");
  return cleared && sending && delivered && (await A.getByText(text).count()) === 1;
});

await step("Reaction: add and see it live, then remove", async () => {
  await A.goto(`${ws}/channel/c_0`);
  await B.goto(`${ws}/channel/c_0`);
  await (await barButton(B, msg(B, live), "React with 🙌")).click();
  // reaction chips (the hover toolbar's buttons have aria-labels, chips don't)
  const chip = (p) => msg(p, live).locator("button:not([aria-label])", { hasText: "🙌" });
  const added = await until(() => chip(A).isVisible());
  await chip(B).click(); // toggle off
  const removed = await until(async () => (await chip(A).count()) === 0);
  return added && removed;
});

await step("Thread reply shows '1 reply' on the parent", async () => {
  await (await barButton(B, msg(B, live), "Reply in thread")).click();
  const r = B.locator('.ql-editor[data-placeholder="Reply..."]');
  await r.click();
  await r.pressSequentially(`Thread cavab ${RUN}`);
  await B.keyboard.press("Enter");
  return until(() => msg(A, live).getByText("1 reply").isVisible());
});

const edited = `Edited message ${RUN}`;
await step("Edit own message → other user sees new text + (edited)", async () => {
  await A.keyboard.press("Escape");
  await moreAction(A, live, "Edit message");
  // the inline edit box is the editor that has a "Save" button
  // deepest container holding a "Save" button = the inline edit editor
  const ed = A.locator("div.flex.flex-col")
    .filter({ has: A.getByRole("button", { name: "Save", exact: true }) })
    .last()
    .locator(".ql-editor");
  await ed.click();
  await A.keyboard.press("Control+A");
  await A.keyboard.type(edited);
  await A.getByRole("button", { name: "Save", exact: true }).click();
  // the text shows twice for Aysel (channel + open thread panel), so use .first()
  return until(async () => (await B.getByText(edited).first().isVisible()) && (await msg(B, edited).getByText("(edited)").first().isVisible()));
});

await step("Save for later → listed on Later page", async () => {
  await (await barButton(A, msg(A, edited), "Save for later")).click();
  // a full page load right away would abort the save request
  await until(() => msg(A, edited).getByText("Saved for later").isVisible());
  await A.goto(`${ws}/later`);
  return until(() => A.getByText(edited).isVisible());
});

await step("Search (Ctrl+K) finds the message and opens it", async () => {
  await A.goto(`${ws}/channel/c_0`);
  const input = A.locator("[cmdk-input]");
  await until(async () => {
    if (!(await input.isVisible())) await A.keyboard.press("Control+k");
    return input.isVisible();
  });
  await input.fill(`message ${RUN}`);
  const hit = A.getByRole("option").filter({ hasText: edited });
  if (!(await until(() => hit.first().isVisible()))) return false;
  await hit.first().click();
  return until(async () => A.url().includes("parentMessageId"));
});

await step("Activity lists the @mention", async () => {
  await A.goto(`${ws}/activity`);
  return until(() => A.getByText("Mention in").first().isVisible());
});

await step("Image upload → visible in channel and in Files tab", async () => {
  await A.goto(`${ws}/channel/c_2`);
  await A.locator('input[type="file"]').setInputFiles(png());
  await send(A, `Şəkil ${RUN}`);
  const inChannel = await until(() => msg(A, `Şəkil ${RUN}`).locator("img").first().isVisible());
  await A.getByRole("button", { name: /Files/ }).first().click();
  const inFiles = await until(() => A.locator('img[src^="/api/files/"]').first().isVisible());
  return inChannel && inFiles;
});

await step("Delete own message → gone for the other user", async () => {
  await A.goto(`${ws}/channel/c_0`);
  const doomed = `Silinəcək ${RUN}`;
  await send(A, doomed);
  await until(() => B.getByText(doomed).isVisible());
  await moreAction(A, doomed, /Delete message/);
  await A.getByRole("button", { name: "Confirm" }).click();
  return until(async () => !(await B.getByText(doomed).isVisible()));
});

await step("Mark unread → channel bold again + red 'New' divider", async () => {
  await A.goto(`${ws}/channel/c_1`);
  await moreAction(A, `baxa bilərsən? ${RUN}`, "Mark unread");
  await A.goto(`${ws}/channel/c_0`);
  const isBold = await until(() => bold(A.locator('a[href$="/channel/c_1"]')));
  await A.locator('a[href$="/channel/c_1"]').click();
  const divider = await until(() => A.getByRole("separator", { name: "New messages" }).isVisible());
  return isBold && divider;
});

await step("@ autocomplete inserts a mention", async () => {
  await A.goto(`${ws}/channel/c_0`);
  const c = composer(A);
  await c.click();
  await c.pressSequentially("@Ays", { delay: 20 });
  const opt = A.getByRole("option", { name: /Aysel/ });
  if (!(await until(() => opt.isVisible()))) return false;
  await A.keyboard.press("Enter");
  await c.pressSequentially(`autocomplete ${RUN}`, { delay: 5 });
  await A.keyboard.press("Enter");
  return until(() => msg(B, `autocomplete ${RUN}`).getByText(/@Aysel/).first().isVisible());
});

await step("Status: Demo sets 'In a meeting' → 📅 next to the name for Aysel", async () => {
  await A.getByRole("button", { name: "Account menu" }).click();
  await A.getByText("Update your status").click();
  await A.getByRole("button", { name: /In a meeting/ }).click();
  await B.goto(`${ws}/channel/c_0`);
  // shown next to the name in the DM list and on Demo's messages
  return until(() => B.locator('a[href$="/member/m_demo"]').getByText("📅").isVisible());
});

await step("PDF upload → file card with name + download", async () => {
  await A.goto(`${ws}/channel/c_2`);
  await A.locator('input[type="file"]').setInputFiles(pdf());
  await send(A, `Sənəd ${RUN}`);
  const card = B.locator('a[download="Hesabat.pdf"]');
  await B.goto(`${ws}/channel/c_2`);
  return until(async () => (await card.isVisible()) && /PDF/.test(await card.innerText()));
});

await step("Create public channel → Aysel finds it in Browse and joins", async () => {
  await composer(A).waitFor(); // the composer grabs focus when it mounts
  await A.getByRole("button", { name: "Add channels" }).click();
  await A.getByRole("menuitem", { name: "Create a new channel" }).click();
  await A.getByPlaceholder("e.g. plan-budget").fill(`test ${RUN}`);
  await A.getByPlaceholder("What's this channel about?").fill("e2e test channel");
  await A.getByRole("button", { name: "Create", exact: true }).click();
  await A.waitForURL(/\/channel\//);
  await B.goto(`${ws}/browse-channels`);
  const row = B.getByRole("button", { name: new RegExp(`test-${RUN}`) });
  if (!(await until(() => row.isVisible()))) return false;
  await row.hover();
  await row.getByRole("button", { name: "Join" }).click();
  return until(() => B.locator("aside, nav, div").getByRole("link", { name: new RegExp(`test-${RUN}`) }).first().isVisible());
});

await step("Private channel is invisible to non-members", async () => {
  await composer(A).waitFor(); // the composer grabs focus when it mounts
  await A.getByRole("button", { name: "Add channels" }).click();
  await A.getByRole("menuitem", { name: "Create a new channel" }).click();
  await A.getByPlaceholder("e.g. plan-budget").fill(`priv ${RUN}`);
  await A.getByLabel("Private").check();
  const before = A.url();
  await A.getByRole("button", { name: "Create", exact: true }).click();
  await A.waitForURL((u) => u.href !== before && u.href.includes("/channel/"));
  const id = A.url().split("/channel/")[1].split("?")[0];
  const lockShown = await until(() => A.getByRole("button", { name: "Channel details" }).locator("svg.lucide-lock").isVisible());
  const seen = await B.evaluate(
    (id) => fetch("/api/rpc/channels.getById", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id }) }).then((r) => r.json()),
    id
  );
  await B.goto(`${ws}/browse-channels`);
  await until(() => B.getByText(`test-${RUN}`).isVisible());
  const listed = await B.getByText(`priv-${RUN}`).count();
  // the server must not hand a private channel to a non-member
  const hidden = !seen || !!seen.error;
  if (!(lockShown && hidden && listed === 0)) console.log("      private:", { lockShown, seen, listed });
  return lockShown && hidden && listed === 0;
});

await step("Huddle: both join and hear each other (LiveKit)", async () => {
  // start clean: a desktop app / earlier run may still have Demo in a huddle
  for (const p of [A, B])
    await p.evaluate(() => fetch("/api/rpc/huddles.leave", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ workspaceId: "ws_main" }) }));
  await A.goto(`${ws}/channel/c_0`);
  await B.goto(`${ws}/channel/c_0`);
  await A.getByRole("button", { name: /^Huddle$/ }).click();
  await until(() => B.getByRole("button", { name: /Join · 1/ }).isVisible());
  // the ringing card sits over the header button: answer from it, as people do
  const ring = B.getByRole("alertdialog", { name: /is calling/ });
  if (await until(() => ring.isVisible())) await ring.getByRole("button", { name: "Join" }).click();
  else await B.getByRole("button", { name: /Join · 1/ }).click();
  const ok = await until(async () =>
    (await A.locator("audio[data-huddle]").count()) > 0 && (await B.locator("audio[data-huddle]").count()) > 0, 15000);
  await A.screenshot({ path: join(OUT, "huddle.png") });
  await B.getByRole("button", { name: /Leave/ }).first().click();
  await A.getByRole("button", { name: /Leave/ }).first().click();
  // leaving goes back out of the call view: let that navigation finish
  await until(() => !A.url().includes("/huddle") && !B.url().includes("/huddle"));
  await A.waitForLoadState();
  return ok;
});

// ---- composer extras: slash commands, ↑ edit, drafts, scheduling, reminders
const clearComposer = async (p) => {
  await composer(p).click();
  await p.keyboard.press("Control+A");
  await p.keyboard.press("Backspace");
};

await step("/shrug slash command sends ¯\\_(ツ)_/¯", async () => {
  await A.goto(`${ws}/channel/c_0`);
  await send(A, `/shrug slash ${RUN}`);
  return until(() => msg(A, `slash ${RUN}`).getByText("¯\\_(ツ)_/¯").first().isVisible());
});

await step("Unknown /command → error, text kept in composer", async () => {
  await send(A, "/nopecmd");
  const ok = await until(
    async () => (await A.getByText("is not a valid command").first().isVisible()) && (await composer(A).innerText()).includes("/nopecmd")
  );
  await clearComposer(A);
  return ok;
});

await step("↑ in an empty composer edits my last message", async () => {
  const t = `uparrow ${RUN}`;
  await send(A, t);
  await until(async () => (await msg(A, t).isVisible()) && (await A.locator("[data-pending]").count()) === 0);
  await A.waitForTimeout(500);
  await composer(A).click();
  await A.keyboard.press("ArrowUp");
  const ok = await until(() => A.getByRole("button", { name: "Save", exact: true }).isVisible());
  await A.getByRole("button", { name: "Cancel", exact: true }).click().catch(() => A.keyboard.press("Escape"));
  return ok;
});

await step("Draft: kept after leaving, listed in Drafts & sent, pencil in sidebar", async () => {
  const t = `draft ${RUN}`;
  await composer(A).click();
  await composer(A).pressSequentially(t, { delay: 5 });
  await A.waitForTimeout(700);
  await A.locator('a[href$="/channel/c_1"]').click();
  await A.waitForURL(/channel\/c_1/);
  const pencil = await until(() => A.locator('a[href$="/channel/c_0"] svg.lucide-pencil').isVisible());
  await A.goto(`${ws}/drafts`);
  const listed = await until(() => A.getByText(t).first().isVisible());
  await A.goto(`${ws}/channel/c_0`);
  const restored = await until(async () => (await composer(A).innerText()).includes(t));
  await clearComposer(A);
  await A.waitForTimeout(700);
  return pencil && listed && restored;
});

await step("Schedule message → banner, Scheduled tab, Send now delivers", async () => {
  const t = `sched ${RUN}`;
  await composer(A).click();
  await composer(A).pressSequentially(t, { delay: 5 });
  await A.getByRole("button", { name: "Schedule for later" }).click();
  await A.getByRole("menuitem", { name: /Tomorrow at 9:00 AM/ }).click();
  const cleared = await until(async () => !(await composer(A).innerText()).includes(t));
  const banner = await until(() => A.getByText(/1 scheduled message/).isVisible());
  await A.getByRole("link", { name: "See all scheduled messages" }).click();
  const listed = await until(() => A.getByText(t).first().isVisible());
  const row = A.locator(".group", { hasText: t }).first();
  await row.hover();
  await row.getByRole("button", { name: "Send now" }).click();
  await A.goto(`${ws}/channel/c_0`);
  const sent = await until(() => msg(A, t).isVisible(), 15000);
  const bannerGone = await until(async () => !(await A.getByText(/scheduled message/).isVisible()));
  return cleared && banner && listed && sent && bannerGone;
});

await step("Remind me about this → Later › Reminders, complete moves it to Completed", async () => {
  const t = `uparrow ${RUN}`;
  const row = msg(A, t);
  await (await barButton(A, row, "More actions")).click();
  await A.getByRole("menuitem", { name: "Remind me about this" }).click();
  await A.getByRole("menuitem", { name: "In 20 minutes" }).click();
  await A.goto(`${ws}/later?tab=reminders`);
  const item = A.locator("[data-reminder]", { hasText: t });
  const listed = await until(() => item.isVisible());
  await item.hover();
  await item.getByRole("button", { name: "Mark complete" }).click();
  const gone = await until(async () => !(await item.isVisible()));
  await A.goto(`${ws}/later?tab=completed`);
  const done = A.locator("[data-reminder]", { hasText: t });
  const completed = await until(() => done.isVisible());
  await done.hover();
  await done.getByRole("button", { name: "Delete reminder" }).click();
  return listed && gone && completed && (await until(async () => !(await done.isVisible())));
});

await step("/remind me … in 10 seconds → fires (Due in Later + sound)", async () => {
  await A.goto(`${ws}/channel/c_0`);
  const before = await A.evaluate(() => window.__sounds);
  await send(A, `/remind me ping ${RUN} in 10 seconds`);
  const set = await until(() => A.getByText(/I'll remind you/).first().isVisible());
  const sound = await until(async () => (await A.evaluate(() => window.__sounds)) > before, 25000);
  await A.goto(`${ws}/later?tab=reminders`);
  const item = A.locator("[data-reminder]", { hasText: `ping ${RUN}` });
  const due = await until(() => item.getByText(/^Due/).isVisible());
  await item.hover();
  await item.getByRole("button", { name: "Delete reminder" }).click();
  return set && sound && due;
});

await step("Pin to this conversation → 'Pinned by' for both, listed in Pins tab, un-pin", async () => {
  const t = `pin ${RUN}`;
  await A.goto(`${ws}/channel/c_0`);
  await B.goto(`${ws}/channel/c_0`);
  await send(A, t);
  await until(async () => (await msg(A, t).isVisible()) && (await A.locator("[data-pending]").count()) === 0);
  await moreAction(A, t, "Pin to this conversation");
  const forA = await until(() => msg(A, t).getByText("Pinned by you").isVisible());
  const forB = await until(() => msg(B, t).getByText(/Pinned by Demo/).isVisible());
  await A.getByRole("button", { name: /^Pins/ }).click();
  const item = A.locator("[data-pinned-item]", { hasText: t });
  const listed = await until(() => item.isVisible());
  await item.hover();
  await item.getByRole("button", { name: "Un-pin" }).click();
  const unpinned = await until(async () => !(await item.isVisible()));
  await A.goto(`${ws}/channel/c_0`);
  return forA && forB && listed && unpinned;
});

await step("Keyboard: Alt+↓ next conversation, Ctrl+/ shortcuts, Shift+Esc marks all read", async () => {
  await A.goto(`${ws}/channel/c_0`);
  await A.locator("body").click({ position: { x: 700, y: 300 } });
  await A.keyboard.press("Alt+ArrowDown");
  const moved = await until(() => !A.url().endsWith("/channel/c_0"));
  await A.keyboard.press("Control+/");
  const help = await until(() => A.getByRole("heading", { name: "Keyboard shortcuts" }).isVisible());
  await A.keyboard.press("Escape");
  // leave c_1 first (reading it would mark B's post read), then B posts there
  await A.goto(`${ws}/channel/c_0`);
  await A.waitForTimeout(800);
  await B.evaluate(async (run) => {
    await fetch("/api/rpc/messages.create", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: "ws_main", channelId: "c_1", body: JSON.stringify({ ops: [{ insert: `kb ${run}
` }] }) }),
    });
  }, RUN);
  await A.goto(`${ws}/channel/c_0`);
  const c1 = A.locator('a[href$="/channel/c_1"]');
  const unread = await until(() => bold(c1));
  await A.keyboard.press("Shift+Escape");
  const cleared = await until(async () => !(await bold(c1)));
  return moved && help && unread && cleared;
});

await step("Star channel → Starred section; mute → greyed, not bold", async () => {
  await A.goto(`${ws}/channel/c_2`);
  await rpcIn(A, "prefs.set", { workspaceId: "ws_main", channelId: "c_2", muted: false, starred: false });
  await A.reload();
  const star = A.getByRole("button", { name: "Star channel" });
  await until(() => star.isVisible());
  await A.waitForTimeout(500); // prefs loaded
  await star.click();
  const starredSection = A.getByRole("button", { name: "Starred" });
  const starred = await until(async () => (await starredSection.isVisible()) && (await A.getByRole("button", { name: "Unstar channel" }).isVisible()));
  await A.getByRole("button", { name: "Unstar channel" }).click();
  const unstarred = await until(async () => !(await starredSection.isVisible()));
  await menuPick(A, A.getByRole("button", { name: "More channel actions" }), "Mute channel");
  await A.goto(`${ws}/channel/c_0`);
  const link = A.locator('a[href$="/channel/c_2"]');
  const greyed = await until(async () => (await link.evaluate((el) => getComputedStyle(el).opacity)) === "0.5");
  await A.goto(`${ws}/channel/c_2`);
  await menuPick(A, A.getByRole("button", { name: "More channel actions" }), "Unmute channel");
  return starred && unstarred && greyed;
});

await step("Emoji: ':thumbsu' suggests 👍, ':tada:' converts", async () => {
  await A.goto(`${ws}/channel/c_0`);
  const c = composer(A);
  await c.click();
  await c.pressSequentially(`emoji ${RUN} :thumbsu`, { delay: 20 });
  const opt = A.getByRole("option", { name: /:\+1:|:thumbsup:/ }).first();
  const suggested = await until(() => opt.isVisible());
  await A.keyboard.press("Enter"); // picks the suggestion
  await c.pressSequentially(" :tada:", { delay: 20 });
  const converted = await until(async () => (await c.innerText()).includes("🎉"));
  await A.keyboard.press("Enter");
  const sent = await until(() => msg(A, `emoji ${RUN}`).getByText(/👍.*🎉/).isVisible());
  return suggested && converted && sent;
});

await step("Forward message → arrives quoted in another channel with a note", async () => {
  await A.goto(`${ws}/channel/c_0`);
  await moreAction(A, `uparrow ${RUN}`, /Forward message/);
  await A.getByLabel("Forward to").fill("announcements");
  await A.getByRole("option").first().click();
  await A.getByLabel("Message", { exact: true }).fill(`fwd ${RUN}`);
  await A.getByRole("button", { name: "Forward", exact: true }).click();
  await A.goto(`${ws}/channel/c_3`);
  const m = msg(A, `fwd ${RUN}`);
  return until(async () => (await m.locator("blockquote", { hasText: `uparrow ${RUN}` }).count()) > 0);
});

await step("Muted DM: no notification sound or toast for the receiver", async () => {
  const muteDm = async (label) => {
    await B.goto(`${ws}/member/m_demo`);
    await menuPick(B, B.getByRole("button", { name: "More conversation actions" }), label);
    await B.waitForTimeout(500);
  };
  const conv = await rpcIn(B, "conversations.createOrGet", { workspaceId: "ws_main", memberId: "m_demo" });
  await rpcIn(B, "prefs.set", { workspaceId: "ws_main", conversationId: conv, muted: false });
  await muteDm("Mute conversation");
  await B.goto(`${ws}/channel/c_0`);
  await B.waitForTimeout(1000);
  const before = await B.evaluate(() => window.__sounds);
  await A.goto(`${ws}/member/m_aysel`);
  await send(A, `muted dm ${RUN}`);
  await until(() => msg(A, `muted dm ${RUN}`).isVisible());
  await B.waitForTimeout(3000);
  const quiet = (await B.evaluate(() => window.__sounds)) === before && !(await B.getByText(`muted dm ${RUN}`).isVisible());
  await muteDm("Unmute conversation");
  return quiet;
});

await step("Profile photo: upload → Aysel sees it on Demo's messages, then remove", async () => {
  await A.goto(`${ws}/channel/c_0`);
  await A.getByRole("button", { name: "Account menu" }).click();
  await A.getByRole("menuitem", { name: "Edit profile" }).click();
  await A.getByLabel("Upload photo").setInputFiles(png());
  const updated = await until(() => A.getByText("Profile photo updated").first().isVisible());
  await B.goto(`${ws}/channel/c_0`);
  // Demo's avatar in Aysel's sidebar (DM list)
  const img = B.locator('a[href$="/member/m_demo"] img[src^="/api/files/"]').first();
  const seen = await until(async () => (await img.count()) > 0 && (await img.evaluate((el) => el.complete && el.naturalWidth > 0)));
  await A.getByRole("button", { name: "Remove Photo" }).click();
  const removed = await until(() => A.getByText("Profile photo removed").first().isVisible());
  await A.keyboard.press("Escape");
  return updated && seen && removed;
});

await step("Threads page lists my thread with its reply; DMs list has no duplicates", async () => {
  await A.goto(`${ws}/threads`);
  const card = A.locator("[data-thread]", { hasText: edited }).first();
  const listed = await until(() => card.isVisible());
  await card.getByRole("button", { name: "Reply…" }).click();
  const panel = await until(() => A.locator('.ql-editor[data-placeholder="Reply..."]').isVisible());
  // parallel "open DM" calls must not create two conversations
  await Promise.all([1, 2, 3].map(() => rpcIn(A, "conversations.createOrGet", { workspaceId: "ws_main", memberId: "m_nigar" })));
  await A.goto(`${ws}/dms`);
  await until(() => A.getByText("Nigar Aliyeva").first().isVisible());
  const once = (await A.locator("main, body").getByRole("link", { name: /Nigar Aliyeva/ }).count()) <= 2; // sidebar + list
  return listed && panel && once;
});

await step("Pause notifications: no toast/sound while paused, 'z' for others, resume", async () => {
  await B.goto(`${ws}/channel/c_0`);
  await B.getByRole("button", { name: "Account menu" }).click();
  await B.getByRole("menuitem", { name: "Pause notifications" }).click();
  await B.getByRole("menuitem", { name: "30 minutes" }).click();
  const paused = await until(() => B.getByText(/Notifications paused until/).first().isVisible());
  await A.goto(`${ws}/channel/c_0`);
  const z = await until(() => A.locator('a[href$="/member/m_aysel"] [title="Notifications paused"]').isVisible());
  const before = await B.evaluate(() => window.__sounds);
  await A.goto(`${ws}/member/m_aysel`);
  await send(A, `dnd ${RUN}`);
  await until(() => msg(A, `dnd ${RUN}`).isVisible());
  await B.waitForTimeout(3000);
  const quiet = (await B.evaluate(() => window.__sounds)) === before;
  await B.getByRole("button", { name: "Account menu" }).click();
  await B.getByRole("menuitem", { name: /Resume notifications/ }).click();
  const resumed = await until(() => B.getByText("Notifications resumed").first().isVisible());
  return paused && z && quiet && resumed;
});

await step("Bare URLs in messages become links", async () => {
  await A.goto(`${ws}/channel/c_0`);
  await send(A, `link ${RUN} https://acmecorp.example/kredit.`);
  const a = msg(A, `link ${RUN}`).locator('a[href="https://acmecorp.example/kredit"][target="_blank"]');
  return until(() => a.isVisible());
});

await step("#channel in a message links to the channel (no page reload)", async () => {
  await A.goto(`${ws}/channel/c_0`);
  await send(A, `chan ${RUN} bax #announcements`);
  const a = msg(A, `chan ${RUN}`).locator('a.os-channel[href$="/channel/c_3"]');
  if (!(await until(() => a.isVisible()))) return false;
  await A.evaluate(() => (window.__noReload = true));
  await a.click();
  return until(async () => A.url().endsWith("/channel/c_3") && (await A.evaluate(() => window.__noReload === true)));
});

await step("Composer: '#ann' suggests #announcements, Enter inserts it", async () => {
  await A.goto(`${ws}/channel/c_0`);
  const c = composer(A);
  await c.click();
  await c.pressSequentially(`chan2 ${RUN} #ann`, { delay: 20 });
  const opt = A.getByRole("option", { name: /announcements/ });
  const suggested = await until(() => opt.isVisible());
  await A.keyboard.press("Enter");
  const inserted = await until(async () => (await c.innerText()).includes("#announcements"));
  await A.keyboard.press("Enter");
  const linked = await until(() => msg(A, `chan2 ${RUN}`).locator("a.os-channel").isVisible());
  return suggested && inserted && linked;
});

await step("Thread reply 'Also send to #channel' shows in the channel as 'replied to a thread'", async () => {
  await A.goto(`${ws}/channel/c_0`);
  await (await barButton(A, msg(A, `pin ${RUN}`), "Reply in thread")).click();
  const r = A.locator('.ql-editor[data-placeholder="Reply..."]');
  await r.click();
  await A.getByRole("checkbox").check();
  await r.pressSequentially(`bcast ${RUN}`, { delay: 5 });
  await A.keyboard.press("Enter");
  const row = A.locator("[data-message-row]", { hasText: "replied to a thread" }).filter({ hasText: `bcast ${RUN}` });
  const inChannel = await until(() => row.first().isVisible());
  const inB = await (async () => {
    await B.goto(`${ws}/channel/c_0`);
    return until(() => B.getByText(/replied to a thread/).first().isVisible());
  })();
  await A.keyboard.press("Escape");
  return inChannel && inB;
});

await step("Search modifiers: in:#channel, from:me, has:link narrow results", async () => {
  const s = (query) => rpcIn(A, "search.messages", { workspaceId: "ws_main", query, tzOffset: 0 });
  const inGeneral = await s(`${RUN} in:#general`);
  const inOther = await s(`${RUN} in:#announcements`);
  const fromMe = await s(`${RUN} from:me`);
  const fromAysel = await s(`${RUN} from:@aysel`);
  const links = await s(`${RUN} has:link`);
  return (
    inGeneral.length > 0 &&
    inGeneral.every((h) => h.location.label === "#general") &&
    inOther.every((h) => h.location.label === "#announcements") &&
    fromMe.length > 0 &&
    fromMe.every((h) => h.message.user.name.startsWith("Demo")) &&
    fromAysel.every((h) => h.message.user.name.startsWith("Aysel")) &&
    links.length > 0 &&
    links.every((h) => /https?:\/\/|www\./.test(JSON.stringify(h.message.body)))
  );
});

await step("Window title shows the place and unread mentions, like Slack", async () => {
  await A.goto(`${ws}/channel/c_0`);
  const place = await until(async () => /#general - /.test(await A.title()));
  // a DM to Demo while Demo is elsewhere -> "(1) …"
  await B.evaluate(async (run) => {
    const conv = await fetch("/api/rpc/conversations.createOrGet", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ workspaceId: "ws_main", memberId: "m_demo" }) }).then((r) => r.json());
    await fetch("/api/rpc/messages.create", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: "ws_main", conversationId: conv, body: JSON.stringify({ ops: [{ insert: `title ${run}
` }] }) }) });
  }, RUN);
  const counted = await until(async () => /^\(\d+\) #general - /.test(await A.title()));
  await A.goto(`${ws}/member/m_aysel`); // read it again
  return place && counted;
});

await step("Profile panel 'Message' opens the DM; reaction tooltip names who reacted", async () => {
  // Aysel posts a fresh message and reacts 👀 to it (seeded ones may be paged away)
  const text = `Tooltip check ${RUN}`;
  const id = await rpcIn(B, "messages.create", { workspaceId: "ws_main", channelId: "c_0", body: JSON.stringify({ ops: [{ insert: `${text}\n` }] }) });
  await rpcIn(B, "reactions.toggle", { messageId: id, value: "👀" });
  await A.goto(`${ws}/channel/c_0`);
  const row = A.locator("[data-message-row]", { hasText: text });
  await row.locator("button:not([aria-label])", { hasText: "👀" }).first().hover();
  const tip = await until(() => A.getByText(/reacted with 👀/).first().isVisible());
  const named = tip && /Aysel/.test(await A.getByText(/reacted with 👀/).first().innerText());
  await row.getByRole("button", { name: "Aysel Mammadova" }).first().click();
  await A.getByRole("button", { name: "Message", exact: true }).click();
  const dm = await until(() => A.url().includes("/member/m_aysel"));
  return named && dm;
});

await step("Files: type filter shows only PDFs", async () => {
  await A.goto(`${ws}/files`);
  await A.getByRole("button", { name: "PDFs" }).click();
  const pdfs = await until(() => A.locator('[data-file-kind="PDF"]').first().isVisible());
  const noImages = (await A.locator('[data-file-kind="image"]').count()) === 0;
  await A.getByRole("button", { name: "Images" }).click();
  const imgs = await until(() => A.locator('[data-file-kind="image"]').first().isVisible());
  return pdfs && noImages && imgs && (await A.locator('[data-file-kind="PDF"]').count()) === 0;
});

await step("Jump to unread: banner when the New divider is scrolled away", async () => {
  await A.goto(`${ws}/channel/c_0`);
  await B.evaluate(async (run) => {
    for (let i = 0; i < 30; i++)
      await fetch("/api/rpc/messages.create", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workspaceId: "ws_main",
          channelId: "c_1",
          body: JSON.stringify({ ops: [{ insert: `flood ${i} ${run}\n` }] }),
        }),
      });
  }, RUN);
  await A.locator('a[href$="/channel/c_1"]').click();
  const bar = A.getByRole("status").filter({ hasText: /new messages since/ });
  const shown = await until(() => bar.isVisible());
  await bar.getByRole("button", { name: /new messages since/ }).click();
  const jumped = await until(async () => {
    const d = A.getByRole("separator", { name: "New messages" });
    return (await d.isVisible()) && (await d.boundingBox()) && !(await bar.isVisible());
  });
  return shown && jumped;
});

// leave the demo workspace as we found it: delete this run's messages and channel
async function cleanup(page) {
  return page.evaluate(async (run) => {
    const call = (fn, args) =>
      fetch(`/api/rpc/${fn}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(args) })
        .then((r) => r.json())
        .catch(() => null);
    const me = await call("members.current", { workspaceId: "ws_main" });
    // search returns a page at a time: repeat until nothing of this run is left
    for (let round = 0; round < 6; round++) {
      const hits = ((await call("search.messages", { workspaceId: "ws_main", query: run })) ?? []).filter(
        (h) => h.message.memberId === me?._id
      );
      if (!hits.length) break;
      // replies first, so roots are not blocked by their threads
      hits.sort((a, b) => Number(!a.message.parentMessageId) - Number(!b.message.parentMessageId));
      for (const h of hits) await call("messages.remove", { id: h.message._id });
    }
    for (const r of (await call("reminders.list", { workspaceId: "ws_main" })) ?? [])
      if (r.text.includes(run)) await call("reminders.remove", { id: r._id });
    for (const x of (await call("scheduled.list", { workspaceId: "ws_main" })) ?? [])
      if (x.body.includes(run)) await call("scheduled.remove", { id: x._id });
    const channels = (await call("channels.get", { workspaceId: "ws_main" })) ?? [];
    for (const c of channels)
      if (c.createdBy === me?._id && c.name.endsWith(`-${run}`))
        await call("channels.remove", { id: c._id });
    await call("members.setStatus", { workspaceId: "ws_main", emoji: "", text: "", expiresAt: null });
    await call("dnd.set", { workspaceId: "ws_main", until: null });
    await call("dnd.setSchedule", { workspaceId: "ws_main", startMin: null, endMin: null, tzOffset: 0 });
  }, RUN);
}
await step("Link preview: pasted URL unfurls into a card (site, title, description)", async () => {
  // 127.0.0.1 ≠ localhost origin, so it counts as an external link (dev server allows private unfurls)
  const text = `Look at http://127.0.0.1:${new URL(BASE).port || 80}/auth ${RUN}`;
  await rpcIn(B, "messages.create", { workspaceId: "ws_main", channelId: "c_0", body: JSON.stringify({ ops: [{ insert: `${text}\n` }] }) });
  await A.goto(`${ws}/channel/c_0`);
  const card = msg(A, text).locator("[data-link-preview]");
  const shown = await until(() => card.first().isVisible(), 15000);
  return shown && /OpenPing|Acmecorp/.test(await card.first().innerText());
});

await step("Audio clip: record in the composer, send, plays with a duration", async () => {
  await A.goto(`${ws}/channel/c_3`);
  await A.getByRole("button", { name: "Record audio clip" }).click();
  await A.waitForTimeout(2200);
  await A.getByRole("button", { name: "Stop recording" }).click();
  await A.getByRole("button", { name: "Send now" }).click();
  const clip = A.locator("[data-audio-clip]").last();
  if (!(await until(() => clip.isVisible(), 15000))) return false;
  const hasLen = await until(async () => /0:0[1-9]/.test(await clip.innerText()), 10000);
  await clip.getByRole("button", { name: "Play clip" }).click();
  const playing = await until(() => clip.getByRole("button", { name: "Pause clip" }).isVisible(), 5000);
  // clean up: delete the clip message
  await rpcIn(A, "messages.remove", { id: await clip.evaluate((el) => el.closest("[data-message-row]")?.getAttribute("data-message-row")) });
  return hasLen && playing;
});

await step("Text snippet: + menu → Create a text snippet → card with lines, Expand", async () => {
  await A.goto(`${ws}/channel/c_3`);
  await A.getByRole("button", { name: "Attach file" }).click();
  await A.getByRole("menuitem", { name: "Create a text snippet" }).click();
  await A.getByPlaceholder("Untitled").fill(`snippet-${RUN}`);
  await A.getByLabel("Snippet content").fill(Array.from({ length: 13 }, (_, i) => `line ${i + 1}`).join("\n"));
  await A.getByRole("button", { name: "Create snippet" }).click();
  await A.getByRole("button", { name: "Send now" }).click();
  const card = A.locator("[data-snippet]", { hasText: `snippet-${RUN}` }).last();
  const lines = await until(async () => /13 lines/.test(await card.innerText()), 15000);
  const collapsed = !(await card.getByText("line 13").isVisible());
  await card.getByRole("button", { name: /Expand \(3 more lines\)/ }).click();
  const expanded = await until(() => card.getByText("line 13").isVisible());
  await rpcIn(A, "messages.remove", { id: await card.evaluate((el) => el.closest("[data-message-row]")?.getAttribute("data-message-row")) });
  return lines && collapsed && expanded;
});

await step("Emoji skin tone: ':thumbsup:' uses the tone picked in the emoji picker", async () => {
  await A.goto(`${ws}/channel/c_3`);
  await A.evaluate(() => localStorage.setItem("emoji-mart.skin", "4"));
  const c = composer(A);
  await c.click();
  await c.pressSequentially(":thumbsup:", { delay: 20 });
  const toned = await until(async () => (await c.innerText()).includes("👍🏽"));
  await A.evaluate(() => localStorage.setItem("emoji-mart.skin", "1"));
  await c.press("Control+a");
  await c.press("Backspace");
  return toned;
});

await step("Custom emoji: add from the workspace menu → shows inline for others, works as a reaction", async () => {
  const name = `e2e-${RUN}`;
  const png = join(OUT, "emoji.png");
  // 1×1 PNG
  writeFileSync(png, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"));
  await A.goto(`${ws}/channel/c_3`);
  await A.getByRole("button", { name: "Acmecorp", exact: true }).click();
  await A.getByRole("menuitem", { name: "Add custom emoji" }).click();
  await A.locator("[data-emoji-file]").setInputFiles(png);
  await A.getByLabel("Emoji name").fill(name);
  await A.getByRole("button", { name: "Save", exact: true }).click();
  const listed = await until(() => A.locator("[data-custom-emoji-dialog]").getByText(`:${name}:`).isVisible());
  await A.keyboard.press("Escape");
  await send(A, `Bizim :${name}: ${RUN}`);
  await B.goto(`${ws}/channel/c_3`);
  const inline = await until(() => msg(B, `Bizim`).locator(`img.os-emoji[alt=":${name}:"]`).isVisible(), 15000);
  const id = await msg(A, `Bizim`).getAttribute("data-message-row");
  await rpcIn(B, "reactions.toggle", { messageId: id, value: `:${name}:` });
  const reacted = await until(() => msg(A, `Bizim`).locator(`button img[alt=":${name}:"]`).isVisible());
  await rpcIn(A, "messages.remove", { id });
  await rpcIn(A, "emoji.remove", { workspaceId: "ws_main", name });
  return listed && inline && reacted;
});

await step("Recent searches: an opened result's query is listed when search is empty; click re-runs it", async () => {
  await A.goto(`${ws}/channel/c_0`);
  await composer(A).waitFor();
  await A.evaluate(() => localStorage.removeItem("openping.recentSearches.ws_main"));
  const input = A.locator("[cmdk-input]");
  await A.getByRole("button", { name: /^Search / }).click();
  await input.fill("Noted");
  const item = A.locator("[cmdk-item]", { hasText: "before the meeting" }).first();
  if (!(await until(() => item.isVisible()))) return false;
  await item.click();
  await A.getByRole("button", { name: /^Search / }).click();
  await input.fill("");
  const recent = A.locator("[cmdk-item]", { hasText: "Noted" }).first();
  const listed = await until(() => recent.isVisible());
  await recent.click();
  const rerun = (await input.inputValue()) === "Noted";
  await A.keyboard.press("Escape");
  return listed && rerun;
});

await step("Archive channel: gone from the sidebar, read-only with a banner, listed as archived; unarchive restores", async () => {
  const id = await rpcIn(A, "channels.create", { workspaceId: "ws_main", name: `arch-${RUN}` });
  await rpcIn(B, "channels.join", { id });
  await A.goto(`${ws}/channel/${id}`);
  await A.getByRole("button", { name: "Channel details" }).click();
  await A.getByRole("button", { name: "settings", exact: true }).click();
  await A.getByRole("button", { name: "Archive channel for everyone" }).click();
  await A.getByRole("button", { name: /Confirm|Archive|OK/ }).last().click();
  const banner = await until(() => A.locator("[data-archived-bar]").isVisible());
  const hiddenForB = await until(async () => (await B.locator(`a[href$="/channel/${id}"]`).count()) === 0);
  expected400++;
  const blocked = (await rpcIn(B, "messages.create", { workspaceId: "ws_main", channelId: id, body: JSON.stringify({ ops: [{ insert: "x\n" }] }) }))?.error;
  await A.goto(`${ws}/browse-channels`);
  await A.getByText("Show archived channels").click();
  const listed = await until(() => A.getByText(`arch-${RUN}`).isVisible());
  await A.goto(`${ws}/channel/${id}`);
  await A.getByRole("button", { name: "Unarchive channel" }).click();
  const back = await until(() => composer(A).isVisible());
  await rpcIn(A, "channels.remove", { id });
  return banner && hiddenForB && !!blocked && listed && back;
});

await step("Bookmarks: add a link next to the tabs → others see it live; edit, then remove", async () => {
  await A.goto(`${ws}/channel/c_1`);
  await B.goto(`${ws}/channel/c_1`);
  await A.getByRole("button", { name: "Add a bookmark" }).click();
  await A.getByLabel("Bookmark link").fill(`wiki.acmecorp.local/${RUN}`);
  await A.getByLabel("Bookmark name").fill(`Wiki ${RUN}`);
  await A.getByRole("button", { name: "Add", exact: true }).click();
  const chipB = B.locator("[data-bookmark]", { hasText: `Wiki ${RUN}` });
  const live = await until(() => chipB.isVisible());
  const href = live && (await chipB.locator("a").getAttribute("href")) === `https://wiki.acmecorp.local/${RUN}`;
  const chipA = A.locator("[data-bookmark]", { hasText: `Wiki ${RUN}` });
  await chipA.hover();
  await chipA.getByRole("button", { name: /Bookmark options/ }).click();
  await A.getByRole("menuitem", { name: "Edit" }).click();
  await A.getByLabel("Bookmark name").fill(`Wiki2 ${RUN}`);
  await A.getByRole("button", { name: "Save", exact: true }).click();
  const edited = await until(() => B.locator("[data-bookmark]", { hasText: `Wiki2 ${RUN}` }).isVisible());
  const chip2 = A.locator("[data-bookmark]", { hasText: `Wiki2 ${RUN}` });
  await chip2.hover();
  await chip2.getByRole("button", { name: /Bookmark options/ }).click();
  await A.getByRole("menuitem", { name: "Remove" }).click();
  const gone = await until(async () => (await B.locator("[data-bookmark]", { hasText: RUN }).count()) === 0);
  return live && href && edited && gone;
});

await step("Sidebar sections: right-click → Move to → New section; channel + DM move in; delete puts them back", async () => {
  const name = `Sec ${RUN}`;
  await A.goto(`${ws}/channel/c_0`);
  await A.locator('a[href$="/channel/c_1"]').first().click({ button: "right" });
  await A.getByRole("menuitem", { name: "Move to…" }).hover();
  await A.getByRole("menuitem", { name: "New section…" }).click();
  await A.getByLabel("Section name").fill(name);
  await A.getByRole("button", { name: "Create" }).click();
  const sec = A.locator(`[data-sidebar-section="${name}"]`);
  const chIn = await until(() => sec.locator('a[href$="/channel/c_1"]').isVisible());
  await A.locator('a[href$="/member/m_aysel"]').first().click({ button: "right" });
  await A.getByRole("menuitem", { name: "Move to…" }).hover();
  await A.getByRole("menuitem", { name }).click();
  const dmIn = await until(() => sec.locator('a[href$="/member/m_aysel"]').isVisible());
  const leftChannels = (await A.locator('[data-sidebar-section="Channels"] a[href$="/channel/c_1"]').count()) === 0;
  await sec.hover();
  await A.getByRole("button", { name: `Section options for ${name}` }).click();
  await A.getByRole("menuitem", { name: "Delete section" }).click();
  const back = await until(() => A.locator('[data-sidebar-section="Channels"] a[href$="/channel/c_1"]').isVisible());
  return chIn && dmIn && leftChannels && back;
});

await step("Sidebar sort: Channels 'By most recent activity' puts the channel with the newest message first", async () => {
  await A.goto(`${ws}/channel/c_0`);
  await composer(A).waitFor();
  const names = () =>
    A.locator('[data-sidebar-section="Channels"] a[href*="/channel/"]').evaluateAll((els) => els.map((e) => e.textContent.trim()));
  const pick = async (item) => {
    const entry = A.getByRole("menuitem", { name: item });
    // (re)open the menu until it shows: a click while the last one is closing toggles it shut
    for (let i = 0; i < 4; i++) {
      await A.waitForTimeout(400); // let the last menu finish closing
      await A.locator('[data-sidebar-section="Channels"]').hover();
      await A.getByRole("button", { name: "Section options for Channels" }).click({ force: true });
      if (await entry.waitFor({ timeout: 2000 }).then(() => true, () => false)) break;
      await A.keyboard.press("Escape");
    }
    await entry.click();
  };
  await rpcIn(B, "messages.create", { workspaceId: "ws_main", channelId: "c_2", body: JSON.stringify({ ops: [{ insert: `sort ${RUN}\n` }] }) });
  await pick("By most recent activity");
  const recent = await until(async () => (await names())[0] === "finance");
  await pick("Alphabetically");
  const alpha = await until(async () => {
    const n = await names();
    return n.join() === [...n].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" })).join();
  });
  return recent && alpha;
});

await step("Change to a private channel: non-members lose it; back to public: they find it again", async () => {
  const name = `conv-${RUN}`;
  const id = await rpcIn(A, "channels.create", { workspaceId: "ws_main", name });
  const visibleToB = async () =>
    ((await rpcIn(B, "channels.get", { workspaceId: "ws_main" })) ?? []).some((c) => c._id === id);
  const before = await visibleToB();
  await A.goto(`${ws}/channel/${id}`);
  await A.getByRole("button", { name: "Channel details" }).click();
  await A.getByRole("button", { name: "settings", exact: true }).click();
  await A.getByRole("button", { name: "Change to a private channel" }).click();
  await A.getByRole("button", { name: /Confirm|OK|Change/ }).last().click();
  const hidden = await until(async () => !(await visibleToB()));
  await A.keyboard.press("Escape"); // the details modal hides the header from the a11y tree
  const lock = await until(() => A.getByRole("button", { name: "Channel details" }).locator("svg.lucide-lock").isVisible());
  await A.getByRole("button", { name: "Channel details" }).click();
  await A.getByRole("button", { name: "settings", exact: true }).click();
  await A.getByRole("button", { name: "Change to a public channel" }).click();
  await A.getByRole("button", { name: /Confirm|OK|Change/ }).last().click();
  const shown = await until(visibleToB);
  await A.keyboard.press("Escape");
  await rpcIn(A, "channels.remove", { id });
  return before && hidden && lock && shown;
});

await step("Thread follow: replies notify the thread's author; after 'Turn off notifications for replies' they don't", async () => {
  const body = (t) => JSON.stringify({ ops: [{ insert: `${t}\n` }] });
  const root = await rpcIn(A, "messages.create", { workspaceId: "ws_main", channelId: "c_3", body: body(`Follow ${RUN}`) });
  await A.goto(`${ws}/channel/c_0`);
  await composer(A).waitFor();
  await A.locator("body").click(); // user gesture: notification sounds may play
  const s0 = await A.evaluate(() => window.__sounds);
  await rpcIn(B, "messages.create", { workspaceId: "ws_main", channelId: "c_3", parentMessageId: root, body: body(`reply one ${RUN}`) });
  const heard = await until(async () => (await A.evaluate(() => window.__sounds)) > s0);
  await A.goto(`${ws}/channel/c_3?parentMessageId=${root}`);
  await A.getByRole("button", { name: "Turn off notifications for replies" }).click();
  const off = await until(() => A.getByRole("button", { name: "Get notified about new replies" }).isVisible());
  await A.goto(`${ws}/channel/c_0`);
  await composer(A).waitFor();
  await A.locator("body").click();
  const s1 = await A.evaluate(() => window.__sounds);
  await rpcIn(B, "messages.create", { workspaceId: "ws_main", channelId: "c_3", parentMessageId: root, body: body(`reply two ${RUN}`) });
  await A.waitForTimeout(2500);
  const quiet = (await A.evaluate(() => window.__sounds)) === s1;
  const listed = ((await rpcIn(A, "threads.list", { workspaceId: "ws_main" })) ?? []).some((t) => t.root?._id === root);
  await rpcIn(A, "messages.remove", { id: root });
  return heard && off && quiet && !listed;
});

await step("All unreads: unread messages grouped by conversation; Mark as read clears a group", async () => {
  const body = (t) => JSON.stringify({ ops: [{ insert: `${t}\n` }] });
  await rpcIn(A, "unread.markAllRead", { workspaceId: "ws_main" });
  await rpcIn(B, "messages.create", { workspaceId: "ws_main", channelId: "c_1", body: body(`unread one ${RUN}`) });
  await rpcIn(B, "messages.create", { workspaceId: "ws_main", channelId: "c_1", body: body(`unread two ${RUN}`) });
  await A.goto(`${ws}/channel/c_0`);
  await A.getByRole("link", { name: "Unreads" }).click();
  const group = A.locator("[data-unread-group]", { hasText: `unread one ${RUN}` });
  const shown = await until(() => group.isVisible());
  const both = shown && (await group.getByText(`unread two ${RUN}`).isVisible());
  await group.getByRole("button", { name: "Mark as read" }).click();
  const cleared = await until(async () => (await group.count()) === 0);
  return shown && both && cleared;
});

await step("Notification schedule: daily hours covering now → paused ('z' for others, no sound); turning it off resumes", async () => {
  const mins = await A.evaluate(() => new Date().getHours() * 60 + new Date().getMinutes());
  const t = (m) => `${String(Math.floor(((m + 1440) % 1440) / 60)).padStart(2, "0")}:${String(((m + 1440) % 1440) % 60).padStart(2, "0")}`;
  await A.goto(`${ws}/channel/c_0`);
  await composer(A).waitFor();
  await A.getByRole("button", { name: "Account menu" }).click();
  await A.getByRole("menuitem", { name: "Pause notifications" }).hover();
  await A.getByRole("menuitem", { name: "Set a notification schedule…" }).click();
  await A.getByLabel("Pause notifications every day").check();
  await A.getByLabel("From").fill(t(mins - 60));
  await A.getByLabel("To", { exact: true }).fill(t(mins + 60));
  await A.getByRole("button", { name: "Save", exact: true }).click();
  await B.goto(`${ws}/channel/c_0`);
  const z = await until(() => B.locator('a[href$="/member/m_demo"] [title="Notifications paused"]').isVisible());
  // a DM to Demo now makes no sound
  await A.locator("body").click();
  const s0 = await A.evaluate(() => window.__sounds);
  const cv = await rpcIn(B, "conversations.createOrGet", { workspaceId: "ws_main", memberId: "m_demo" });
  await rpcIn(B, "messages.create", { workspaceId: "ws_main", conversationId: cv, body: JSON.stringify({ ops: [{ insert: `quiet hours ${RUN}\n` }] }) });
  await A.waitForTimeout(2500);
  const quiet = (await A.evaluate(() => window.__sounds)) === s0;
  await rpcIn(A, "dnd.setSchedule", { workspaceId: "ws_main", startMin: null, endMin: null, tzOffset: 0 });
  const resumed = await until(async () => !(await rpcIn(B, "dnd.get", { workspaceId: "ws_main" }))?.m_demo);
  return z && quiet && resumed;
});

await step("User groups: create @handle on People › User groups; '@handle' autocompletes, counts as a mention and is yellow for members", async () => {
  const handle = `g-${RUN}`;
  await A.goto(`${ws}/people`);
  await A.getByRole("button", { name: "User groups" }).click();
  await A.getByRole("button", { name: "Create user group" }).click();
  await A.getByLabel("Group name").fill(`Group ${RUN}`);
  await A.getByLabel("Group handle").fill(handle);
  await A.getByLabel("Add Aysel Mammadova").check();
  await A.getByRole("button", { name: "Create", exact: true }).click();
  const listed = await until(() => A.locator(`[data-group="${handle}"]`).isVisible());
  await rpcIn(B, "unread.markAllRead", { workspaceId: "ws_main" });
  await B.goto(`${ws}/channel/c_3`);
  await A.goto(`${ws}/channel/c_0`);
  const c = composer(A);
  await c.click();
  await c.pressSequentially(`Diqqət @${handle.slice(0, 6)}`, { delay: 20 });
  const suggested = await until(() => A.getByText(`@${handle}`, { exact: true }).isVisible());
  await A.keyboard.press("Enter");
  await c.pressSequentially(RUN, { delay: 5 });
  await A.keyboard.press("Enter");
  const counted = await until(async () => ((await rpcIn(B, "unread.get", { workspaceId: "ws_main" }))?.c_0?.mentions ?? 0) > 0);
  await B.goto(`${ws}/channel/c_0`);
  const yellow = await until(() => msg(B, `Diqqət`).locator(".os-mention-me", { hasText: `@${handle}` }).isVisible());
  const g = ((await rpcIn(A, "groups.list", { workspaceId: "ws_main" })) ?? []).find((x) => x.handle === handle);
  if (g) await rpcIn(A, "groups.remove", { workspaceId: "ws_main", id: g._id });
  return listed && suggested && counted && yellow;
});

await step("Profile shows the person's local time from their time zone, with the difference to yours", async () => {
  await rpcIn(B, "users.setTimezone", { timezone: "Asia/Tokyo" }); // UTC+9, no DST: never equal to the test browser's zone here
  await A.goto(`${ws}/channel/c_0?profileMemberId=m_aysel`);
  const lt = A.locator("[data-local-time]");
  const shown = await until(() => lt.isVisible());
  const text = shown ? await lt.innerText() : "";
  const title = await A.getByText("Profile", { exact: true }).first().isVisible();
  await rpcIn(B, "users.setTimezone", { timezone: await B.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone) });
  return shown && /local time/.test(text) && /hours? (ahead|behind)/.test(text) && title;
});

await step("Invite by email: personal link → sign up (email prefilled) → Join lands in the workspace", async () => {
  const email = `invitee-${RUN}@openping.local`;
  const res = await rpcIn(A, "invites.create", { workspaceId: "ws_main", emails: [email] });
  const token = res?.[0]?.token;
  if (!token) return false;
  await A.goto(`${ws}/channel/c_0`);
  await A.getByRole("button", { name: "Acmecorp", exact: true }).click();
  await A.getByRole("menuitem", { name: /Invite people/ }).click();
  const pending = await until(() => A.locator(`[data-invite="${email}"]`).isVisible());
  await A.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).last().click();
  const ctx = await browser.newContext({ viewport: { width: 1360, height: 820 } });
  const N = await ctx.newPage();
  try {
    await N.goto(`${BASE}/invite/${token}?email=${encodeURIComponent(email)}&signup=1`);
    await N.waitForURL(/\/auth/, { timeout: 30000 });
    const prefilled = (await N.getByLabel("Email").inputValue()) === email;
    await N.getByLabel("Full name").fill(`Invitee ${RUN}`);
    await N.getByLabel("Password", { exact: true }).fill("demo12345");
    await N.getByLabel("Confirm password").fill("demo12345");
    await N.getByRole("button", { name: /create|sign up/i }).first().click();
    await N.waitForURL(/\/invite\//, { timeout: 30000 });
    await N.getByRole("button", { name: /^Join/ }).click();
    await N.waitForURL(/\/workspace\/ws_main/, { timeout: 30000 });
    const joined = await until(() => N.locator('a[href$="/channel/c_0"]').first().isVisible());
    const nm = ((await rpcIn(A, "members.get", { workspaceId: "ws_main" })) ?? []).find((m) => m.user.email === email);
    if (nm) await rpcIn(A, "members.remove", { id: nm._id });
    return pending && prefilled && joined;
  } finally {
    await ctx.close();
  }
});

await step("Huddle call view: camera, screen share, reactions and chat seen by the other person; leaving returns to the channel", async () => {
  await A.goto(`${ws}/channel/c_0`);
  await B.goto(`${ws}/channel/c_0`);
  await composer(A).waitFor();
  await A.getByRole("button", { name: /^Huddle$/ }).click();
  await A.locator("[data-huddle-bar]").waitFor();
  await until(() => B.getByRole("button", { name: /Join|Huddle/ }).first().isVisible());
  await B.getByRole("button", { name: /Join|Huddle/ }).first().click();
  await B.locator("[data-huddle-bar]").waitFor();
  await A.waitForTimeout(1500);
  await A.getByRole("button", { name: "Turn on video" }).click();
  const cam = await until(() => B.locator('[data-video-tile="camera"]').first().isVisible(), 15000);
  await A.getByRole("button", { name: "Share screen" }).click();
  const screen = await until(() => B.locator('[data-video-tile="screen"]').first().isVisible(), 15000);
  await A.getByRole("button", { name: "Stop sharing" }).click();
  const stopped = await until(async () => (await B.locator('[data-video-tile="screen"]').count()) === 0, 15000);
  // reactions fly over the sender's tile on the other side; chat reaches everyone
  await A.getByRole("button", { name: "Reactions" }).click();
  await A.getByRole("button", { name: "React 🎉" }).click();
  const reacted = await until(() => B.locator('[data-huddle-reaction="🎉"]').first().isVisible(), 8000);
  await A.keyboard.press("Escape");
  await A.getByRole("button", { name: "Chat", exact: true }).click();
  await A.getByLabel("Message the huddle").fill("huddle chat " + RUN);
  await A.keyboard.press("Enter");
  const badge = await until(() => B.locator("[data-huddle-controls]").getByText("1", { exact: true }).isVisible(), 8000);
  await B.getByRole("button", { name: "Chat", exact: true }).click();
  const chatted = await until(() => B.locator("[data-huddle-chat]").getByText("huddle chat " + RUN).isVisible(), 8000);
  await A.screenshot({ path: join(OUT, "huddle-chat.png") });
  console.log("   reacted", reacted, "badge", badge, "chatted", chatted);
  const inView = A.url().includes("/huddle") && (await A.locator("[data-huddle-view]").isVisible());
  await A.getByRole("button", { name: "Leave" }).first().click();
  // leaving (here from the sidebar card) takes you back out of the call view
  const returned = await until(() => !A.url().includes("/huddle"));
  await B.getByRole("button", { name: "Leave" }).first().click();
  return inView && cam && screen && stopped && returned && reacted && badge && chatted;
});

await step("Theme: account menu › Theme › Dark turns the app dark, survives a reload; Light turns it back", async () => {
  const pick = async (label) => {
    await A.getByRole("button", { name: "Account menu" }).click();
    await A.getByRole("menuitem", { name: /^Theme/ }).hover();
    await A.getByRole("menuitem", { name: label, exact: true }).click();
    await A.keyboard.press("Escape");
  };
  await A.goto(`${ws}/channel/c_0`);
  await composer(A).waitFor();
  await pick("Dark");
  const dark = await A.evaluate(() => document.documentElement.classList.contains("dark"));
  await A.reload();
  await composer(A).waitFor();
  const kept = await A.evaluate(() => document.documentElement.classList.contains("dark"));
  const body = await A.evaluate(() => getComputedStyle(document.body).backgroundColor);
  await A.screenshot({ path: join(OUT, "dark.png") });
  await pick("Light");
  const light = await A.evaluate(() => !document.documentElement.classList.contains("dark"));
  console.log("   dark", dark, "kept", kept, "body", body, "light", light);
  const [r, g, b] = body.match(/\d+/g).map(Number);
  return dark && kept && r + g + b < 120 && light;
});

await step("Admin console: members can't open it; admin changes an account type and the audit log shows it and sign-ins (searchable)", async () => {
  await B.goto(`${ws}/admin`);
  const blocked = await until(() => B.getByText("Only workspace admins can open the admin console").isVisible());
  await A.goto(`${ws}/channel/c_0`);
  await A.getByRole("button", { name: /^Acmecorp/ }).first().click();
  await A.getByRole("menuitem", { name: "Admin console" }).click();
  await A.locator("[data-admin-members]").waitFor();
  const role = A.getByLabel("Account type of Rauf Hasanov");
  await role.selectOption("admin");
  const promoted = await until(async () => (await role.inputValue()) === "admin");
  await role.selectOption("member");
  const demoted = await until(async () => (await role.inputValue()) === "member");
  await adminNav(A, "Audit log").click();
  const changed = await until(() => A.locator('[data-audit-entry="members.update"]').first().isVisible());
  await A.getByLabel("Search by person, email, action or IP").fill("aysel@openping.local");
  const signin = await until(() => A.locator('[data-audit-entry="auth.signin"]').first().isVisible());
  const onlyAysel = await until(async () => (await A.locator("[data-audit-entry]").count()) > 0 && (await A.locator("[data-audit-entry]", { hasText: "Demo" }).count()) === 0);
  await A.screenshot({ path: join(OUT, "admin-audit.png") });
  console.log("   blocked", blocked, "promoted", promoted, "demoted", demoted, "changed", changed, "signin", signin, "onlyAysel", onlyAysel);
  await A.goto(`${ws}/channel/c_0`);
  return blocked && promoted && demoted && changed && signin && onlyAysel;
});

// turn on 2FA from the account menu; returns { secret, codes }
async function enableMfa(p) {
  await p.getByRole("button", { name: "Account menu" }).click();
  await p.getByRole("menuitem", { name: "Two-factor authentication" }).click();
  await p.getByRole("button", { name: "Set up two-factor authentication" }).click();
  const secret = (await p.locator("[data-mfa-secret]").innerText()).replace(/\s/g, "");
  await p.getByLabel("Verification code").fill(totp(secret));
  await p.getByRole("button", { name: "Turn on" }).click();
  await p.locator("[data-mfa-recovery]").waitFor();
  const codes = await p.locator("[data-recovery-code]").allInnerTexts();
  await p.getByRole("button", { name: "I've saved them" }).click();
  return { secret, codes };
}
async function disableMfa(p, code) {
  await p.getByRole("button", { name: "Account menu" }).click();
  await p.getByRole("menuitem", { name: "Two-factor authentication" }).click();
  await p.getByRole("button", { name: "Turn off" }).click();
  await p.getByLabel("Confirmation code").fill(code);
  await p.getByRole("button", { name: "Turn off" }).click();
  return until(() => p.getByText("Two-factor authentication is off").first().isVisible());
}

await step("2FA: set up with an authenticator code → sign-in asks for the code (wrong one refused) → recovery code turns it off", async () => {
  await B.goto(`${ws}/channel/c_0`);
  await composer(B).waitFor();
  const { secret, codes } = await enableMfa(B);
  await B.getByRole("button", { name: "Account menu" }).click();
  await B.getByRole("menuitem", { name: "Sign out", exact: true }).click();
  await B.getByLabel("Email").waitFor();
  await login(B, "aysel@openping.local");
  const asked = await until(() => B.getByLabel("Authentication code").isVisible());
  expected400++;
  await B.getByLabel("Authentication code").fill("000000");
  await B.getByRole("button", { name: "Verify" }).click();
  const refused = await until(() => B.getByText("That code didn't work").isVisible());
  // the setup used this time step's code: the app's next code
  await B.getByLabel("Authentication code").fill(totp(secret, 1));
  await B.getByRole("button", { name: "Verify" }).click();
  const inside = await until(() => composer(B).isVisible().catch(() => false), 15000);
  await B.screenshot({ path: join(OUT, "mfa-in.png") });
  const off = await disableMfa(B, codes[0]);
  console.log("   codes", codes.length, "asked", asked, "refused", refused, "inside", inside, "off", off);
  return codes.length === 10 && asked && refused && inside && off;
});

await step("Admin › Security › Require 2FA: someone without it is stopped at a set-up screen; admin needs it on first", async () => {
  await A.goto(`${ws}/admin`);
  await adminNav(A, "Authentication").click();
  expected400++;
  await A.getByRole("switch", { name: "Require two-factor authentication" }).click();
  const needOwn = await until(() => A.getByText("Turn on two-factor authentication for your own account first").isVisible());
  const { codes } = await enableMfa(A);
  allow403 = true;
  await A.getByRole("switch", { name: "Require two-factor authentication" }).click();
  const on = await until(async () => (await A.getByRole("switch", { name: "Require two-factor authentication" }).getAttribute("aria-checked")) === "true");
  const listed = await until(() => A.locator("[data-without-mfa]").getByText("rauf@openping.local").isVisible());
  const C = await newUser("rauf");
  await login(C, "rauf@openping.local");
  const gated = await until(() => C.locator("[data-mfa-gate]").isVisible(), 15000);
  await C.screenshot({ path: join(OUT, "mfa-gate.png") });
  await A.getByRole("switch", { name: "Require two-factor authentication" }).click();
  const released = await until(async () => !(await C.locator("[data-mfa-gate]").isVisible()) && (await C.getByText("Search Acmecorp").isVisible()), 15000);
  await C.close();
  await A.waitForTimeout(1500);
  allow403 = false;
  const off = await disableMfa(A, codes[0]);
  console.log("   needOwn", needOwn, "on", on, "listed", listed, "gated", gated, "released", released, "off", off);
  return needOwn && on && listed && gated && released && off;
});

await step("Posting permissions: 'Only Workspace Admins' → members get a notice instead of the composer, may reply in threads until that's switched off; admins delete anyone's message", async () => {
  const name = `elan-${RUN}`;
  const id = await rpcIn(A, "channels.create", { workspaceId: "ws_main", name });
  await rpcIn(B, "channels.join", { id });
  const body = (t) => JSON.stringify({ ops: [{ insert: `${t}\n` }] });
  await A.goto(`${ws}/channel/${id}`);
  await A.getByRole("button", { name: "Channel details" }).click();
  await A.getByRole("button", { name: "settings", exact: true }).click();
  await A.getByLabel("Who can post").selectOption("admins");
  await A.keyboard.press("Escape");
  await B.goto(`${ws}/channel/${id}`);
  const notice = await until(() => B.locator("[data-admins-only-bar]").isVisible());
  const noComposer = (await composer(B).count()) === 0;
  expected400++;
  const refused = await rpcIn(B, "messages.create", { workspaceId: "ws_main", channelId: id, body: body("not allowed") });
  const serverRefused = typeof refused?.error === "string" && /Only Workspace Admins/.test(refused.error);
  const announce = `Elan ${RUN}`;
  const msgId = await rpcIn(A, "messages.create", { workspaceId: "ws_main", channelId: id, body: body(announce) });
  await B.goto(`${ws}/channel/${id}?parentMessageId=${msgId}`);
  const canReply = await until(() => B.locator('.ql-editor[data-placeholder="Reply..."]').isVisible());
  await A.getByRole("button", { name: "Channel details" }).click();
  await A.getByRole("button", { name: "settings", exact: true }).click();
  await A.getByLabel("Everyone can still reply in threads").click();
  await until(async () => !(await A.getByLabel("Everyone can still reply in threads").isChecked()));
  await A.keyboard.press("Escape");
  const locked = await until(() => B.locator("[data-replies-locked]").isVisible());
  await B.screenshot({ path: join(OUT, "admins-only.png") });
  // back to everyone; then an admin removes a member's message
  await rpcIn(A, "channels.setPosting", { id, posting: "everyone", threadReplies: true });
  await B.goto(`${ws}/channel/${id}`);
  const doomed = `Spam ${RUN}`;
  await send(B, doomed);
  await A.goto(`${ws}/channel/${id}`);
  await until(() => A.getByText(doomed).isVisible());
  await moreAction(A, doomed, /Delete message/);
  await A.getByRole("button", { name: "Confirm" }).click();
  const moderated = await until(async () => !(await B.getByText(doomed).isVisible()));
  console.log("   notice", notice, "noComposer", noComposer, "serverRefused", serverRefused, "canReply", canReply, "locked", locked, "moderated", moderated);
  return notice && noComposer && serverRefused && canReply && locked && moderated;
});

await step("Guest account: invited as a guest into one channel → sees only that channel and its people; can't join others or create channels", async () => {
  const chan = `guest-room-${RUN}`;
  const chanId = await rpcIn(A, "channels.create", { workspaceId: "ws_main", name: chan });
  const email = `guest-${RUN}@openping.local`;
  // invite from the UI: Invite as Guest, pick the channel
  await A.goto(`${ws}/channel/c_0`);
  await A.getByRole("button", { name: "Acmecorp", exact: true }).click();
  await A.getByRole("menuitem", { name: /Invite people/ }).click();
  await A.getByLabel("Invite as").selectOption("guest");
  await A.locator("[data-guest-channels]").getByText(chan).click();
  await A.getByLabel("Email addresses").fill(email);
  await A.getByRole("button", { name: "Invite", exact: true }).click();
  const pending = await until(() => A.locator(`[data-invite="${email}"]`).getByText("guest · pending").isVisible());
  await A.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).last().click();
  const token = ((await rpcIn(A, "invites.list", { workspaceId: "ws_main" })) ?? []).find((i) => i.email === email)?.token;
  const ctx = await browser.newContext({ viewport: { width: 1360, height: 820 } });
  const G = await ctx.newPage();
  try {
    await G.goto(`${BASE}/invite/${token}?email=${encodeURIComponent(email)}&signup=1`);
    await G.waitForURL(/\/auth/, { timeout: 30000 });
    await G.getByLabel("Full name").fill(`Guest ${RUN}`);
    await G.getByLabel("Password", { exact: true }).fill("demo12345");
    await G.getByLabel("Confirm password").fill("demo12345");
    await G.getByRole("button", { name: /create|sign up/i }).first().click();
    await G.waitForURL(/\/invite\//, { timeout: 30000 });
    await G.getByRole("button", { name: /^Join/ }).click();
    await G.waitForURL(/\/workspace\/ws_main/, { timeout: 30000 });
    const inRoom = await until(() => G.locator(`a[href$="/channel/${chanId}"]`).first().isVisible());
    const noGeneral = (await G.locator('a[href$="/channel/c_0"]').count()) === 0;
    const noAdd = (await G.getByText("Add channels").count()) === 0;
    const chans = (await G.evaluate(() => fetch("/api/rpc/channels.get", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ workspaceId: "ws_main" }) }).then((r) => r.json()))) ?? [];
    const onlyRoom = chans.length === 1 && chans[0]._id === chanId;
    const people = (await G.evaluate(() => fetch("/api/rpc/members.get", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ workspaceId: "ws_main" }) }).then((r) => r.json()))) ?? [];
    // the room has the admin who made it + the guest; Aysel isn't in it
    const fewPeople = people.length === 2 && !people.some((m) => m.user.email === "aysel@openping.local");
    const joinStatus = await G.evaluate(() => fetch("/api/rpc/channels.join", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "c_0" }) }).then((r) => r.status));
    const create = await G.evaluate(() => fetch("/api/rpc/channels.create", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ workspaceId: "ws_main", name: "nope-guest" }) }).then((r) => r.status));
    await G.screenshot({ path: join(OUT, "guest.png") });
    const gm = people.find((m) => m.user.email === email);
    await A.goto(`${ws}/admin`);
    const listedAsGuest = await until(async () => (await A.getByLabel(`Account type of Guest ${RUN}`).inputValue()) === "guest");
    if (gm) await rpcIn(A, "members.remove", { id: gm._id });
    console.log("   pending", pending, "inRoom", inRoom, "noGeneral", noGeneral, "noAdd", noAdd, "onlyRoom", onlyRoom, "fewPeople", fewPeople, "join", joinStatus, "create", create, "listedAsGuest", listedAsGuest);
    return pending && inRoom && noGeneral && noAdd && onlyRoom && fewPeople && joinStatus === 403 && create === 403 && listedAsGuest;
  } finally {
    await ctx.close();
  }
});

await step("Data retention + legal hold: 'Apply now' deletes old messages, except those of a person on legal hold", async () => {
  const id = await rpcIn(A, "channels.create", { workspaceId: "ws_main", name: `ret-${RUN}` });
  await rpcIn(B, "channels.join", { id });
  const body = (t) => JSON.stringify({ ops: [{ insert: `${t}\n` }] });
  const oldB = await rpcIn(B, "messages.create", { workspaceId: "ws_main", channelId: id, body: body(`old from Aysel ${RUN}`) });
  const oldA = await rpcIn(A, "messages.create", { workspaceId: "ws_main", channelId: id, body: body(`old from Demo ${RUN}`) });
  const fresh = await rpcIn(B, "messages.create", { workspaceId: "ws_main", channelId: id, body: body(`fresh ${RUN}`) });
  // pretend the first two were written 400 days ago
  sqlValue(`UPDATE messages SET created_at = created_at - 400::bigint * 86400000 WHERE id IN ('${oldB}', '${oldA}')`);
  await A.goto(`${ws}/admin`);
  await adminNav(A, "Retention & legal hold").click();
  await A.getByLabel("Person to hold").selectOption({ label: "Demo User" });
  await A.getByLabel("Hold reason").fill(`Matter ${RUN}`);
  await A.getByRole("button", { name: "Place hold" }).click();
  const held = await until(() => A.locator('[data-legal-hold="demo@openping.local"]').isVisible());
  await A.getByLabel("Channel message retention").selectOption("365");
  await A.getByRole("button", { name: "Apply now" }).click();
  await A.getByRole("button", { name: "Confirm" }).click();
  const applied = await until(() => A.getByText(/Deleted \d+ old message/).first().isVisible());
  await A.screenshot({ path: join(OUT, "retention.png") });
  const exists = (mid) => sqlValue(`SELECT count(*) FROM messages WHERE id = '${mid}'`) === "1";
  const bGone = !exists(oldB);
  const aKept = exists(oldA);
  const freshKept = exists(fresh);
  // people on hold can't be removed
  const demo = ((await rpcIn(A, "members.get", { workspaceId: "ws_main" })) ?? []).find((m) => m.user.email === "demo@openping.local");
  expected400++;
  const refused = await rpcIn(A, "members.remove", { id: demo._id });
  const removeBlocked = typeof refused?.error === "string" && /legal hold/.test(refused.error);
  // release + keep everything again
  await A.locator('[data-legal-hold="demo@openping.local"]').getByRole("button", { name: "Release" }).click();
  const released = await until(async () => (await A.locator("[data-legal-hold]").count()) === 0);
  await A.getByLabel("Channel message retention").selectOption("");
  const off = await until(async () => (await A.getByLabel("Channel message retention").inputValue()) === "");
  console.log("   held", held, "applied", applied, "bGone", bGone, "aKept", aKept, "freshKept", freshKept, "removeBlocked", removeBlocked, "released", released, "off", off);
  return held && applied && bGone && aKept && freshKept && removeBlocked && released && off;
});

await step("Compliance export: admin downloads a CSV with messages, DMs and deleted ones; members are refused", async () => {
  await A.goto(`${ws}/admin`);
  await adminNav(A, "Data export").click();
  await A.getByLabel("Export format", { exact: true }).selectOption("csv");
  const [dl] = await Promise.all([A.waitForEvent("download"), A.getByRole("link", { name: "Export", exact: true }).click()]);
  const file = join(OUT, "export.csv");
  await dl.saveAs(file);
  const csv = readFileSync(file, "utf8");
  const header = csv.includes("time,type,message_id,location,thread_of,author,email,text,edited_at,file");
  const hasMessage = csv.includes(`Salam hamıya ${RUN}`) || csv.includes(RUN);
  // "Delete own message" earlier in this run: kept as a deleted row
  const hasDeleted = csv.split("\n").some((l) => l.includes(",deleted,") && l.includes(`Silinəcək ${RUN}`));
  const hasDm = csv.includes('"DM: ');
  allow403 = true;
  const memberStatus = await B.evaluate(() => fetch("/api/admin/export?workspaceId=ws_main").then((r) => r.status));
  await B.waitForTimeout(300);
  allow403 = false;
  console.log("   header", header, "hasMessage", hasMessage, "hasDeleted", hasDeleted, "hasDm", hasDm, "memberStatus", memberStatus);
  return header && hasMessage && hasDeleted && hasDm && memberStatus === 403;
});

await step("Classification: admin adds a 'Confidential' label → a channel set to it shows the banner to members; new channels get the default", async () => {
  const label = `Confidential-${RUN}`;
  await A.goto(`${ws}/admin`);
  await adminNav(A, "Classification").click();
  await A.getByLabel("Label name").fill(label);
  await A.getByLabel("Label description").fill("Internal — do not share outside");
  await A.getByRole("radio", { name: "#e01e5a" }).click();
  await A.getByRole("button", { name: "Add label" }).click();
  const added = await until(() => A.locator(`[data-classification="${label}"]`).isVisible());
  const list = await rpcIn(A, "classifications.list", { workspaceId: "ws_main" });
  const labelId = list?.items?.find((c) => c.name === label)?.id;
  await A.getByLabel("Default classification").selectOption(labelId);
  await until(async () => (await rpcIn(A, "classifications.list", { workspaceId: "ws_main" }))?.defaultId === labelId);
  // a channel created now gets the default
  const id = await rpcIn(A, "channels.create", { workspaceId: "ws_main", name: `conf-${RUN}` });
  await rpcIn(B, "channels.join", { id });
  const got = await rpcIn(A, "channels.getById", { id });
  const defaulted = got?.classificationId === labelId;
  await B.goto(`${ws}/channel/${id}`);
  const banner = await until(() => B.locator(`[data-classification-banner="${label}"]`).isVisible());
  await B.screenshot({ path: join(OUT, "classification.png") });
  // admin clears it from channel settings → banner goes away live
  await A.goto(`${ws}/channel/${id}`);
  await A.getByRole("button", { name: "Channel details" }).click();
  await A.getByRole("button", { name: "settings", exact: true }).click();
  await A.getByLabel("Channel classification").selectOption("");
  await A.keyboard.press("Escape");
  const cleared = await until(async () => (await B.locator("[data-classification-banner]").count()) === 0);
  await rpcIn(A, "admin.classificationRemove", { workspaceId: "ws_main", id: labelId });
  console.log("   added", added, "defaulted", defaulted, "banner", banner, "cleared", cleared);
  return added && defaulted && banner && cleared;
});

await step("Sessions: 'Sign out of all other sessions' ends the other browser; admin 'Sign out' ends theirs; IP allowlist can't lock the admin out", async () => {
  const me = (p) => p.evaluate(() => fetch("/api/rpc/users.current", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).then((r) => r.json()));
  const c1 = await browser.newContext({ viewport: { width: 1360, height: 820 } });
  const c2 = await browser.newContext({ viewport: { width: 1360, height: 820 } });
  const R1 = await c1.newPage();
  const R2 = await c2.newPage();
  try {
    await login(R1, "rauf@openping.local");
    await login(R2, "rauf@openping.local");
    await R1.waitForURL(/workspace/);
    await R2.waitForURL(/workspace/);
    await R1.waitForTimeout(1100); // a new second: the other session was issued before it
    await R1.getByRole("button", { name: "Account menu" }).click();
    await R1.getByRole("menuitem", { name: "Sign out of all other sessions" }).click();
    await until(() => R1.getByText("Signed out of all other sessions").isVisible());
    const otherOut = (await me(R2)) === null;
    const thisIn = (await me(R1))?.email === "rauf@openping.local";
    // admin signs Rauf out everywhere
    await A.goto(`${ws}/admin`);
    await A.getByRole("button", { name: "Sign out Rauf Hasanov" }).click();
    const told = await until(() => A.getByText("Rauf Hasanov was signed out everywhere").isVisible());
    const allOut = (await me(R1)) === null;
    // IP allowlist: a list without the admin's own address is refused
    await adminNav(A, "Authentication").click();
    expected400++;
    await A.getByLabel("Allowed IP addresses").fill("10.0.0.0/8");
    await A.getByRole("button", { name: "Save addresses" }).click();
    const guarded = await until(() => A.getByText(/isn't in the list/).isVisible());
    await A.getByLabel("Allowed IP addresses").fill("127.0.0.0/8\n::1/128");
    await A.getByRole("button", { name: "Save addresses" }).click();
    const saved = await until(async () => (await rpcIn(A, "admin.sessionPolicy", { workspaceId: "ws_main" }))?.ipAllowlist?.length === 2);
    const stillWorks = Array.isArray(await rpcIn(B, "channels.get", { workspaceId: "ws_main" }));
    await rpcIn(A, "admin.setSessionPolicy", { workspaceId: "ws_main", sessionHours: null, ipAllowlist: [] });
    console.log("   otherOut", otherOut, "thisIn", thisIn, "told", told, "allOut", allOut, "guarded", guarded, "saved", saved, "stillWorks", stillWorks);
    return otherOut && thisIn && told && allOut && guarded && saved && stillWorks;
  } finally {
    await c1.close();
    await c2.close();
  }
});

await cleanup(B).catch(() => {});
await cleanup(A).catch(() => {});

await step("Incoming webhook: admin adds an app → a POST shows in #general with an APP tag; removing it stops the URL", async () => {
  await A.goto(`${ws}/admin`);
  await adminNav(A, "Webhooks").click();
  await A.getByLabel("App name").fill(`Monitoring ${RUN}`);
  await A.getByRole("button", { name: "Add webhook" }).click();
  const urlBox = A.getByLabel("Webhook URL");
  await urlBox.waitFor();
  const url = await urlBox.inputValue();
  const post = (text) =>
    fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }) });
  const ok = (await post(`Deploy *finished* ${RUN}`)).status === 200;
  await B.goto(`${ws}/channel/c_0`);
  const row = msg(B, `finished ${RUN}`);
  const shown = await until(() => row.isVisible());
  const tagged = await until(() => row.getByText("APP", { exact: true }).isVisible());
  const named = await row.getByText(`Monitoring ${RUN}`).isVisible();
  const boldOk = await row.locator("strong", { hasText: "finished" }).isVisible();
  const noText = (await post("   ")).status === 400;
  // remove → the URL stops working
  const card = A.locator("[data-webhook-row]", { hasText: `Monitoring ${RUN}` });
  await card.getByRole("button", { name: "Remove" }).click();
  await A.getByRole("button", { name: "Confirm" }).click();
  const gone = await until(async () => (await card.count()) === 0);
  const dead = (await post(`after ${RUN}`)).status === 404;
  // leave the channel clean
  for (const h of (await rpcIn(A, "search.messages", { workspaceId: "ws_main", query: `finished ${RUN}` })) ?? [])
    await rpcIn(A, "messages.remove", { id: h.message._id });
  console.log("   ok", ok, "shown", shown, "tagged", tagged, "named", named, "bold", boldOk, "noText", noText, "gone", gone, "dead", dead);
  return ok && shown && tagged && named && boldOk && noText && gone && dead;
});

await step("Sign out → back to sign-in", async () => {
  await A.screenshot({ path: join(OUT, "final.png") });
  await A.getByRole("button", { name: "Account menu" }).click();
  await A.getByRole("menuitem", { name: "Sign out", exact: true }).click();
  return until(() => A.url().endsWith("/auth"));
});

await browser.close();
const failed = results.filter(([ok]) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} passed. Console errors: ${errors.length}`);
errors.slice(0, 10).forEach((e) => console.log("  " + e));
process.exit(failed ? 1 : 0);
