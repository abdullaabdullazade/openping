import { useEffect, useRef, useState } from "react";
import { differenceInMinutes, format, isToday, isYesterday } from "date-fns";
import { ArrowUp, Loader, X } from "lucide-react";
import { Id } from "@/lib/backend/types";
import { useWorkspaceId } from "@/hooks/use-workspace-id";
import { useCurrentMember } from "@/features/members/api/use-current-member";
import { useCurrentUser } from "@/features/auth/components/api/use-current-user";
import { GetMessageReturnType } from "@/features/messages/api/use-get-messages";
import { useEditLastRequest } from "@/features/messages/edit-last";
import { ChannelHero } from "./channel-hero";
import { ConversationHero } from "./conversation-hero";
import { PendingList } from "./pending-message";
import { Message } from "./message";

interface MessageListProps {
  memberName?: string;
  memberImage?: string;
  channelName?: string;
  channelCreationTime?: number;
  channelPrivate?: boolean;
  channelDescription?: string;
  channelCreator?: string;
  /** messages after this time (from others) get Slack's red "New" divider */
  newSince?: number | null;
  /** targetKey() of the composer that sends here: shows messages being sent */
  pendingKey?: string;
  variant?: "channel" | "thread" | "conversation";
  data: GetMessageReturnType | undefined;
  loadMore: () => void;
  isLoadingMore: boolean;
  canLoadMore: boolean;
}

type Row = GetMessageReturnType[number];

/** a message within `minutes` of the same sender's previous one drops its avatar/name header */
export const continuesRun = (prev: Row | undefined, m: Row, minutes = 20) =>
  !!prev &&
  prev.user?._id === m.user?._id &&
  prev.appName === m.appName &&
  differenceInMinutes(m._creationTime, prev._creationTime) < minutes;

export const dayLabel = (t: number) => (isToday(t) ? "Today" : isYesterday(t) ? "Yesterday" : format(t, "EEEE, MMMM d"));

/** newest-first rows → days (newest day first), each day's rows oldest-first */
export const byDay = (rows: Row[]) => {
  const days = new Map<string, Row[]>();
  for (const m of rows) {
    const key = format(m._creationTime, "yyyy-MM-dd");
    const day = days.get(key);
    if (day) day.unshift(m);
    else days.set(key, [m]);
  }
  return [...days.entries()];
};

/** the pill-on-a-rule used for day headers and the "loading older" spinner */
export const Divider = ({ children }: { children: React.ReactNode }) => (
  <div className="relative my-2 text-center">
    <hr className="absolute inset-x-0 top-1/2 border-t border-gray-300" />
    <span className="relative inline-block rounded-full border border-gray-300 bg-white px-4 py-1 text-xs shadow-sm">
      {children}
    </span>
  </div>
);

export const MessageList = ({
  data,
  variant = "channel",
  loadMore,
  isLoadingMore,
  canLoadMore,
  memberName,
  memberImage,
  channelName,
  channelCreationTime,
  channelPrivate,
  channelDescription,
  channelCreator,
  newSince,
  pendingKey,
}: MessageListProps) => {
  const { data: currentMember } = useCurrentMember({ workspaceId: useWorkspaceId() });
  const { data: me } = useCurrentUser();
  const [editingId, setEditingId] = useState<Id<"messages"> | null>(null);
  useEditLastRequest(pendingKey, () => {
    const mine = data?.find((m) => m.memberId === currentMember?._id);
    if (mine) setEditingId(mine._id);
  });

  // oldest unread message from someone else
  let firstNewId: string | undefined;
  if (newSince != null && data) {
    for (const m of data) {
      if (m._creationTime <= newSince) break;
      if (m.memberId !== currentMember?._id) firstNewId = m._id;
    }
  }

  const unreadCount =
    newSince != null ? (data ?? []).filter((m) => m._creationTime > newSince && m.memberId !== currentMember?._id).length : 0;

  // Slack's "N new messages since 3:42 PM" bar while the New divider is scrolled out of view above
  const scrollRef = useRef<HTMLDivElement>(null);
  const [divider, setDivider] = useState<HTMLDivElement | null>(null);
  const [dividerAbove, setDividerAbove] = useState(false);
  const [dismissed, setDismissed] = useState<string | null>(null);
  useEffect(() => {
    const root = scrollRef.current;
    if (!divider || !root) return;
    const io = new IntersectionObserver(
      ([e]) => setDividerAbove(!e.isIntersecting && e.boundingClientRect.top < (e.rootBounds?.top ?? 0)),
      { root }
    );
    io.observe(divider);
    return () => io.disconnect();
  }, [divider]);
  const showJump = !!divider && dividerAbove && !!firstNewId && dismissed !== firstNewId && newSince != null;

  const days = byDay(data ?? []);
  // the sentinel at the top (the list is column-reversed) pulls in older pages as it scrolls into view
  const watchTop = (el: HTMLDivElement | null) => {
    if (!el) return;
    const io = new IntersectionObserver(
      ([e]) => {
        if (e.isIntersecting && canLoadMore) loadMore();
      },
      { threshold: 1 }
    );
    io.observe(el);
    return () => io.disconnect();
  };

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
    {showJump && (
      <div className="absolute inset-x-0 top-0 z-20 flex justify-center px-4 pt-2">
        <div
          role="status"
          className="flex items-center overflow-hidden rounded-full bg-[#1264a3] text-[13px] font-bold text-white shadow-md"
        >
          <button
            onClick={() => divider?.scrollIntoView({ block: "center", behavior: "smooth" })}
            className="flex items-center gap-1.5 py-1.5 pl-3 pr-2 hover:bg-[#0b4c7c]"
          >
            <ArrowUp className="size-3.5" />
            {unreadCount} new {unreadCount === 1 ? "message" : "messages"} since {format(new Date(newSince), "h:mm a")}
          </button>
          <button
            aria-label="Mark as read"
            title="Mark as read"
            onClick={() => setDismissed(firstNewId ?? null)}
            className="flex items-center gap-1 border-l border-white/30 py-1.5 pl-2 pr-3 hover:bg-[#0b4c7c]"
          >
            Mark as read <X className="size-3.5" />
          </button>
        </div>
      </div>
    )}
    <div ref={scrollRef} className="flex-1 min-h-0 flex flex-col-reverse pb-4 overflow-y-auto messages-scrollbar">
      {pendingKey && (
        <PendingList
          pendingKey={pendingKey}
          latest={data}
          authorName={me?.name ?? "You"}
          authorImage={me?.image}
          myMemberId={currentMember?._id}
        />
      )}
      {days.map(([day, rows]) => (
        <div key={day}>
          <Divider>{dayLabel(rows[0]._creationTime)}</Divider>
          {rows.map((m, i) => {
            const isNew = m._id === firstNewId;
            return (
              <div key={m._id}>
              {isNew && (
                <div ref={setDivider} className="relative my-1 flex items-center" role="separator" aria-label="New messages">
                  <hr className="flex-1 border-t border-[#e01e5a]" />
                  <span className="ml-1 mr-4 text-xs font-bold text-[#e01e5a]">New</span>
                </div>
              )}
              <Message
                id={m._id}
                body={m.body}
                image={m.image}
                file={m.file}
                createdAt={m._creationTime}
                updatedAt={m.updatedAt}
                memberId={m.memberId}
                isAuthor={m.memberId === currentMember?._id}
                authorName={m.user.name}
                authorImage={m.user.image}
                authorStatus={{ emoji: m.member?.statusEmoji, text: m.member?.statusText }}
                appName={m.appName}
                reactions={m.reactions}
                pinnedBy={m.pinnedBy}
                broadcastRoot={m.broadcastRoot}
                threadCount={m.threadCount}
                threadName={m.threadName}
                threadImage={m.threadImage}
                threadTimestamp={m.threadTimestamp}
                hideThreadButton={variant === "thread"}
                isCompact={!isNew && continuesRun(rows[i - 1], m)}
                isEditing={editingId === m._id}
                setEditingId={setEditingId}
              />
              </div>
            );
          })}
        </div>
      ))}
      <div className="h-1" ref={watchTop} />
      {isLoadingMore && (
        <Divider>
          <Loader className="size-4 animate-spin" />
        </Divider>
      )}
      {variant === "channel" && !!channelName && !!channelCreationTime && (
        <ChannelHero
          name={channelName}
          creationTime={channelCreationTime}
          isPrivate={channelPrivate}
          description={channelDescription}
          creator={channelCreator}
        />
      )}
      {variant === "conversation" && <ConversationHero name={memberName} image={memberImage} />}
    </div>
    </div>
  );
};
