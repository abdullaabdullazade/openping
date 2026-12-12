// Direct SAML 2.0 sign-in end-to-end, with Keycloak as the SAML identity
// provider. Needs: docker compose --profile sso up -d, a SAML client
// "openping-saml" in the acmecorp realm (in infra/keycloak/acmecorp-realm.json;
// add it by hand on an older Keycloak volume), and the server started with
// SAML_SP_ENTITY_ID=openping-saml, SAML_ACS_URL=<BASE_URL>/api/auth/saml/acs,
// SAML_IDP_METADATA_URL=http://localhost:4290/realms/acmecorp/protocol/saml/descriptor,
// SAML_LABEL="Sign in with Acmecorp SAML", SAML_WORKSPACE=ws_main.
// Run: BASE_URL=http://localhost:4232 node e2e/saml.mjs

import { chromium } from "@playwright/test";

const BASE = process.env.BASE_URL ?? "http://localhost:4100";
const LABEL = process.env.SAML_LABEL ?? "Sign in with Acmecorp SAML";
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
const me = (p) =>
  p.evaluate(() =>
    fetch("/api/rpc/users.current", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })
      .then((r) => r.json())
      .catch(() => null)
  );

// what the browser posted to our ACS: the SAMLResponse and the flow cookie
let captured = null;

async function samlLogin(p, username, password = "demo1234", capture = false) {
  if (capture) {
    await p.route("**/api/auth/saml/acs", async (route) => {
      const req = route.request();
      captured = { body: new URLSearchParams(req.postData() ?? "").get("SAMLResponse"), cookie: (await req.allHeaders()).cookie ?? "" };
      await route.continue();
    });
  }
  await p.goto(`${BASE}/auth`);
  await p.getByRole("button", { name: LABEL }).click();
  await p.waitForURL(/localhost:4290/);
  await p.locator("#username").fill(username);
  await p.locator("#password").fill(password);
  await p.locator("#kc-login").click();
}

/** POST a SAMLResponse to the ACS as a browser would; returns the redirect target. */
async function postAcs(body, cookie) {
  const ctx = await browser.newContext();
  const res = await ctx.request.post(`${BASE}/api/auth/saml/acs`, {
    form: { SAMLResponse: body },
    headers: cookie ? { cookie } : {},
    maxRedirects: 0,
  });
  const location = res.headers()["location"] ?? "";
  const session = (res.headers()["set-cookie"] ?? "").includes("os_session=ey");
  await ctx.close();
  return { location, session };
}

await step("Sign-in page offers SAML sign-in", async () => {
  const p = await newPage();
  await p.goto(`${BASE}/auth`);
  const ok = await seen(p.getByRole("button", { name: LABEL }));
  await p.context().close();
  return ok;
});

await step("SP metadata is published", async () => {
  const p = await newPage();
  const res = await p.request.get(`${BASE}/api/auth/saml/metadata`);
  const xml = await res.text();
  await p.context().close();
  return res.ok() && xml.includes('entityID="openping-saml"') && xml.includes("/api/auth/saml/acs");
});

await step("New person signs in through Keycloak SAML → account created, lands in the workspace", async () => {
  const p = await newPage();
  await samlLogin(p, "leyla", "demo1234", true);
  await p.waitForURL(/\/workspace\/ws_main/, { timeout: 30000 });
  const u = await me(p);
  await p.context().close();
  console.log("   user", u?.name, u?.email);
  return u?.email === "leyla@openping.local" && /Leyla/.test(u?.name ?? "");
});

await step("Existing account with the same email is linked (same user id as password sign-in)", async () => {
  const p = await newPage();
  await samlLogin(p, "demo");
  await p.waitForURL(/\/workspace\//, { timeout: 30000 });
  const u = await me(p);
  await p.context().close();
  return u?._id === "u_demo";
});

await step("Captured response replayed with its flow cookie is refused (one-time assertion)", async () => {
  if (!captured?.body) throw new Error("nothing captured");
  const r = await postAcs(captured.body, captured.cookie);
  return /sso_error/.test(r.location) && !r.session;
});

await step("Tampered response (email changed inside the signed assertion) is refused", async () => {
  const xml = Buffer.from(captured.body, "base64").toString("utf8");
  const forged = xml.replaceAll("leyla@openping.local", "demo@openping.local");
  if (forged === xml) throw new Error("email not found in response");
  const r = await postAcs(Buffer.from(forged).toString("base64"), captured.cookie);
  return /sso_error/.test(r.location) && !r.session;
});

await step("Unsolicited response (no flow cookie) is refused", async () => {
  const r = await postAcs(captured.body, "");
  return /sso_error=Sign-in%20expired/.test(r.location) && !r.session;
});

await step("Wrong Keycloak password stays on Keycloak (no session)", async () => {
  const p = await newPage();
  await samlLogin(p, "leyla", "wrong");
  const still = await seen(p.getByText(/Invalid username or password/i));
  await p.context().close();
  return still;
});

if (process.env.SAML_CAPTURE && captured) {
  const { writeFileSync } = await import("node:fs");
  writeFileSync(process.env.SAML_CAPTURE, Buffer.from(captured.body, "base64"));
  console.log("   saved response to", process.env.SAML_CAPTURE);
}

await browser.close();
console.log(`\n${results.filter(Boolean).length}/${results.length} passed.`);
process.exit(results.every(Boolean) ? 0 : 1);
