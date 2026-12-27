// Hooks for Later, Activity, DMs, Files and Huddles.
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { api } from "@/lib/backend/api";
import { useMutation, useQuery } from "@/lib/backend/react";
import type { Id } from "@/lib/backend/types";

type WS = { workspaceId: Id<"workspaces"> };

const useLoaded = <T,>(data: T | undefined) => ({ data, isLoading: data === undefined });

export const useSavedIds = ({ workspaceId }: WS) => useLoaded(useQuery(api.saved.ids, { workspaceId }));
export const useSavedList = ({ workspaceId }: WS) => useLoaded(useQuery(api.saved.list, { workspaceId }));
export const useActivity = ({ workspaceId }: WS) => useLoaded(useQuery(api.activity.get, { workspaceId }));
export const useDmList = ({ workspaceId }: WS) => useLoaded(useQuery(api.dms.list, { workspaceId }));
export const useFiles = (args: WS & { channelId?: Id<"channels"> }) => useLoaded(useQuery(api.files.get, args));
export const useHuddle = (args: { channelId?: Id<"channels">; conversationId?: Id<"conversations"> }) =>
  useLoaded(useQuery(api.huddles.get, args.channelId || args.conversationId ? args : "skip"));
export const useHuddlePolicy = ({ workspaceId }: WS) => useQuery(api.huddles.policy, { workspaceId });
export const useCurrentHuddle = ({ workspaceId }: WS) => useLoaded(useQuery(api.huddles.current, { workspaceId }));

/** Small wrapper giving mutations a pending flag. */
function useAction<A, R>(fn: Parameters<typeof useMutation<A, R>>[0]) {
  const run = useMutation(fn);
  const [isPending, setPending] = useState(false);
  const mutate = useCallback(
    async (args: A) => {
      setPending(true);
      try {
        return await (run as (a: A) => Promise<R>)(args);
      } finally {
        setPending(false);
      }
    },
    [run]
  );
  return { mutate, isPending };
}

export const useToggleSaved = () => useAction(api.saved.toggle);
export const useJoinHuddle = () => useAction(api.huddles.join);
export const useLeaveHuddle = () => useAction(api.huddles.leave);

// ---- "seen" marker for the Activity badge (per browser, per workspace) -------

const seenKey = (ws: string) => `openping-activity-seen-${ws}`;
const seenListeners = new Set<() => void>();
const subscribeSeen = (l: () => void) => {
  seenListeners.add(l);
  return () => void seenListeners.delete(l);
};

export function useActivityUnread({ workspaceId }: WS) {
  const { data } = useActivity({ workspaceId });
  const seen = useSyncExternalStore(
    subscribeSeen,
    () => Number(localStorage.getItem(seenKey(workspaceId)) ?? 0),
    () => Number.MAX_SAFE_INTEGER
  );
  return (data ?? []).filter((i) => i.time > seen).length;
}

/** Call on the Activity page: clears the badge. */
export function useMarkActivitySeen({ workspaceId }: WS) {
  const { data } = useActivity({ workspaceId });
  useEffect(() => {
    if (!data) return;
    localStorage.setItem(seenKey(workspaceId), String(Date.now()));
    seenListeners.forEach((l) => l());
  }, [data, workspaceId]);
}
