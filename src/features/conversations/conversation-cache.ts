"use client";

// DM page needs the conversation id for a member. Resolve it once and keep it:
// switching DMs then renders at once instead of a spinner + round-trip, and it
// doesn't trigger a refetch of every query like a mutation would.

import { useEffect, useState } from "react";
import { rpc, invalidateAll, prefetchQuery } from "@/lib/backend/remote";
import { BACKEND_MODE } from "@/lib/backend/mode";
import { api } from "@/lib/backend/api";

const ids = new Map<string, string>();
const pending = new Map<string, Promise<string>>();

export function resolveConversation(workspaceId: string, memberId: string): Promise<string> {
  const key = `${workspaceId}:${memberId}`;
  const hit = ids.get(key);
  if (hit) return Promise.resolve(hit);
  let p = pending.get(key);
  if (!p) {
    p = (
      BACKEND_MODE === "server"
        ? rpc<string>("conversations.createOrGet", { workspaceId, memberId })
        : Promise.resolve(api.conversations.createOrGet.handler({ workspaceId, memberId } as never) as string)
    )
      .then((id) => {
        if (!ids.has(key)) invalidateAll(["dms.list"]); // a brand-new DM shows up in the sidebar
        ids.set(key, id);
        return id;
      })
      .finally(() => pending.delete(key));
    pending.set(key, p);
  }
  return p;
}

export function useConversationId(workspaceId: string, memberId: string) {
  const key = `${workspaceId}:${memberId}`;
  const [state, setState] = useState<{ key: string; id: string | null; error: boolean }>(() => ({
    key,
    id: ids.get(key) ?? null,
    error: false,
  }));
  const cached = ids.get(key) ?? null;
  useEffect(() => {
    if (ids.has(key)) return;
    let live = true;
    resolveConversation(workspaceId, memberId).then(
      (id) => live && setState({ key, id, error: false }),
      () => live && setState({ key, id: null, error: true })
    );
    return () => {
      live = false;
    };
  }, [key, workspaceId, memberId]);
  const id = cached ?? (state.key === key ? state.id : null);
  return { conversationId: id, error: state.key === key && state.error, isLoading: !id && !(state.key === key && state.error) };
}

/** Warm the cache for a sidebar item under the pointer. */
export function prefetchChannel(channelId: string) {
  prefetchQuery("messages.get", { channelId, paginationOpts: { numItems: 20, cursor: null } });
  prefetchQuery("channels.getById", { id: channelId });
}
export function prefetchDm(workspaceId: string, memberId: string) {
  void resolveConversation(workspaceId, memberId).then((conversationId) =>
    prefetchQuery("messages.get", { conversationId, paginationOpts: { numItems: 20, cursor: null } })
  ).catch(() => {});
}
