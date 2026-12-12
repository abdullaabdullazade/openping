"use client";

// Small federation markers: "Shared with X" in a channel header, and an
// "EXTERNAL" tag next to people who belong to a connected organization.

import { Globe } from "lucide-react";

import { useQuery } from "@/lib/backend/react";
import type { Id } from "@/lib/backend/types";
import { Hint } from "@/components/hint";
import { federation, type RemoteMember } from "../api";

const NONE: RemoteMember[] = [];

export function SharedChannelBadge({ workspaceId, channelId }: { workspaceId: Id<"workspaces">; channelId: Id<"channels"> }) {
  const shares = useQuery(federation.channelShares, { workspaceId, channelId });
  const active = (shares ?? []).filter((s) => s.state === "active");
  if (active.length === 0) return null;
  const names = active.map((s) => s.remoteName).join(", ");
  return (
    <div
      className="flex h-6 shrink-0 items-center justify-center gap-1.5 border-b bg-[#e8f5fa] px-4 text-[12px] font-bold text-[#1264a3]"
      data-shared-channel={names}
    >
      <Globe className="size-3.5" />
      Shared with {names}
    </div>
  );
}

/** Remote people in a workspace, by member id (one cached query for all messages). */
export function useRemoteMembers(workspaceId: Id<"workspaces"> | undefined) {
  const rows = useQuery(federation.remoteMembers, workspaceId ? { workspaceId } : "skip") ?? NONE;
  return rows;
}

export function RemoteBadge({ workspaceId, memberId }: { workspaceId: Id<"workspaces"> | undefined; memberId: string }) {
  const remote = useRemoteMembers(workspaceId).find((r) => r.memberId === memberId);
  if (!remote) return null;
  return (
    <Hint label={`From ${remote.origin} — a connected organization. Read-only here.`}>
      <span
        className="ml-1 cursor-default rounded-sm bg-[#e8f5fa] px-1 py-px align-[1px] text-[10px] font-bold text-[#1264a3]"
        data-remote-badge={remote.origin}
      >
        EXTERNAL
      </span>
    </Hint>
  );
}
