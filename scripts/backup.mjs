#!/usr/bin/env node
// Nightly backup: Postgres (pg_dump custom format) + uploaded files.
//   node scripts/backup.mjs [backupDir]       (default ./backups, keeps 14 days)
// Env: PG_CONTAINER (default openping-postgres-1; uses `docker exec`) or
//      PG_DUMP=pg_dump with DATABASE_URL for a non-docker Postgres;
//      UPLOAD_DIR (default server/data/uploads); BACKUP_KEEP_DAYS (default 14).
// Restore:
//   docker exec -i openping-postgres-1 pg_restore -U openping -d openping --clean --if-exists < db-<stamp>.dump
//   tar -xzf uploads-<stamp>.tar.gz -C server/data
// Schedule it (Windows Task Scheduler / cron) and copy ./backups off the host.

import { spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join, resolve, dirname, basename } from "node:path";

const dir = resolve(process.argv[2] ?? "backups");
const keepDays = Number(process.env.BACKUP_KEEP_DAYS ?? 14);
const uploads = resolve(process.env.UPLOAD_DIR ?? "server/data/uploads");
mkdirSync(dir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 19);

// streams stdout to a file (dumps can be many GB)
function run(cmd, args, outFile) {
  const p = spawn(cmd, args, { stdio: ["ignore", outFile ? "pipe" : "inherit", "inherit"] });
  const exited = new Promise((ok, fail) => {
    p.on("error", fail);
    p.on("close", (code) => (code === 0 ? ok() : fail(new Error(`${cmd} failed (exit ${code})`))));
  });
  if (!outFile) return exited;
  const w = createWriteStream(outFile);
  p.stdout.pipe(w);
  const written = new Promise((ok, fail) => w.on("finish", ok).on("error", fail));
  return Promise.all([exited, written]);
}

const dbFile = join(dir, `db-${stamp}.dump`);
if (process.env.PG_DUMP) {
  await run(process.env.PG_DUMP, ["-Fc", process.env.DATABASE_URL ?? "postgres://openping:openping@localhost:4210/openping"], dbFile);
} else {
  await run("docker", ["exec", process.env.PG_CONTAINER ?? "openping-postgres-1", "pg_dump", "-U", "openping", "-Fc", "openping"], dbFile);
}
console.log(`database → ${dbFile} (${(statSync(dbFile).size / 1e6).toFixed(1)} MB)`);

if (existsSync(uploads)) {
  const upFile = join(dir, `uploads-${stamp}.tar.gz`);
  await run("tar", ["-czf", "-", "-C", dirname(uploads), basename(uploads)], upFile);
  console.log(`files    → ${upFile} (${(statSync(upFile).size / 1e6).toFixed(1)} MB)`);
}

const cutoff = Date.now() - keepDays * 86_400_000;
for (const f of readdirSync(dir)) {
  if (!/^(db|uploads)-.*\.(dump|tar\.gz)$/.test(f)) continue;
  const p = join(dir, f);
  if (statSync(p).mtimeMs < cutoff) {
    unlinkSync(p);
    console.log(`removed old ${f}`);
  }
}
