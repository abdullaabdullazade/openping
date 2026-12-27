"use client";

import Link from "next/link";
import { Clock } from "lucide-react";

import { api } from "@/lib/backend/api";
import { useQuery } from "@/lib/backend/react";
import type { Id } from "@/lib/backend/types";

// Slack shows this above the composer when you have messages scheduled here.
export const ScheduledBanner = ({
  workspaceId,
  channelId,
  conversationId,
}: {
  workspaceId: Id<"workspaces">;
  channelId?: string;
  conversationId?: string;
}) => {
  const list = useQuery(api.scheduled.list, { workspaceId });
  const n = (list ?? []).filter(
    (s) => !s.error && !s.parentMessageId && (channelId ? s.channelId === channelId : s.conversationId === conversationId)
  ).length;
  if (!n) return null;
  return (
    <div className="flex items-center gap-1.5 rounded-t-lg border border-b-0 border-[#1d1c1d]/15 bg-[#f8f8f8] px-3 py-1.5 text-[13px] text-[#616061]">
      <Clock className="size-3.5" />
      <span>
        {n} scheduled {n === 1 ? "message" : "messages"}.
      </span>
      <Link href={`/workspace/${workspaceId}/drafts?tab=scheduled`} className="font-bold text-[#1264a3] hover:underline">
        See all scheduled messages
      </Link>
    </div>
  );
};
