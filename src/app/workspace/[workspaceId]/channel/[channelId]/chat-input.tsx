// Channel composer. Slack sends instantly: the composer clears and the message
// shows up greyed out until the server has it (see features/messages/pending).

import dynamic from "next/dynamic";

import { TypingIndicator, sendTyping } from "@/features/realtime";
import { targetKey, useSendMessage } from "@/features/messages/pending";
import { requestEditLast } from "@/features/messages/edit-last";
import { ScheduledBanner } from "@/features/messages/components/scheduled-banner";
import { useChannelId } from "@/hooks/use-channel-id";
import { useWorkspaceId } from "@/hooks/use-workspace-id";

// Quill touches `document` on import, so the editor is client-only.
const Editor = dynamic(() => import("@/components/Editor"), { ssr: false });

interface ChatInputProps {
  /** e.g. "Message # general" */
  placeholder: string;
}

export function ChatInput({ placeholder }: ChatInputProps) {
  const workspaceId = useWorkspaceId();
  const channelId = useChannelId();
  const target = { workspaceId, channelId };
  const { send, schedule } = useSendMessage(target);
  const pendingKey = targetKey({ channelId });

  return (
    <div className="w-full" onKeyDown={() => sendTyping(workspaceId, { channelId })}>
      <div className="px-5">
        <ScheduledBanner {...target} />
        <Editor
          variant="create"
          placeholder={placeholder}
          onSubmit={send}
          onSchedule={schedule}
          onEditLast={() => requestEditLast(pendingKey)}
          draftKey={`ws:${workspaceId}:${pendingKey}`}
          draftTarget={{ ...target, href: `/workspace/${workspaceId}/channel/${channelId}` }}
          slash={target}
        />
      </div>
      <TypingIndicator target={{ channelId }} />
    </div>
  );
}
