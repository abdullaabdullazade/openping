// Huddle recording end to end: join a huddle, publish a synthetic audio track
// into its LiveKit room (livekit-cli load-test in a container on LiveKit's
// network), wait until the recording is live, record ~10 s, stop, and check
// the file (OGG audio, or MP4 with RECORDING_VIDEO=true) lands in storage and is
// posted in the channel. Also: only participants can record, the admin switch.
// Needs: LIVEKIT_CONFIG=livekit-recording.yaml docker compose --profile recording up -d
// and the server with HUDDLE_RECORDING=local. Demo seed.
// Run: BASE_URL=http://localhost:4200 LIVEKIT_CONTAINER=openping-livekit-1 [VIDEO=1] node e2e/huddle-recording.mjs

import { spawn } from "node:child_process";

const BASE = process.env.BASE_URL ?? "http://localhost:4100";
const LK_CONTAINER = process.env.LIVEKIT_CONTAINER ?? "openping-livekit-1";
const LK_KEY = process.env.LIVEKIT_API_KEY ?? "devkey";
const LK_SECRET = process.env.LIVEKIT_API_SECRET ?? "openping-dev-secret-change-me-0123456789";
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
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

async function signin(email) {
  const r = await fetch(`${BASE}/api/auth/signin`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: "demo1234" }),
  });
  return (r.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
}
const call = (cookie, name, args) =>
  fetch(`${BASE}/api/rpc/${name}`, { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify(args) });
async function rpc(cookie, name, args) {
  const r = await call(cookie, name, args);
  const j = await r.json();
  if (!r.ok) throw new Error(`${name}: ${r.status} ${j.error ?? ""}`);
  return j;
}

const ws = "ws_main";
const admin = await signin("demo@openping.local");
// an account nobody is using in a browser right now (it must stay outside the huddle)
const other = await signin(process.env.OUTSIDER ?? "rauf@openping.local");
const general = (await rpc(admin, "channels.get", { workspaceId: ws })).find((c) => c.name === "general")._id;
await rpc(admin, "admin.setHuddleRecording", { workspaceId: ws, enabled: true });
// "other" plays the outsider: make sure an earlier run didn't leave them in a huddle
await rpc(other, "huddles.leave", { workspaceId: ws });
// stay "online" like a real client, or the huddle sweeper ends the huddle
const { ticket } = await fetch(`${BASE}/api/auth/ws-ticket`, { method: "POST", headers: { cookie: admin } }).then((r) => r.json());
const sock = new WebSocket(`${BASE.replace(/^http/, "ws")}/api/ws?ticket=${encodeURIComponent(ticket)}`, { headers: { origin: process.env.ORIGIN ?? "http://localhost:4100" } });
await new Promise((ok) => (sock.onopen = ok));
await rpc(admin, "huddles.join", { workspaceId: ws, channelId: general });
const { room } = await rpc(admin, "huddles.token", { workspaceId: ws });

// a synthetic participant publishing audio into the huddle's room
const publisher = spawn(
  "docker",
  ["run", "--rm", "--name", "openping-rec-publisher", "--network", `container:${LK_CONTAINER}`, "livekit/livekit-cli", "load-test",
    "--url", "ws://localhost:7880", "--api-key", LK_KEY, "--api-secret", LK_SECRET,
    "--room", room, "--audio-publishers", "1", ...(process.env.VIDEO ? ["--video-publishers", "1"] : []), "--subscribers", "0", "--duration", "60s"],
  { stdio: "ignore" }
);
await sleep(5000);

let recId = "";
await step("Participant starts recording; state shows it to the huddle", async () => {
  const before = await rpc(admin, "huddles.recording", { workspaceId: ws });
  const r = await rpc(admin, "huddles.record_start", { workspaceId: ws });
  recId = r.id;
  const after = await rpc(admin, "huddles.recording", { workspaceId: ws });
  console.log("   ", { available: before.available, active: after.active?.status });
  return before.available && !before.active && after.active?.id === recId && after.active.status === "recording";
});

await step("Second start is refused; someone outside the huddle can't record or stop", async () => {
  const again = await call(admin, "huddles.record_start", { workspaceId: ws });
  const outsiderStart = await call(other, "huddles.record_start", { workspaceId: ws });
  const outsiderStop = await call(other, "huddles.record_stop", { workspaceId: ws });
  return again.status === 400 && outsiderStart.status === 400 && outsiderStop.status === 400;
});

await step("Recording goes live (video takes a while to start)", async () => {
  for (let i = 0; i < 60; i++) {
    const st = await rpc(admin, "huddles.recording", { workspaceId: ws });
    if (st.active?.live) return true;
    await sleep(1000);
  }
  throw new Error("never went live");
});
await sleep(10000);

await step("Stop: the recording is posted in the channel and downloads", async () => {
  const stoppedAt = Date.now() - 2000;
  await rpc(admin, "huddles.record_stop", { workspaceId: ws });
  for (let i = 0; i < 60; i++) {
    const page = await rpc(admin, "messages.get", { channelId: general, paginationOpts: { numItems: 5, cursor: null } });
    const msg = page.page.find((m) => m.file?.url && /Huddle recording/.test(m.body) && m._creationTime > stoppedAt);
    if (msg) {
      const file = await fetch(`${BASE}${msg.file.url}`, { headers: { cookie: admin } });
      const bytes = Buffer.from(await file.arrayBuffer());
      console.log("   ", { body: JSON.parse(msg.body).ops[0].insert.trim(), type: file.headers.get("content-type"), bytes: bytes.length });
      const type = file.headers.get("content-type");
      const ogg = type === "audio/ogg" && bytes.subarray(0, 4).toString() === "OggS";
      const mp4 = type === "video/mp4" && bytes.subarray(4, 8).toString() === "ftyp";
      const secs = Number(/\((?:(\d+):)?(\d+):(\d+)\)/.exec(JSON.parse(msg.body).ops[0].insert)?.slice(1).reduce((a, x) => a * 60 + Number(x ?? 0), 0));
      return file.status === 200 && (ogg || mp4) && bytes.length > 10_000 && secs >= 8;
    }
    await sleep(1000);
  }
  const state = await rpc(admin, "huddles.recording", { workspaceId: ws });
  throw new Error(`no recording message (state ${JSON.stringify(state.active)})`);
});

await step("Admin switch: recording off refuses new recordings", async () => {
  await rpc(admin, "admin.setHuddleRecording", { workspaceId: ws, enabled: false });
  const r = await call(admin, "huddles.record_start", { workspaceId: ws });
  const state = await rpc(admin, "huddles.recording", { workspaceId: ws });
  await rpc(admin, "admin.setHuddleRecording", { workspaceId: ws, enabled: true });
  const memberCantToggle = await call(other, "admin.setHuddleRecording", { workspaceId: ws, enabled: false });
  return r.status === 403 && state.available === false && memberCantToggle.status === 403;
});

await step("Recording start/stop/saved are audited", async () => {
  const log = await rpc(admin, "admin.auditLog", { workspaceId: ws, q: "huddles.record" });
  const actions = new Set((log.items ?? []).map((e) => e.action));
  console.log("   ", [...actions]);
  return actions.has("huddles.record_start") && actions.has("huddles.record_stop") && actions.has("huddles.recording_saved");
});

publisher.kill();
spawn("docker", ["rm", "-f", "openping-rec-publisher"], { stdio: "ignore" });
sock.close();
await rpc(admin, "huddles.leave", { workspaceId: ws });
const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
