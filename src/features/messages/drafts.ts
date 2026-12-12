"use client";

// Slack keeps what you typed but didn't send, per channel / DM / thread, and
// lists it under "Drafts & Sent". Stored locally in this browser/app only.

import { useSyncExternalStore } from "react";

export type DraftTarget = {
  workspaceId: string;
  channelId?: string;
  conversationId?: string;
  parentMessageId?: string;
  /** where to open it, e.g. /workspace/ws/channel/c_1 */
  href: string;
};

export type Draft = DraftTarget & {
  key: string;
  /** Quill delta JSON */
  body: string;
  text: string;
  updatedAt: number;
};

const PREFIX = "openping.draft.";
const EVENT = "openping-drafts";

const read = (): Draft[] => {
  if (typeof localStorage === "undefined") return [];
  const out: Draft[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (!k?.startsWith(PREFIX)) continue;
    try {
      out.push(JSON.parse(localStorage.getItem(k) ?? "") as Draft);
    } catch {
      /* ignore broken entries */
    }
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt);
};

let cache: Draft[] | null = null;
const snapshot = () => (cache ??= read());
const changed = () => {
  cache = null;
  window.dispatchEvent(new Event(EVENT));
};
const subscribe = (l: () => void) => {
  const on = () => {
    cache = null;
    l();
  };
  window.addEventListener(EVENT, l);
  window.addEventListener("storage", on); // other windows / tabs
  return () => {
    window.removeEventListener(EVENT, l);
    window.removeEventListener("storage", on);
  };
};

const EMPTY: Draft[] = [];
export const useDrafts = () => useSyncExternalStore(subscribe, snapshot, () => EMPTY);

export const getDraft = (key: string): Draft | null => {
  try {
    return JSON.parse(localStorage.getItem(PREFIX + key) ?? "null");
  } catch {
    return null;
  }
};

export function saveDraft(key: string, target: DraftTarget, body: string, text: string) {
  if (!text.trim()) return clearDraft(key);
  localStorage.setItem(PREFIX + key, JSON.stringify({ ...target, key, body, text: text.trim(), updatedAt: Date.now() }));
  changed();
}

export function clearDraft(key: string) {
  if (localStorage.getItem(PREFIX + key) === null) return;
  localStorage.removeItem(PREFIX + key);
  changed();
}
