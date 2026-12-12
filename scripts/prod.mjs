// Fast build of the web app: production build in .next-prod (so it can sit
// next to `npm run dev`), then serve it on 4100. Usage: npm run prod [port]
import { spawnSync } from "node:child_process";

const env = { ...process.env, NEXT_DIST_DIR: ".next-prod" };
const port = process.argv[2] ?? "4100";
const run = (args) => spawnSync("npx", ["next", ...args], { stdio: "inherit", env, shell: true }).status ?? 1;
if (run(["build"]) !== 0) process.exit(1);
process.exit(run(["start", "-p", port]));
