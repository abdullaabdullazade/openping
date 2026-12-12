// A direct-message conversation: header, Messages / Pins tabs, then either the
// pinned list or the message list with the composer.

import { MessageSquareText, Pin } from "lucide-react";

import { Tab } from "@/components/feed/page-shell";
import { PinnedList, usePinCount } from "@/components/feed/pinned-list";
import { MessageList } from "@/components/message-list";
import { MessagesSkeleton } from "@/components/messages-skeleton";
import { BookmarksBar } from "@/features/bookmarks/bookmarks-bar";
import { useChannelTab } from "@/features/channels/store/use-channel-tab";
import { useGetMember } from "@/features/members/api/use-get-member";
import { useGetMessages } from "@/features/messages/api/use-get-messages";
import { targetKey } from "@/features/messages/pending";
import { useMarkRead } from "@/features/realtime";
import { useMemberId } from "@/hooks/use-member-id";
import { usePanel } from "@/hooks/use-panel";
import { useWorkspaceId } from "@/hooks/use-workspace-id";
import type { Id } from "@/lib/backend/types";
import { ChatInput } from "./chat-input";
import { Header } from "./header";

interface ConversationProps {
  id: Id<"conversations">;
}

export const Conversations = ({ id: conversationId }: ConversationProps) => {
  const workspaceId = useWorkspaceId();
  const memberId = useMemberId();
  const { onOpenProfile } = usePanel();
  const [tab, setTab] = useChannelTab();
  const pinCount = usePinCount({ conversationId });
  const { data: member, isLoading: loadingMember } = useGetMember({ id: memberId });
  const { results: messages, status, loadMore } = useGetMessages({ conversationId });
  const newSince = useMarkRead(workspaceId, { conversationId }, messages[0]?._id);

  if (loadingMember || status === "LoadingFirstPage") return <MessagesSkeleton />;

  const name = member?.user.name;
  const image = member?.user.image;

  return (
    <div className="flex h-full flex-col">
      <Header
        memberName={name}
        memberImage={image}
        conversationId={conversationId}
        onClick={() => onOpenProfile(memberId)}
      />
      <div className="flex items-center gap-x-1 border-b bg-white px-4 text-[13px]">
        <Tab active={tab !== "pins"} onClick={() => setTab(null)}>
          <MessageSquareText className="size-3.5" /> Messages
        </Tab>
        <Tab active={tab === "pins"} onClick={() => setTab("pins")}>
          <Pin className="size-3.5" /> Pins{pinCount ? ` ${pinCount}` : ""}
        </Tab>
        <BookmarksBar target={{ conversationId }} />
      </div>
      {tab === "pins" ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <PinnedList conversationId={conversationId} basePath={`/workspace/${workspaceId}/member/${memberId}`} />
        </div>
      ) : (
        <>
          <MessageList
            variant="conversation"
            data={messages}
            loadMore={loadMore}
            isLoadingMore={status === "LoadingMore"}
            canLoadMore={status === "CanLoadMore"}
            newSince={newSince}
            pendingKey={targetKey({ conversationId })}
            memberName={name}
            memberImage={image}
          />
          <ChatInput placeholder={`Message ${name}`} conversationId={conversationId} />
        </>
      )}
    </div>
  );
};
