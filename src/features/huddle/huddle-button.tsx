"use client";

import { Headphones } from "lucide-react";
import { toast } from "sonner";
import { useRouter } from "next/navigation";

import { cn } from "@/lib/utils";
import { useCurrentHuddle, useHuddle, useHuddlePolicy, useJoinHuddle } from "@/features/extra/api";
import { useWorkspaceId } from "@/hooks/use-workspace-id";
import type { Id } from "@/lib/backend/types";
import { preloadHuddle, startMic } from "./mic";

/** Header button: start or join the huddle of a channel/DM. */
export const HuddleButton = ({
  channelId,
  conversationId,
}: {
  channelId?: Id<"channels">;
  conversationId?: Id<"conversations">;
}) => {
  const workspaceId = useWorkspaceId();
  const { data: huddle } = useHuddle({ channelId, conversationId });
  const { data: current } = useCurrentHuddle({ workspaceId });
  const { mutate: join, isPending } = useJoinHuddle();
  const policy = useHuddlePolicy({ workspaceId });
  const router = useRouter();
  const inThis = !!current && !!huddle && current._id === huddle._id;
  const live = !!huddle && huddle.participants.length > 0;

  const view = `/workspace/${workspaceId}/huddle`;
  const onClick = async () => {
    if (inThis) return router.push(view);
    const huddleId = await join({ workspaceId, channelId, conversationId });
    if (huddleId) {
      router.push(view);
      await startMic(workspaceId, huddleId);
    }
    toast.success(live ? "Joined huddle" : "Huddle started");
  };

  if (policy && !policy.audio && !policy.video) return null; // turned off by an admin
  return (
    <button
      onClick={onClick}
      onPointerEnter={preloadHuddle}
      disabled={isPending || (!channelId && !conversationId)}
      className={cn(
        "flex items-center gap-x-1.5 border rounded-md px-2 h-7 text-xs font-semibold transition",
        live ? "bg-[#2bac76] border-[#2bac76] text-white hover:bg-[#25996a]" : "text-[#1d1c1d] hover:bg-gray-50"
      )}
      title={inThis ? "Open huddle" : live ? "Join huddle" : "Start a huddle"}
    >
      <Headphones className="size-3.5" />
      {live ? (inThis ? "In huddle" : `Join · ${huddle!.participants.length}`) : "Huddle"}
    </button>
  );
};
