// Direct-message composer; same optimistic send as the channel one.

import dynamic from "next/dynamic";

import { TypingIndicator, sendTyping } from "@/features/realtime";
import { targetKey, useSendMessage } from "@/features/messages/pending";
import { requestEditLast } from "@/features/messages/edit-last";
import { ScheduledBanner } from "@/features/messages/components/scheduled-banner";
import { useMemberId } from "@/hooks/use-member-id";
import { useWorkspaceId } from "@/hooks/use-workspace-id";
import type { Id } from "@/lib/backend/types";

// Quill touches `document` on import, so the editor is client-only.
const Editor = dynamic(() => import("@/components/Editor"), { ssr: false });

interface ChatInputProps {
  /** e.g. "Message Jane Doe" */
  placeholder: string;
  /** the DM the composer posts into */
  conversationId: Id<"conversations">;
}

export function ChatInput({ placeholder, conversationId }: ChatInputProps) {
  const workspaceId = useWorkspaceId();
  const memberId = useMemberId();
  const target = { workspaceId, conversationId };
  const { send, schedule } = useSendMessage(target);
  const pendingKey = targetKey({ conversationId });

  return (
    <div className="w-full" onKeyDown={() => sendTyping(workspaceId, { conversationId })}>
      <div className="px-5">
        <ScheduledBanner {...target} />
        <Editor
          variant="create"
          placeholder={placeholder}
          onSubmit={send}
          onSchedule={schedule}
          onEditLast={() => requestEditLast(pendingKey)}
          draftKey={`ws:${workspaceId}:${pendingKey}`}
          draftTarget={{ ...target, href: `/workspace/${workspaceId}/member/${memberId}` }}
          slash={target}
        />
      </div>
      <TypingIndicator target={{ conversationId }} />
    </div>
  );
}
