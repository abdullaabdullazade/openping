"use client";

// Slack-style "A new version is available" bar: after a deploy, tabs and the
// desktop app keep running the old build until reloaded. Checks every minute
// and when the window regains focus.

import { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";

const MINE = process.env.NEXT_PUBLIC_BUILD_ID ?? "";

export function UpdateBanner() {
  const [stale, setStale] = useState(false);
  useEffect(() => {
    if (!MINE) return;
    let live = true;
    const check = () =>
      fetch("/build-id", { cache: "no-store" })
        .then((r) => (r.ok ? r.text() : ""))
        .then((id) => live && id && id !== MINE && setStale(true))
        .catch(() => {});
    const t = setInterval(check, 60_000);
    window.addEventListener("focus", check);
    check();
    return () => {
      live = false;
      clearInterval(t);
      window.removeEventListener("focus", check);
    };
  }, []);
  if (!stale) return null;
  return (
    <div className="flex items-center justify-center gap-3 bg-[#1264a3] px-4 py-1.5 text-[13px] text-white" data-update-banner>
      A new version of the app is available.
      <button
        onClick={() => window.location.reload()}
        className="flex items-center gap-1 rounded bg-white/20 px-2 py-0.5 font-bold hover:bg-white/30"
      >
        <RefreshCw className="size-3.5" /> Reload
      </button>
    </div>
  );
}
