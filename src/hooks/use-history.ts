"use client";

import { useEffect, useSyncExternalStore } from "react";
import { usePathname } from "next/navigation";

const KEY = "openping-history";
const listeners = new Set<() => void>();
const read = (): string => localStorage.getItem(KEY) ?? "[]";

/** Records channel / DM visits (most recent first, max 10). */
export function useTrackHistory() {
  const pathname = usePathname();
  useEffect(() => {
    if (!/\/(channel|member)\//.test(pathname)) return;
    const list = (JSON.parse(read()) as string[]).filter((p) => p !== pathname);
    localStorage.setItem(KEY, JSON.stringify([pathname, ...list].slice(0, 10)));
    listeners.forEach((l) => l());
  }, [pathname]);
}

export function useHistoryList(): string[] {
  const raw = useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    read,
    () => "[]"
  );
  return JSON.parse(raw) as string[];
}
