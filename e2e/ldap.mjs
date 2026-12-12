// AD / LDAP group sync end-to-end against the demo directory.
// Needs: docker compose --profile ldap up -d, and the server started with
//   LDAP_URL=ldap://127.0.0.1:4389 LDAP_BIND_DN=cn=openping-sync,dc=openping,dc=local
//   LDAP_BIND_PASSWORD=dev-ldap-sync LDAP_BASE_DN=dc=openping,dc=local
//   LDAP_ATTR_DISABLED=employeeType LDAP_SYNC_INTERVAL_MINS=0
// It edits the directory with ldapmodify inside the container and checks the
// database with psql inside the postgres container (DB_NAME, default openping).
// Run: BASE_URL=http://localhost:4100 node e2e/ldap.mjs

import { execFileSync } from "node:child_process";
import { request } from "@playwright/test";

const BASE = process.env.BASE_URL ?? "http://localhost:4100";
const DB = process.env.DB_NAME ?? "openping";
const WS = "ws_main";
const DIR = "dc=openping,dc=local";
const GROUP_USERS = `cn=openping-users,ou=groups,${DIR}`;
const GROUP_CREDIT = `cn=credit-dept,ou=groups,${DIR}`;
const dn = (uid) => `uid=${uid},ou=people,${DIR}`;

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

const env = { ...process.env, MSYS_NO_PATHCONV: "1" };
function ldapModify(ldif) {
  execFileSync(
    "docker",
    ["compose", "exec", "-T", "openldap", "ldapmodify", "-x", "-H", "ldap://localhost", "-D", `cn=admin,${DIR}`, "-w", "dev-ldap-admin"],
    { input: ldif, env, stdio: ["pipe", "pipe", "pipe"] }
  );
}
const setMember = (group, uid, add) =>
  ldapModify(`dn: ${group}\nchangetype: modify\n${add ? "add" : "delete"}: member\nmember: ${dn(uid)}\n`);
const setType = (uid, type) => ldapModify(`dn: ${dn(uid)}\nchangetype: modify\nreplace: employeeType\nemployeeType: ${type}\n`);
const tryRun = (fn) => {
  try {
    fn();
  } catch {
    /* already in that state */
  }
};

function sql(query) {
  return execFileSync("docker", ["exec", "openping-postgres-1", "psql", "-U", "openping", "-d", DB, "-At", "-c", query], { env })
    .toString()
    .trim();
}
const memberOf = (email) =>
  sql(`SELECT m.role FROM members m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = '${WS}' AND u.email = '${email}'`);
const inChannel = (email, ch) =>
  sql(`SELECT count(*) FROM channel_members cm JOIN members m ON m.id = cm.member_id JOIN users u ON u.id = m.user_id
        WHERE cm.channel_id = '${ch}' AND u.email = '${email}'`) === "1";

const api = await request.newContext({ baseURL: BASE });
const rpc = async (name, args = {}) => {
  const r = await api.post(`/api/rpc/${name}`, { data: { workspaceId: WS, ...args } });
  const body = await r.json();
  if (!r.ok()) throw new Error(`${name}: ${body.error}`);
  return body;
};

// start from the seed state
tryRun(() => setMember(GROUP_USERS, "kamran", false));
tryRun(() => setMember(GROUP_CREDIT, "leyla", true));
tryRun(() => setType("leyla", "staff"));
const channels = Object.fromEntries(sql(`SELECT name, id FROM channels WHERE workspace_id = '${WS}'`).split("\n").map((l) => l.split("|")));
const IT = channels["it-dəstək"];
const CREDIT = channels["kredit-şöbəsi"];

await step("Admin signs in; directory sync is on", async () => {
  const r = await api.post("/api/auth/signin", { data: { email: "demo@openping.local", password: "demo1234" } });
  if (!r.ok()) throw new Error(`signin ${r.status()}`);
  const s = await rpc("ldap.status");
  return s.enabled === true && /4389/.test(s.server);
});

await step("Directory groups can be browsed", async () => {
  const groups = await rpc("ldap.searchGroups", { query: "openping" });
  return groups.some((g) => g.dn === GROUP_USERS) && !groups.some((g) => g.dn === GROUP_CREDIT);
});

await step("Map groups: openping-users → workspace + #it-dəstək, credit-dept → #kredit-şöbəsi", async () => {
  for (const m of (await rpc("ldap.status")).maps) await rpc("ldap.removeMap", { id: m.id });
  await rpc("ldap.saveMap", { groupDn: GROUP_USERS, role: "member", channelIds: [IT] });
  await rpc("ldap.saveMap", { groupDn: "CN=Credit-Dept, OU=Groups, DC=openping, DC=local", role: "member", channelIds: [CREDIT] });
  const maps = (await rpc("ldap.status")).maps;
  // stored normalized
  return maps.length === 2 && maps.some((m) => m.groupDn === GROUP_CREDIT);
});

await step("Mapping a group twice is refused", async () => {
  try {
    await rpc("ldap.saveMap", { groupDn: GROUP_USERS, role: "admin", channelIds: [] });
    return false;
  } catch (e) {
    return /already mapped/.test(e.message);
  }
});

await step("Add: kamran joins the AD group → after sync he has an account, membership and channel", async () => {
  setMember(GROUP_USERS, "kamran", true);
  const s = await rpc("ldap.syncNow");
  console.log("   summary", JSON.stringify(s));
  const pw = sql("SELECT password_hash FROM users WHERE email = 'kamran@openping.local'");
  return memberOf("kamran@openping.local") === "member" && inChannel("kamran@openping.local", IT) && pw === "!sso";
});

await step("Channel mapping applies to existing members too (leyla → #kredit-şöbəsi)", async () =>
  inChannel("leyla@openping.local", CREDIT)
);

await step("Sync is idempotent (second run changes nothing)", async () => {
  const s = await rpc("ldap.syncNow");
  return s.added === 0 && s.removed === 0 && s.channelAdds === 0 && s.channelRemovals === 0 && s.provisioned === 0;
});

await step("Remove: kamran leaves the AD group → the synced membership is removed", async () => {
  setMember(GROUP_USERS, "kamran", false);
  const s = await rpc("ldap.syncNow");
  return s.removed === 1 && memberOf("kamran@openping.local") === "";
});

await step("Remove from a channel group only removes the synced channel membership", async () => {
  setMember(GROUP_CREDIT, "leyla", false);
  const s = await rpc("ldap.syncNow");
  // leyla's own (hand-made / SSO) workspace membership stays
  return s.channelRemovals >= 1 && !inChannel("leyla@openping.local", CREDIT) && memberOf("leyla@openping.local") !== "";
});

await step("Disabled in the directory → account deactivated and signed out; enabled again → reactivated", async () => {
  setType("leyla", "disabled");
  const s1 = await rpc("ldap.syncNow");
  const off = sql("SELECT deactivated_by FROM users WHERE email = 'leyla@openping.local'");
  setType("leyla", "staff");
  const s2 = await rpc("ldap.syncNow");
  const on = sql("SELECT coalesce(deactivated_by, 'active') FROM users WHERE email = 'leyla@openping.local'");
  return s1.deactivated === 1 && off === "ldap" && s2.reactivated === 1 && on === "active";
});

await step("Every change is in the audit log", async () => {
  const actions = sql("SELECT DISTINCT action FROM audit_log WHERE action LIKE 'ldap.%' ORDER BY 1").split("\n");
  console.log("   ", actions.join(" "));
  return ["ldap.member_added", "ldap.member_removed", "ldap.channel_added", "ldap.channel_removed", "ldap.user_deactivated", "ldap.user_reactivated", "ldap.user_provisioned"].every((a) => actions.includes(a));
});

await step("Run history shows the syncs", async () => {
  const s = await rpc("ldap.status");
  return s.runs.length >= 5 && s.runs[0].ok === true && s.runs[0].trigger === "admin";
});

await step("A mapped group missing from the directory is reported and blocks removals", async () => {
  await rpc("ldap.saveMap", { groupDn: `cn=no-such-group,ou=groups,${DIR}`, role: "member", channelIds: [] });
  const s = await rpc("ldap.syncNow");
  const run = (await rpc("ldap.status")).runs[0];
  return s.missingGroups.length === 1 && s.removed === 0 && run.ok === false && /not found/.test(run.error);
});

// back to the seed state
tryRun(() => setMember(GROUP_CREDIT, "leyla", true));
for (const m of (await rpc("ldap.status")).maps) await rpc("ldap.removeMap", { id: m.id });

await api.dispose();
console.log(`\n${results.filter(Boolean).length}/${results.length} passed.`);
process.exit(results.every(Boolean) ? 0 : 1);
