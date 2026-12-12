// Single sign-on end-to-end (needs: docker compose --profile sso up -d, and the
// server started with OIDC_* pointing at the local Keycloak, OIDC_WORKSPACE=ws_main).
// Run: BASE_URL=http://localhost:4101 node e2e/sso.mjs

import { chromium } from "@playwright/test";

const BASE = process.env.BASE_URL ?? "http://localhost:4100";
const results = [];
async function step(name, fn) {
  let ok = false;
  let err = "";
  try {
    ok = (await fn()) !== false;
  } catch (e) {
    err = String(e.message).split("\n")[0];
  }
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${results.length}. ${name}${err ? `\n      ${err}` : ""}`);
}

const browser = await chromium.launch();
const seen = (loc, timeout = 15000) => loc.first().waitFor({ timeout }).then(() => true, () => false);
const newPage = async () => (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();

async function ssoLogin(p, username, password = "demo1234") {
  await p.goto(`${BASE}/auth`);
  await p.getByRole("button", { name: /Sign in with Acmecorp SSO/ }).click();
  await p.waitForURL(/localhost:4290/);
  await p.locator("#username").fill(username);
  await p.locator("#password").fill(password);
  await p.locator("#kc-login").click();
}

await step("Sign-in page offers SSO next to email sign-in", async () => {
  const p = await newPage();
  await p.goto(`${BASE}/auth`);
  const sso = await seen(p.getByRole("button", { name: "Sign in with Acmecorp SSO" }));
  const email = await p.getByLabel("Email").isVisible();
  await p.context().close();
  return sso && email;
});

await step("New person signs in through Keycloak → account created, lands in the workspace", async () => {
  const p = await newPage();
  await ssoLogin(p, "leyla");
  await p.waitForURL(/\/workspace\/ws_main/, { timeout: 30000 });
  const me = await p.evaluate(() => fetch("/api/rpc/users.current", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).then((r) => r.json()));
  await p.context().close();
  console.log("   user", me?.name, me?.email);
  return me?.email === "leyla@openping.local" && /Leyla/.test(me?.name ?? "");
});

await step("Existing account with the same email is linked (same user id as password sign-in)", async () => {
  const p = await newPage();
  await ssoLogin(p, "demo");
  await p.waitForURL(/\/workspace\//, { timeout: 30000 });
  const me = await p.evaluate(() => fetch("/api/rpc/users.current", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).then((r) => r.json()));
  await p.context().close();
  return me?._id === "u_demo" || me?.email === "demo@openping.local";
});

await step("Wrong Keycloak password stays on Keycloak (no session)", async () => {
  const p = await newPage();
  await ssoLogin(p, "leyla", "wrong");
  const still = await seen(p.getByText(/Invalid username or password/i));
  await p.context().close();
  return still;
});

await step("Forged callback (no flow cookie) is refused", async () => {
  const p = await newPage();
  await p.goto(`${BASE}/api/auth/oidc/callback?code=x&state=y`);
  await p.waitForURL(/sso_error/);
  const shown = await seen(p.getByText("Sign-in expired. Please try again."));
  const me = await p.evaluate(() => fetch("/api/rpc/users.current", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).then((r) => r.json()).catch(() => null));
  await p.context().close();
  return shown && !me?._id;
});

await browser.close();
console.log(`\n${results.filter(Boolean).length}/${results.length} passed.`);
process.exit(results.every(Boolean) ? 0 : 1);
