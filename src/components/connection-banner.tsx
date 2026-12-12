"use client";

import { useSyncExternalStore } from "react";
import { WifiOff } from "lucide-react";

import { isOnline, subscribeOnline } from "@/lib/backend/remote";

/** True while the API server can't be reached (it reconnects on its own). */
export function useServerOnline() {
  return useSyncExternalStore(subscribeOnline, isOnline, () => true);
}

/** Thin bar over the app while the server is unreachable, like Slack's. */
export function ConnectionBanner() {
  const online = useServerOnline();
  if (online) return null;
  return (
    <div
      role="status"
      className="fixed inset-x-0 top-0 z-[100] flex items-center justify-center gap-2 bg-amber-500 px-3 py-1 text-sm font-semibold text-black"
    >
      <WifiOff className="size-4" />
      Can&apos;t reach the server. Reconnecting…
    </div>
  );
}
