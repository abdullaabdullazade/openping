// Rebuild the production web app and swap it in on :4100 with ~1s downtime.
// Builds into whichever of .next-prod-a / .next-prod-b is NOT being served,
// then restarts `next start` from it. Usage: node scripts/deploy-local.mjs
import { spawn, spawnSync, execSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, openSync } from "node:fs";

const PORT = 4100;
const STATE = ".next-prod-current";
const cur = existsSync(STATE) ? readFileSync(STATE, "utf8").trim() : "";
const next = cur === ".next-prod-a" ? ".next-prod-b" : ".next-prod-a";
const env = { ...process.env, NEXT_DIST_DIR: next };

console.log(`building into ${next} …`);
if (spawnSync("npx", ["next", "build"], { stdio: "inherit", env, shell: true }).status !== 0) process.exit(1);

// stop whatever openping `next start` serves the port (only ours)
if (process.platform === "win32") {
  const ps = `$c = Get-NetTCPConnection -LocalPort ${PORT} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1;
if ($c) { $p = Get-CimInstance Win32_Process -Filter "ProcessId=$($c.OwningProcess)";
  if ($p.CommandLine -like '*openping*next*start*') { $pp = Get-CimInstance Win32_Process -Filter "ProcessId=$($p.ParentProcessId)";
    Stop-Process -Id $p.ProcessId -Force; if ($pp -and $pp.CommandLine -like '*openping*next*') { Stop-Process -Id $pp.ProcessId -Force } } }
exit 0`;
  execSync(`powershell -NoProfile -Command "${ps.replace(/\n/g, " ").replace(/"/g, '\\"')}"`, { stdio: "inherit" });
}

const log = openSync("prod.log", "a");
const child = spawn("npx", ["next", "start", "-p", String(PORT)], { env, shell: true, detached: true, stdio: ["ignore", log, log] });
child.unref();
writeFileSync(STATE, next);
// don't return until the new server answers (callers run e2e right after)
for (let i = 0; i < 60; i++) {
  try {
    if ((await fetch(`http://localhost:${PORT}/auth`)).ok) break;
  } catch {}
  await new Promise((r) => setTimeout(r, 1000));
}
console.log(`serving ${next} on :${PORT}`);
