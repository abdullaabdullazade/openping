"use client";

// Slack-style live bits: unread counts, read markers, presence, typing.

import { useEffect, useMemo, useState, useSyncExternalStore } from "react";

import { api } from "@/lib/backend/api";
import { BACKEND_MODE } from "@/lib/backend/mode";
import { useQuery } from "@/lib/backend/react";
import { deltaActive, forgetUnreadRead, invalidateAll, rpc, sendSocket, setTypingHandler, type TypingEvent } from "@/lib/backend/remote";
import type { Id } from "@/lib/backend/types";

type WS = { workspaceId: Id<"workspaces"> };
type Target = { channelId?: string; conversationId?: string; parentMessageId?: string };

// ---- unread ----------------------------------------------------------------

/** `last`: newest counted message (kept current by realtime deltas, see delta.ts) */
export type UnreadMap = Record<string, { unread: number; mentions: number; last?: number }>;

export const useUnread = ({ workspaceId }: WS): UnreadMap =>
  (useQuery(api.unread.get, { workspaceId }) as UnreadMap | undefined) ?? {};

// "Mark unread": keep this channel/DM unread (and the divider at that message)
// until the user leaves it, like Slack.
let override: { key: string; at: number } | null = null;
const overrideListeners = new Set<() => void>();
const setOverride = (o: typeof override) => {
  override = o;
  overrideListeners.forEach((l) => l());
};
const subscribeOverride = (l: () => void) => {
  overrideListeners.add(l);
  return () => overrideListeners.delete(l);
};

/** Mark a message (and everything after it) unread. */
export async function markUnread(message: { _id: string; _creationTime: number; channelId?: string; conversationId?: string }) {
  const target = (await rpc("unread.markUnread", { messageId: message._id })) as string;
  setOverride({ key: target, at: message._creationTime - 1 });
  forgetUnreadRead(target);
  invalidateAll(["unread.get"]);
}

/**
 * Marks a channel/DM read while it is on screen and the window is focused.
 * Returns the time it had been read up to when you opened it, for the
 * "New messages" divider (null until known).
 */
export function useMarkRead(workspaceId: string, target: Target, latestMessageId?: string): number | null {
  const { channelId, conversationId } = target;
  const key = channelId ?? conversationId ?? "";
  const [since, setSince] = useState<{ key: string; at: number } | null>(null);
  const ov = useSyncExternalStore(subscribeOverride, () => override, () => null);
  const held = ov?.key === key;

  useEffect(() => {
    if (BACKEND_MODE !== "server" || !key || held) return;
    const mark = () => {
      if (document.visibilityState !== "visible" || !document.hasFocus()) return;
      rpc("unread.markRead", { workspaceId, channelId, conversationId })
        .then((prev) => {
          setSince((s) => (s?.key === key ? s : { key, at: Number(prev) }));
          // with deltas the server's "read" event updates unread.get
          if (!deltaActive()) invalidateAll(["unread.get"]);
        })
        .catch(() => {});
    };
    mark();
    window.addEventListener("focus", mark);
    return () => window.removeEventListener("focus", mark);
  }, [workspaceId, channelId, conversationId, latestMessageId, key, held]);

  // leaving the channel ends "mark unread" mode
  useEffect(() => () => {
    if (override?.key === key) setOverride(null);
  }, [key]);

  if (held) return ov.at;
  return since?.key === key ? since.at : null;
}

// ---- presence --------------------------------------------------------------

export function useOnline({ workspaceId }: WS): Set<string> {
  const ids = useQuery(api.presence.get, { workspaceId }) as string[] | undefined;
  return useMemo(() => new Set(ids ?? []), [ids]);
}

// ---- typing ----------------------------------------------------------------

type Typer = { memberId: string; name: string; until: number };
const typers = new Map<string, Typer[]>();
const typingListeners = new Set<() => void>();
const keyOf = (t: Target) => `${t.channelId ?? t.conversationId ?? ""}:${t.parentMessageId ?? ""}`;
let typingVersion = 0;
const bump = () => {
  typingVersion++;
  typingListeners.forEach((l) => l());
};

if (typeof window !== "undefined") {
  setTypingHandler((e: TypingEvent) => {
    const key = keyOf({
      channelId: e.channelId ?? undefined,
      conversationId: e.conversationId ?? undefined,
      parentMessageId: e.parentMessageId ?? undefined,
    });
    const list = (typers.get(key) ?? []).filter((t) => t.memberId !== e.memberId);
    list.push({ memberId: e.memberId, name: e.name ?? "Someone", until: Date.now() + 5000 });
    typers.set(key, list);
    bump();
    setTimeout(() => {
      // drop expired entries, then re-render
      const now = Date.now();
      for (const [k, v] of typers) {
        const live = v.filter((t) => t.until > now);
        if (live.length) typers.set(k, live);
        else typers.delete(k);
      }
      bump();
    }, 5100);
  });
}

/** Call on every keystroke in a composer; the server rate-limits. */
let lastSent = 0;
export function sendTyping(workspaceId: string, target: Target) {
  if (BACKEND_MODE !== "server" || Date.now() - lastSent < 2000) return;
  lastSent = Date.now();
  sendSocket({ type: "typing", workspaceId, ...target });
}

export function useTyping(target: Target): string[] {
  const key = keyOf(target);
  useSyncExternalStore(
    (l) => {
      typingListeners.add(l);
      return () => void typingListeners.delete(l);
    },
    () => typingVersion,
    () => 0
  );
  return (typers.get(key) ?? []).map((t) => t.name);
}

export function TypingIndicator({ target }: { target: Target }) {
  const names = useTyping(target);
  // fixed height so the composer doesn't jump (Slack does the same)
  return (
    <div className="h-5 px-5 text-[11px] text-muted-foreground truncate">
      {names.length === 1 && (
        <>
          <b>{names[0]}</b> is typing…
        </>
      )}
      {names.length === 2 && (
        <>
          <b>{names[0]}</b> and <b>{names[1]}</b> are typing…
        </>
      )}
      {names.length > 2 && "Several people are typing…"}
    </div>
  );
}
