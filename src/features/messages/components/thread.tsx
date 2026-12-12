import { useState } from "react";
import dynamic from "next/dynamic";
import { toast } from "sonner";
import { AlertTriangle, Bell, BellOff, Loader, XIcon } from "lucide-react";
import { api } from "@/lib/backend/api";
import { useQuery } from "@/lib/backend/react";
import { useMutation as useRpcMutation, useQuery as useRpcQuery } from "@/lib/backend/react";
import { Id } from "@/lib/backend/types";
import { useChannelId } from "@/hooks/use-channel-id";
import { useWorkspaceId } from "@/hooks/use-workspace-id";
import { TypingIndicator, sendTyping } from "@/features/realtime";
import { useCurrentUser } from "@/features/auth/components/api/use-current-user";
import { useCurrentMember } from "@/features/members/api/use-current-member";
import { Message } from "@/components/message";
import { Divider, byDay, continuesRun, dayLabel } from "@/components/message-list";
import { PendingList } from "@/components/pending-message";
import { Hint } from "@/components/hint";
import { Button } from "@/components/ui/button";
import { useGetMessage } from "../api/use-get-message";
import { useGetMessages } from "../api/use-get-messages";
import { requestEditLast, useEditLastRequest } from "../edit-last";
import { targetKey, useSendMessage } from "../pending";
import { usePermissions } from "@/features/governance/api";

const Editor = dynamic(() => import("@/components/Editor"), { ssr: false });

/** replies group tighter than channel messages */
const REPLY_RUN_MINUTES = 10;

interface ThreadsProps {
  messageId: Id<"messages">;
  onClose: () => void;
}

/** "Thread  # channel" title row with the close button (and, once loaded, Follow) */
const PanelHeader = ({
  channelName,
  onClose,
  loading,
  children,
}: {
  channelName?: string;
  onClose: () => void;
  loading?: boolean;
  children?: React.ReactNode;
}) => {
  const close = (
    <Button onClick={onClose} variant="ghost" size="iconSm" aria-label={children ? "Close thread" : undefined}>
      <XIcon className="size-5 stroke-[1.5]" />
    </Button>
  );
  return (
    <div className="flex h-[49px] items-center justify-between border-b px-4">
      <p className={loading ? "flex items-baseline gap-2" : "flex min-w-0 items-baseline gap-2"}>
        <span className="text-lg font-black text-[#1d1c1d]">Thread</span>
        {channelName && <span className="truncate text-[13px] text-[#616061]"># {channelName}</span>}
      </p>
      {children ? (
        <div className="flex shrink-0 items-center gap-0.5">
          {children}
          {close}
        </div>
      ) : (
        close
      )}
    </div>
  );
};

const Centered = ({ children }: { children: React.ReactNode }) => (
  <div className="flex h-full flex-col items-center justify-center gap-y-2">{children}</div>
);

export const Threads = ({ messageId, onClose }: ThreadsProps) => {
  const workspaceId = useWorkspaceId();
  const channelId = useChannelId();
  const [editingId, setEditingId] = useState<Id<"messages"> | null>(null);
  const [broadcast, setBroadcast] = useState(false);
  const { data: currentMember } = useCurrentMember({ workspaceId });
  const { can } = usePermissions(workspaceId);
  const { data: message, isLoading: rootLoading } = useGetMessage({ id: messageId });
  const { results, status, loadMore } = useGetMessages({ channelId, parentMessageId: messageId });
  useEditLastRequest(targetKey({ parentMessageId: messageId }), () => {
    const mine = results?.find((m) => m.memberId === currentMember?._id);
    if (mine) setEditingId(mine._id);
  });
  const { send, schedule } = useSendMessage({
    workspaceId,
    channelId: message?.channelId,
    conversationId: message?.conversationId,
    parentMessageId: messageId,
  });
  const { data: me } = useCurrentUser();
  const channel = useQuery(api.channels.getById, message?.channelId ? { id: message.channelId } : "skip");
  const replyCount = results?.length ?? 0;
  const myId = currentMember?._id;

  if (rootLoading || status === "LoadingFirstPage")
    return (
      <div className="flex h-full flex-col">
        <PanelHeader channelName={channel?.name} onClose={onClose} loading />
        <Centered>
          <Loader className="size-5 animate-spin text-muted-foreground" />
        </Centered>
      </div>
    );

  // the root was deleted while the panel was open
  if (!message)
    return (
      <div className="flex h-full flex-col">
        <PanelHeader channelName={channel?.name} onClose={onClose} />
        <Centered>
          <AlertTriangle className="size-5 text-muted-foreground" />
          <p className="text-sm text-muted-foreground">Message not found</p>
        </Centered>
      </div>
    );

  // older replies load as the top of the (column-reversed) list scrolls into view
  const watchTop = (el: HTMLDivElement | null) => {
    if (!el) return;
    const io = new IntersectionObserver(
      ([e]) => {
        if (e.isIntersecting && status === "CanLoadMore") loadMore();
      },
      { threshold: 1 }
    );
    io.observe(el);
    return () => io.disconnect();
  };

  return (
    <div className="flex h-full flex-col">
      <PanelHeader channelName={channel?.name} onClose={onClose}>
        <FollowThread messageId={messageId} />
      </PanelHeader>
      <div className="flex-1 min-h-0 flex flex-col-reverse pb-4 overflow-y-auto messages-scrollbar">
        {/* column-reverse: the first child sits at the bottom. This spacer keeps
            a short thread at the top of the panel, like Slack */}
        <div className="flex-1" />
        <PendingList
          pendingKey={targetKey({ parentMessageId: messageId })}
          latest={results}
          authorName={me?.name ?? "You"}
          authorImage={me?.image}
          myMemberId={currentMember?._id}
        />
        {byDay(results ?? []).map(([day, replies]) => (
          <div key={day}>
            <Divider>{dayLabel(replies[0]._creationTime)}</Divider>
            {replies.map((r, i) => (
              <Message
                key={r._id}
                id={r._id}
                body={r.body}
                image={r.image}
                file={r.file}
                createdAt={r._creationTime}
                updatedAt={r.updatedAt}
                memberId={r.memberId}
                isAuthor={r.memberId === myId}
                authorName={r.user.name}
                authorImage={r.user.image}
                authorStatus={{ emoji: r.member?.statusEmoji, text: r.member?.statusText }}
                appName={r.appName}
                reactions={r.reactions}
                pinnedBy={r.pinnedBy}
                threadCount={r.threadCount}
                threadName={r.threadName}
                threadImage={r.threadImage}
                threadTimestamp={r.threadTimestamp}
                hideThreadButton
                isCompact={continuesRun(replies[i - 1], r, REPLY_RUN_MINUTES)}
                isEditing={editingId === r._id}
                setEditingId={setEditingId}
              />
            ))}
            <div className="h-1" ref={watchTop} />
            {status === "LoadingMore" && (
              <Divider>
                <Loader className="size-4 animate-spin" />
              </Divider>
            )}
          </div>
        ))}
        {replyCount > 0 && (
          <div className="relative my-2 flex items-center px-5">
            <span className="pr-3 text-[13px] text-[#616061]">
              {replyCount} {replyCount === 1 ? "reply" : "replies"}
            </span>
            <hr className="flex-1 border-t border-[#dddddd]" />
          </div>
        )}
        <Message
          id={message._id}
          body={message.body}
          image={message.image}
          file={message.file}
          createdAt={message._creationTime}
          updatedAt={message.updatedAt}
          memberId={message.memberId}
          isAuthor={message.memberId === myId}
          authorName={message.user.name}
          authorImage={message.user.image}
          authorStatus={{ emoji: message.member?.statusEmoji, text: message.member?.statusText }}
          reactions={message.reactions}
          pinnedBy={message.pinnedBy}
          hideThreadButton
          isEditing={editingId === message._id}
          setEditingId={setEditingId}
        />
      </div>
      <div
        onKeyDown={() =>
          sendTyping(workspaceId, {
            channelId: message?.channelId,
            conversationId: message?.conversationId,
            parentMessageId: messageId,
          })
        }
      >
        {channel?.posting === "admins" && channel.threadReplies === false && !can("post_in_announcement") ? (
          <p className="mx-4 rounded-lg border bg-[#f8f8f8] px-4 py-3 text-center text-[14px] text-[#616061]" data-replies-locked>
            Only Workspace Admins can reply in this channel.
          </p>
        ) : (
        <>
        <div className="px-4">
          <Editor
            onSubmit={(v) => {
              send({ ...v, broadcast });
              setBroadcast(false); // Slack unticks it after each reply
            }}
            onSchedule={schedule}
            placeholder="Reply..."
            variant="create"
            draftKey={`ws:${workspaceId}:${targetKey({ parentMessageId: messageId })}`}
            draftTarget={{
              workspaceId,
              channelId: message?.channelId,
              conversationId: message?.conversationId,
              parentMessageId: messageId,
              href: `${typeof window === "undefined" ? "" : window.location.pathname}?parentMessageId=${messageId}`,
            }}
            onEditLast={() => requestEditLast(targetKey({ parentMessageId: messageId }))}
            slash={{ workspaceId, channelId: message?.channelId, conversationId: message?.conversationId, parentMessageId: messageId }}
          />
        </div>
        <label className="flex cursor-pointer select-none items-center gap-2 px-5 pt-1.5 text-[13px] text-[#1d1c1d]">
          <input
            type="checkbox"
            checked={broadcast}
            onChange={(e) => setBroadcast(e.target.checked)}
            className="size-3.5 accent-[#1264a3]"
          />
          {channel ? (
            <>
              Also send to <strong># {channel.name}</strong>
            </>
          ) : (
            "Also send as direct message"
          )}
        </label>
        </>
        )}
        <TypingIndicator
          target={{ channelId: message?.channelId, conversationId: message?.conversationId, parentMessageId: messageId }}
        />
      </div>
    </div>
  );
};

/** Slack's thread follow toggle: notifications for new replies on / off */
const FollowThread = ({ messageId }: { messageId: Id<"messages"> }) => {
  const following = useRpcQuery(api.threads.following, { messageId }) as boolean | undefined;
  const follow = useRpcMutation(api.threads.follow);
  if (following === undefined) return null;
  const label = following ? "Turn off notifications for replies" : "Get notified about new replies";
  return (
    <Hint label={label} side="bottom">
      <Button
        variant="ghost"
        size="iconSm"
        aria-label={label}
        data-following={following}
        onClick={() =>
          follow({ messageId, following: !following })
            .then(() => toast.success(following ? "You won't be notified about new replies" : "You'll be notified about new replies"))
            .catch(() => toast.error("Couldn't update the thread"))
        }
      >
        {following ? <Bell className="size-4" /> : <BellOff className="size-4 text-[#616061]" />}
      </Button>
    </Hint>
  );
};
