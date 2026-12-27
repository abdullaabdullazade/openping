"use client";

// Slack's per-section sidebar sort: "Alphabetically" or "By most recent
// activity". Kept per workspace on this device.

import { useSyncExternalStore } from "react";

export type SortMode = "alpha" | "recent";
export type SortPrefs = { channels: SortMode; dms: SortMode };

const DEFAULTS: SortPrefs = { channels: "alpha", dms: "alpha" };
const key = (ws: string) => `openping.sidebarSort.${ws}`;
const listeners = new Set<() => void>();
const cache = new Map<string, SortPrefs>();

function read(ws: string): SortPrefs {
  let v = cache.get(ws);
  if (!v) {
    try {
      v = { ...DEFAULTS, ...JSON.parse(localStorage.getItem(key(ws)) ?? "{}") };
    } catch {
      v = DEFAULTS;
    }
    cache.set(ws, v!);
  }
  return v!;
}

export function setSort(ws: string, section: keyof SortPrefs, mode: SortMode) {
  const next = { ...read(ws), [section]: mode };
  cache.set(ws, next);
  localStorage.setItem(key(ws), JSON.stringify(next));
  listeners.forEach((l) => l());
}

export const useSidebarSort = (ws: string) =>
  useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => read(ws),
    () => DEFAULTS
  );

// one collator: localeCompare sets up a new one per call
const byName = new Intl.Collator().compare;
const byNameOnly = new Intl.Collator(undefined, { sensitivity: "base" }).compare;

/** sort a copy: alphabetically by label, or newest activity first */
export function sortBy<T>(items: T[], mode: SortMode, label: (x: T) => string, at: (x: T) => number) {
  const copy = [...items];
  if (mode === "recent") copy.sort((a, b) => at(b) - at(a) || byName(label(a), label(b)));
  else copy.sort((a, b) => byNameOnly(label(a), label(b)));
  return copy;
}
