"use client";

// A channel: header with tabs (Messages / Files / Pins), the message list and
// whatever sits at the bottom (composer, "Join channel", archived or
// admins-only notice).

import { TriangleAlert } from "lucide-react";

import { MessagesSkeleton } from "@/components/messages-skeleton";
import { MessageList } from "@/components/message-list";
import { FilesGrid } from "@/components/feed/files-grid";
import { PinnedList } from "@/components/feed/pinned-list";
import { useGetChannel } from "@/features/channels/api/use-get-channel";
import { useChannelTab } from "@/features/channels/store/use-channel-tab";
import { AdminsOnlyBar, ArchivedChannelBar, JoinChannelBar } from "@/features/channels/components/join-channel-bar";
import { ClassificationBanner } from "@/features/channels/components/classification";
import { SharedChannelBadge } from "@/features/federation/components/badges";
import { useGetMessages } from "@/features/messages/api/use-get-messages";
import { targetKey } from "@/features/messages/pending";
import { useCurrentMember } from "@/features/members/api/use-current-member";
import { usePermissions } from "@/features/governance/api";
import { useGetMembers } from "@/features/members/api/use-get-members";
import { useMarkRead } from "@/features/realtime";
import { useChannelId } from "@/hooks/use-channel-id";
import { useWorkspaceId } from "@/hooks/use-workspace-id";
import { Header } from "./Header";
import { ChatInput } from "./chat-input";

export default function ChannelPage() {
  const workspaceId = useWorkspaceId();
  const channelId = useChannelId();
  const [tab] = useChannelTab();
  const { data: me } = useCurrentMember({ workspaceId });
  const { can } = usePermissions(workspaceId);
  const { data: members } = useGetMembers({ workspaceId });
  const { data: channel, isLoading: loadingChannel } = useGetChannel({ id: channelId });
  const { results: messages, status, loadMore } = useGetMessages({ channelId });
  // only members have a read marker to move
  const newSince = useMarkRead(workspaceId, channel?.isMember ? { channelId } : {}, messages[0]?._id);

  if (loadingChannel || status === "LoadingFirstPage") return <MessagesSkeleton />;

  if (!channel) {
    return (
      <div className="flex h-full flex-1 flex-col items-center justify-center gap-y-2">
        <TriangleAlert className="size-5 text-muted-foreground" />
        <span>Channel not found</span>
      </div>
    );
  }

  const creatorName = members?.find((m) => m._id === channel.createdBy)?.user.name;

  const footer = channel.archivedAt ? (
    <ArchivedChannelBar channel={channel} canUnarchive={can("archive_channels") || channel.createdBy === me?._id} />
  ) : !channel.isMember ? (
    <JoinChannelBar channel={channel} />
  ) : channel.posting === "admins" && !can("post_in_announcement") ? (
    <AdminsOnlyBar channel={channel} />
  ) : (
    <ChatInput placeholder={`Message ${channel.isPrivate ? "🔒" : "#"} ${channel.name}`} />
  );

  return (
    <div className="flex h-full flex-col">
      <ClassificationBanner channel={channel} />
      <SharedChannelBadge workspaceId={workspaceId} channelId={channelId} />
      <Header channel={channel} />
      {tab === "files" || tab === "pins" ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          {tab === "files" ? (
            <FilesGrid workspaceId={workspaceId} channelId={channelId} />
          ) : (
            <PinnedList channelId={channelId} basePath={`/workspace/${workspaceId}/channel/${channelId}`} />
          )}
        </div>
      ) : (
        <>
          <MessageList
            data={messages}
            loadMore={loadMore}
            isLoadingMore={status === "LoadingMore"}
            canLoadMore={status === "CanLoadMore"}
            newSince={newSince}
            pendingKey={targetKey({ channelId })}
            channelName={channel.name}
            channelCreationTime={channel._creationTime}
            channelPrivate={channel.isPrivate}
            channelDescription={channel.description}
            channelCreator={creatorName}
          />
          {footer}
        </>
      )}
    </div>
  );
}
