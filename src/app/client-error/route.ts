// Crash reports from the browser's error boundaries (app/error.tsx), appended
// to client-errors.log next to the web server, so a crash on someone's
// machine can be diagnosed without asking them to open devtools.
import { appendFile } from "node:fs/promises";

export const dynamic = "force-dynamic";

const MAX = 16_000;

export async function POST(req: Request) {
  // same-origin only (the app itself), and size-capped
  const origin = req.headers.get("origin");
  if (origin && origin !== new URL(req.url).origin) return new Response(null, { status: 403 });
  const text = (await req.text()).slice(0, MAX);
  let entry: unknown;
  try {
    entry = JSON.parse(text);
  } catch {
    return new Response(null, { status: 400 });
  }
  const line = JSON.stringify({ at: new Date().toISOString(), ua: req.headers.get("user-agent"), ...(entry as object) });
  await appendFile("client-errors.log", line + "\n").catch(() => {});
  return new Response(null, { status: 204 });
}
