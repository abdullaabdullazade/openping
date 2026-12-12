"use client";

// /workspace/:id/member/:memberId opens (or creates) the DM with that person.

import { AlertTriangle } from "lucide-react";

import { MessagesSkeleton } from "@/components/messages-skeleton";
import { useConversationId } from "@/features/conversations/conversation-cache";
import { useMemberId } from "@/hooks/use-member-id";
import { useWorkspaceId } from "@/hooks/use-workspace-id";
import type { Id } from "@/lib/backend/types";
import { Conversations } from "./conversation";

export default function MemberPage() {
  const { conversationId, error } = useConversationId(useWorkspaceId(), useMemberId());

  if (error) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-y-2">
        <AlertTriangle className="size-6 text-muted-foreground" />
        <span className="text-sm text-muted-foreground">Conversation not found</span>
      </div>
    );
  }
  return conversationId ? <Conversations id={conversationId as Id<"conversations">} /> : <MessagesSkeleton />;
}
