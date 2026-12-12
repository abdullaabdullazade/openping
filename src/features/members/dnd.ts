"use client";

// Slack's "Pause notifications" (do not disturb).

import { addHours, addMinutes, format } from "date-fns";
import { api } from "@/lib/backend/api";
import { useQuery } from "@/lib/backend/react";
import type { Id } from "@/lib/backend/types";
import { tomorrow9 } from "@/lib/when";

const EMPTY: Record<string, number> = {};
/** { memberId: pausedUntil } for the workspace */
export const useDnd = (workspaceId: Id<"workspaces">) => useQuery(api.dnd.get, { workspaceId }) ?? EMPTY;

export const DND_PRESETS = [
  { label: "30 minutes", at: () => addMinutes(new Date(), 30) },
  { label: "1 hour", at: () => addHours(new Date(), 1) },
  { label: "2 hours", at: () => addHours(new Date(), 2) },
  { label: "Until tomorrow", hint: "9:00 AM", at: tomorrow9 },
];

export const pausedLabel = (until: number) => `Notifications paused until ${format(until, "h:mm a")}`;
