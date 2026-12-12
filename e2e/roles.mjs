// Roles & permissions, terms of service and the announcement banner, over the
// HTTP RPC API. Everything happens in a fresh workspace made by fresh accounts,
// so it doesn't touch existing data (password sign-up must be on).
// Run: BASE_URL=http://127.0.0.1:4241 node e2e/roles.mjs
//      (BASE_URL = the Rust server or the web app that proxies /api)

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

const tag = Date.now().toString(36);
async function account(name) {
  const email = `${name}-${tag}@roles-e2e.test`;
  const r = await fetch(`${BASE}/api/auth/signup`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: `${name} ${tag}`, email, password: "roles-e2e-pass-1" }),
  });
  if (!r.ok) throw new Error(`signup ${name}: ${r.status} ${await r.text()}`);
  const cookie = (r.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
  const call = async (fn, args = {}) => {
    const res = await fetch(`${BASE}/api/rpc/${fn}`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify(args),
    });
    const text = await res.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return { status: res.status, body };
  };
  // throws unless 2xx
  const ok = async (fn, args) => {
    const r = await call(fn, args);
    if (r.status >= 300) throw new Error(`${name} ${fn}: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body;
  };
  return { name, email, cookie, call, ok };
}
const denied = (r) => r.status === 403;
const delta = (text) => JSON.stringify({ ops: [{ insert: `${text}\n` }] });

// ---- setup: owner + workspace + people ---------------------------------------------
const owner = await account("owner");
const ws = await owner.ok("workspaces.create", { name: `Roles e2e ${tag}` });
const { joinCode } = await owner.ok("workspaces.getById", { id: ws });
const [alice, bob, carol, dave] = await Promise.all(["alice", "bob", "carol", "dave"].map(account));
for (const u of [alice, bob, carol, dave]) await u.ok("workspaces.join", { workspaceId: ws, joinCode });
const members = await owner.ok("members.get", { workspaceId: ws });
const idOf = (u) => members.find((m) => m.user.email === u.email)._id;
const general = (await owner.ok("channels.get", { workspaceId: ws })).find((c) => c.name === "general")._id;
const perms = async (u) => (await u.ok("members.current", { workspaceId: ws })).permissions.sort();
const MEMBER_DEFAULTS = ["add_channel_members", "add_emoji", "create_private_channel", "create_public_channel", "create_user_groups"];

// ---- A. roles ------------------------------------------------------------------------
await step("Owner (Workspace Admin) has every permission, plain members the old defaults", async () => {
  const o = await perms(owner);
  const c = await perms(carol);
  return o.includes("manage_roles") && o.includes("export_data") && o.length >= 26 && JSON.stringify(c) === JSON.stringify(MEMBER_DEFAULTS);
});

await step("A plain member is refused admin actions (audit log, export, roles, security)", async () => {
  const ex = await fetch(`${BASE}/api/admin/export?workspaceId=${ws}`, { headers: { cookie: carol.cookie } });
  return (
    denied(await carol.call("admin.auditLog", { workspaceId: ws })) &&
    ex.status === 403 &&
    denied(await carol.call("roles.list", { workspaceId: ws })) &&
    denied(await carol.call("admin.security", { workspaceId: ws }))
  );
});

let compliance;
await step("Custom role 'Compliance officer' grants exactly its permissions", async () => {
  compliance = await owner.ok("roles.create", {
    workspaceId: ws,
    name: "Compliance officer",
    description: "Audit, export, legal hold",
    permissions: ["view_audit_log", "export_data", "manage_legal_hold"],
  });
  await owner.ok("members.setRoles", { memberId: idOf(alice), roleIds: [compliance] });
  const p = await perms(alice);
  const want = [...MEMBER_DEFAULTS, "export_data", "manage_legal_hold", "view_audit_log"].sort();
  const me = await alice.ok("members.current", { workspaceId: ws });
  return JSON.stringify(p) === JSON.stringify(want) && me.customRoles?.[0]?.name === "Compliance officer";
});

await step("Compliance officer can read the audit log, export and place a legal hold", async () => {
  const log = await alice.call("admin.auditLog", { workspaceId: ws });
  const ex = await fetch(`${BASE}/api/admin/export?workspaceId=${ws}&format=csv`, { headers: { cookie: alice.cookie } });
  const hold = await alice.call("admin.holdAdd", { workspaceId: ws, memberId: idOf(carol), reason: "Matter 42" });
  const ret = await alice.call("admin.retention", { workspaceId: ws });
  return log.status === 200 && ex.status === 200 && hold.status === 200 && ret.status === 200 && ret.body.holds.length === 1;
});

await step("…but nothing else (retention policy, security, members, roles, webhooks, channels)", async () => {
  const checks = await Promise.all([
    alice.call("admin.setRetention", { workspaceId: ws, retentionDays: 30, dmRetentionDays: null }),
    alice.call("admin.security", { workspaceId: ws }),
    alice.call("members.update", { id: idOf(carol), role: "guest" }),
    alice.call("roles.create", { workspaceId: ws, name: "Mine", permissions: [] }),
    alice.call("webhooks.list", { workspaceId: ws }),
    alice.call("channels.setPosting", { id: general, posting: "admins", threadReplies: true }),
    alice.call("workspaces.update", { id: ws, name: "hijacked" }),
  ]);
  return checks.every(denied);
});

await step("The role and its assignment are in the audit log", async () => {
  const log = await owner.ok("admin.auditLog", { workspaceId: ws, q: "roles" });
  const actions = log.items.map((e) => e.action);
  return actions.includes("roles.create") && actions.includes("members.roles_changed");
});

let helpdesk;
await step("Helpdesk (manage_members + manage_roles) can't grant what it doesn't hold", async () => {
  helpdesk = await owner.ok("roles.create", { workspaceId: ws, name: "Helpdesk", permissions: ["manage_members", "manage_roles"] });
  await owner.ok("members.setRoles", { memberId: idOf(bob), roleIds: [helpdesk] });
  const r1 = await bob.call("roles.create", { workspaceId: ws, name: "Sneaky", permissions: ["export_data"] });
  const r2 = await bob.call("members.setRoles", { memberId: idOf(carol), roleIds: [compliance] });
  const r3 = await bob.call("members.setRoles", { memberId: idOf(bob), roleIds: [helpdesk, compliance] });
  const r4 = await bob.call("roles.update", { workspaceId: ws, id: helpdesk, permissions: ["manage_members", "manage_roles", "manage_security"] });
  const r5 = await bob.call("roles.update", { workspaceId: ws, id: "member", permissions: [...MEMBER_DEFAULTS, "view_audit_log"] });
  const r6 = await bob.call("members.update", { id: idOf(carol), role: "admin" });
  console.log("    ", [r1, r2, r3, r4, r5, r6].map((r) => r.status).join(" "));
  return [r1, r2, r3, r4, r5, r6].every(denied);
});

await step("Helpdesk can't demote or remove someone with more permissions (the admin, the compliance officer)", async () => {
  const r1 = await bob.call("members.update", { id: idOf(owner), role: "member" });
  const r2 = await bob.call("members.update", { id: idOf(alice), role: "guest" });
  const r3 = await bob.call("members.remove", { id: idOf(alice) });
  const r4 = await bob.call("members.setRoles", { memberId: idOf(alice), roleIds: [] });
  console.log("    ", [r1, r2, r3, r4].map((r) => `${r.status}`).join(" "));
  return [r2, r3, r4].every(denied) && r1.status >= 400;
});

await step("…but can do what it holds: a role within its permissions, change a plain member", async () => {
  const mine = await bob.call("roles.create", { workspaceId: ws, name: "Junior helpdesk", permissions: ["manage_members"] });
  const assign = await bob.call("members.setRoles", { memberId: idOf(dave), roleIds: [mine.body] });
  const guest = await bob.call("members.update", { id: idOf(dave), role: "guest" });
  const back = await bob.call("members.update", { id: idOf(dave), role: "member" });
  const daveRoles = (await dave.ok("members.current", { workspaceId: ws })).customRoles;
  // becoming a guest stripped the extra role
  return mine.status === 200 && assign.status === 200 && guest.status === 200 && back.status === 200 && daveRoles.length === 0;
});

await step("Built-in admin/guest roles can't be edited; unknown permissions are rejected", async () => {
  const a = await owner.call("roles.update", { workspaceId: ws, id: "admin", permissions: [] });
  const g = await owner.call("roles.update", { workspaceId: ws, id: "guest", permissions: ["export_data"] });
  const u = await owner.call("roles.create", { workspaceId: ws, name: "Root", permissions: ["superuser"] });
  const n = await owner.call("roles.create", { workspaceId: ws, name: "admin", permissions: [] });
  return a.status === 400 && g.status === 400 && u.status === 400 && n.status === 400;
});

await step("The last holder of manage_roles can't give it up", async () => {
  // bob (Helpdesk) also holds manage_roles; take it away first, then the owner is the last one
  await owner.ok("members.setRoles", { memberId: idOf(bob), roleIds: [] });
  const self = await owner.call("members.update", { id: idOf(owner), role: "member" });
  console.log("    ", self.status, self.body.error);
  return self.status === 400 && /must keep/.test(self.body.error) && (await perms(owner)).includes("manage_roles");
});

await step("Editing the built-in Member role changes every member (and only within your permissions)", async () => {
  await owner.ok("roles.update", { workspaceId: ws, id: "member", permissions: ["create_public_channel"] });
  const priv = await carol.call("channels.create", { workspaceId: ws, name: `priv-${tag}`, isPrivate: true });
  const pub = await carol.call("channels.create", { workspaceId: ws, name: `pub-${tag}` });
  await owner.ok("roles.update", { workspaceId: ws, id: "member", permissions: MEMBER_DEFAULTS });
  return denied(priv) && pub.status === 200;
});

// ---- guests ----------------------------------------------------------------------------
const guest = await account("guest");
await step("Guests stay restricted: no permissions, no custom roles, no channel creation", async () => {
  const inv = await owner.ok("invites.create", { workspaceId: ws, emails: [guest.email], role: "guest", channelIds: [general] });
  await guest.ok("invites.accept", { token: inv[0].token });
  const gid = (await guest.ok("members.current", { workspaceId: ws }))._id;
  const p = await perms(guest);
  const roleForGuest = await owner.call("members.setRoles", { memberId: gid, roleIds: [compliance] });
  const create = await guest.call("channels.create", { workspaceId: ws, name: `g-${tag}` });
  const audit = await guest.call("admin.auditLog", { workspaceId: ws });
  const emoji = await guest.call("emoji.add", { workspaceId: ws, name: "x", fileId: "nope" });
  const chans = await guest.ok("channels.get", { workspaceId: ws });
  return p.length === 0 && roleForGuest.status === 400 && denied(create) && denied(audit) && denied(emoji) && chans.length === 1;
});

// ---- channel overrides ----------------------------------------------------------------
await step("Per-channel overrides: no reactions / @channel / thread replies for members, moderators exempt", async () => {
  const root = await owner.ok("messages.create", { workspaceId: ws, channelId: general, body: delta("Quarter close today") });
  const bad = await carol.call("channels.setPermissions", { id: general, deniedActions: ["reactions"] });
  await owner.ok("channels.setPermissions", { id: general, deniedActions: ["reactions", "mention_channel", "thread_replies"] });
  const react = await carol.call("reactions.toggle", { messageId: root, value: "👍" });
  const shout = await carol.call("messages.create", { workspaceId: ws, channelId: general, body: delta("@channel lunch?") });
  const reply = await carol.call("messages.create", { workspaceId: ws, channelId: general, parentMessageId: root, body: delta("ok") });
  const replyNoChannel = await carol.call("messages.create", { workspaceId: ws, parentMessageId: root, body: delta("ok") });
  const plain = await carol.call("messages.create", { workspaceId: ws, channelId: general, body: delta("hello") });
  const ownerReact = await owner.call("reactions.toggle", { messageId: root, value: "👍" });
  const ch = await carol.ok("channels.getById", { id: general });
  await owner.ok("channels.setPermissions", { id: general, deniedActions: [] });
  const after = await carol.call("reactions.toggle", { messageId: root, value: "👍" });
  console.log("    ", [bad, react, shout, reply, replyNoChannel, plain, ownerReact, after].map((r) => r.status).join(" "));
  return (
    denied(bad) && react.status === 400 && shout.status === 400 && reply.status === 400 && replyNoChannel.status === 400 &&
    plain.status === 200 && ownerReact.status === 200 && after.status === 200 && ch.deniedActions.length === 3
  );
});

await step("Deleting other people's messages follows delete_others_messages", async () => {
  const msg = await carol.ok("messages.create", { workspaceId: ws, channelId: general, body: delta("delete me") });
  const before = await alice.call("messages.remove", { id: msg });
  const mod = await owner.ok("roles.create", { workspaceId: ws, name: "Moderator", permissions: ["delete_others_messages"] });
  await owner.ok("members.setRoles", { memberId: idOf(alice), roleIds: [compliance, mod] });
  const after = await alice.call("messages.remove", { id: msg });
  return denied(before) && after.status === 200;
});

// ---- B. terms of service -----------------------------------------------------------------
let v1;
await step("Publishing terms blocks everyone else with code terms_required", async () => {
  const r = await owner.ok("admin.setTerms", { workspaceId: ws, body: "# Acceptable use\n\n- Be **kind**\n- Messages are retained" });
  v1 = r.version;
  const blocked = await carol.call("channels.get", { workspaceId: ws });
  const send = await carol.call("messages.create", { workspaceId: ws, channelId: general, body: delta("hi") });
  const ownerOk = await owner.call("channels.get", { workspaceId: ws });
  return v1 >= 1 && blocked.status === 403 && blocked.body.code === "terms_required" && send.body.code === "terms_required" && ownerOk.status === 200;
});

await step("The terms and the member row stay readable while blocked", async () => {
  const t = await carol.ok("terms.get", { workspaceId: ws });
  const me = await carol.ok("members.current", { workspaceId: ws });
  const w = await carol.ok("workspaces.getById", { id: ws });
  return t.version === v1 && !t.accepted && /Acceptable use/.test(t.body) && me.termsPending === true && w?._id === ws;
});

await step("Accepting needs the current version, then the workspace works again", async () => {
  const wrong = await carol.call("terms.accept", { workspaceId: ws, version: v1 + 5 });
  await carol.ok("terms.accept", { workspaceId: ws, version: v1 });
  const works = await carol.call("channels.get", { workspaceId: ws });
  const me = await carol.ok("members.current", { workspaceId: ws });
  return wrong.status === 400 && works.status === 200 && me.termsPending === false;
});

await step("A new version asks again; acceptances (user, version, time, IP) are recorded and in the audit log", async () => {
  const r = await owner.ok("admin.setTerms", { workspaceId: ws, body: "# Acceptable use v2" });
  const blocked = await carol.call("channels.get", { workspaceId: ws });
  await carol.ok("terms.accept", { workspaceId: ws, version: r.version });
  const rec = await owner.ok("admin.termsAcceptances", { workspaceId: ws });
  const mine = rec.items.filter((x) => x.email === carol.email).map((x) => x.version).sort();
  await alice.ok("terms.accept", { workspaceId: ws, version: r.version });
  const viaCompliance = await alice.call("admin.termsAcceptances", { workspaceId: ws }); // view_audit_log may read it
  const log = await owner.ok("admin.auditLog", { workspaceId: ws, q: "terms.accept" });
  return (
    blocked.body.code === "terms_required" && JSON.stringify(mine) === JSON.stringify([v1, r.version]) &&
    rec.items.every((x) => x.acceptedAt > 0) && rec.pending.some((p) => p.email === bob.email) &&
    viaCompliance.status === 200 && log.items.some((e) => e.action === "terms.accept")
  );
});

await step("Only manage_terms can publish; empty text turns the terms off", async () => {
  const notAllowed = await carol.call("admin.setTerms", { workspaceId: ws, body: "mine" });
  await owner.ok("admin.setTerms", { workspaceId: ws, body: "" });
  const bobWorks = await bob.call("channels.get", { workspaceId: ws });
  const t = await bob.ok("terms.get", { workspaceId: ws });
  return denied(notAllowed) && bobWorks.status === 200 && t.version === 0 && t.accepted;
});

// ---- announcement banner -----------------------------------------------------------------
await step("Banner: validated, shown to members, removable; only manage_announcements may set it", async () => {
  const js = await owner.call("admin.setBanner", { workspaceId: ws, body: "x", severity: "info", linkUrl: "javascript:alert(1)", dismissible: true });
  const order = await owner.call("admin.setBanner", { workspaceId: ws, body: "x", severity: "info", startsAt: 2000, endsAt: 1000, dismissible: true });
  const member = await carol.call("admin.setBanner", { workspaceId: ws, body: "x", severity: "info", dismissible: true });
  await owner.ok("admin.setBanner", {
    workspaceId: ws, body: "Scheduled maintenance tonight", severity: "warning", linkUrl: "https://intranet.example/maint",
    linkText: "Details", dismissible: false,
  });
  const seen = await carol.ok("banner.get", { workspaceId: ws });
  await owner.ok("admin.setBanner", { workspaceId: ws, body: "Old news", severity: "info", endsAt: Date.now() - 1000, dismissible: true });
  const ended = await carol.ok("banner.get", { workspaceId: ws });
  await owner.ok("admin.clearBanner", { workspaceId: ws });
  const gone = await carol.ok("banner.get", { workspaceId: ws });
  return (
    js.status === 400 && order.status === 400 && denied(member) && seen.severity === "warning" && seen.dismissible === false &&
    seen.linkText === "Details" && ended === null && gone === null
  );
});

await step("Banner changes reach open clients live (Hub invalidate over the WebSocket)", async () => {
  const t = await fetch(`${BASE}/api/auth/ws-ticket`, { method: "POST", headers: { cookie: carol.cookie, "content-type": "application/json" }, body: "{}" });
  const { ticket } = await t.json();
  const wsUrl = process.env.WS_URL ?? `${BASE.replace(/^http/, "ws")}/api/ws`;
  // the server only accepts sockets from ALLOWED_ORIGINS (Node's WebSocket takes extra headers)
  const origin = process.env.ORIGIN ?? "http://localhost:4100";
  const sock = new WebSocket(`${wsUrl}?ticket=${encodeURIComponent(ticket)}`, { headers: { origin } });
  await new Promise((ok, no) => {
    sock.onopen = ok;
    sock.onerror = () => no(new Error("websocket failed"));
  });
  const got = new Promise((ok) => {
    sock.onmessage = (ev) => {
      try {
        if (JSON.parse(ev.data).type === "invalidate") ok(true);
      } catch {
        /* ignore */
      }
    };
    setTimeout(() => ok(false), 4000);
  });
  await owner.ok("admin.setBanner", { workspaceId: ws, body: "Live update", severity: "critical", dismissible: true });
  const live = await got;
  sock.close();
  const b = await carol.ok("banner.get", { workspaceId: ws });
  await owner.ok("admin.clearBanner", { workspaceId: ws });
  return live && b.body === "Live update";
});

// clean up: the e2e workspace goes away
await owner.ok("workspaces.remove", { id: ws });

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} passed`);
process.exit(passed === results.length ? 0 : 1);
