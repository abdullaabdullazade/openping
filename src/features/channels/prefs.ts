"use client";

// Slack's per-person "Star" and "Mute" for a channel or DM.

import { toast } from "sonner";
import { api } from "@/lib/backend/api";
import { useMutation, useQuery } from "@/lib/backend/react";
import type { Id } from "@/lib/backend/types";

const EMPTY = {};
export const usePrefs = (workspaceId: Id<"workspaces">) => useQuery(api.prefs.get, { workspaceId }) ?? EMPTY;

type Target = { channelId?: Id<"channels">; conversationId?: Id<"conversations"> };

export function usePref(workspaceId: Id<"workspaces">, target: Target) {
  const all = usePrefs(workspaceId) as Record<string, { starred: boolean; muted: boolean }>;
  const id = target.channelId ?? target.conversationId ?? "";
  const p = all[id] ?? { starred: false, muted: false };
  const set = useMutation(api.prefs.set);
  const what = target.channelId ? "channel" : "conversation";
  return {
    starred: p.starred,
    muted: p.muted,
    toggleStar: () =>
      set({ workspaceId, ...target, starred: !p.starred })
        .then(() => toast.success(p.starred ? `Removed from Starred` : `Added to Starred`))
        .catch(() => toast.error("Couldn't update")),
    toggleMute: () =>
      set({ workspaceId, ...target, muted: !p.muted })
        .then(() => toast.success(p.muted ? `Unmuted this ${what}` : `Muted this ${what}`))
        .catch(() => toast.error("Couldn't update")),
  };
}
