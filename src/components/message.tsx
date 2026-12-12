import { memo, useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { toast } from "sonner";
import { format, isToday, isYesterday } from "date-fns";
import { Bookmark as BookmarkIcon, Pin as PinIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { api } from "@/lib/backend/api";
import { useMutation } from "@/lib/backend/react";
import { Doc, Id } from "@/lib/backend/types";
import type { FileInfo } from "@/lib/backend/types";
import { describeTime } from "@/lib/when";
import { usePanel } from "@/hooks/use-panel";
import { useConfirm } from "@/hooks/use-confirm";
import { useWorkspaceId } from "@/hooks/use-workspace-id";
import { markUnread } from "@/features/realtime";
import { useSavedIds, useToggleSaved } from "@/features/extra/api";
import { useCurrentMember } from "@/features/members/api/use-current-member";
import { useUpdateMessage } from "@/features/messages/api/use-update-message";
import { useRemoveMessage } from "@/features/messages/api/use-remove-message";
import { useToggleReaction } from "@/features/reactions/api/use-toggle-reaction";
import { ForwardDialog } from "@/features/messages/components/forward-dialog";
import { RemoteBadge } from "@/features/federation/components/badges";
import Renderer from "@/components/renderer";
import { Avatar, AvatarFallback, AvatarImage } from "./ui/avatar";
import { FileCard } from "./file-card";
import { Hint } from "./hint";
import { LinkPreviews } from "./link-previews";
import { Reactions } from "./reactions";
import { ThreadBar } from "./thread-bar";
import { Thumbnail } from "./thumbnail";
import { Toolbar } from "./toolbar";

const Editor = dynamic(() => import("@/components/Editor"), { ssr: false });

type ReactionSummary = Omit<Doc<"reactions">, "memberId"> & { count: number; memberIds: Id<"members">[] };

interface MessageProps {
  id: Id<"messages">;
  memberId: Id<"members">;
  authorImage?: string;
  authorName?: string;
  authorStatus?: { emoji?: string; text?: string };
  /** posted by an app (webhook): no profile, Slack's APP tag */
  appName?: string;
  isAuthor: boolean;
  reactions: Array<ReactionSummary>;
  body: Doc<"messages">["body"];
  image: string | null | undefined;
  file?: FileInfo;
  createdAt: Doc<"messages">["_creationTime"];
  updatedAt: Doc<"messages">["updatedAt"];
  isEditing: boolean;
  /** continues the sender's run: no avatar/name, the time shows in the gutter on hover */
  isCompact?: boolean;
  setEditingId: (id: Id<"messages"> | null) => void;
  /** set inside a thread panel: the row is a reply */
  hideThreadButton?: boolean;
  threadCount?: number;
  threadImage?: string;
  threadName?: string;
  threadTimestamp?: number;
  /** Slack "Pinned by …" */
  pinnedBy?: { name: string; memberId: Id<"members"> };
  /** "Also send to #channel" copy of a thread reply */
  broadcastRoot?: { id: Id<"messages">; text: string };
}

/** "Today at 3:42:10 PM" / "Mar 4, 2025 at …" — the timestamp's tooltip */
const fullTime = (t: number) => {
  const day = isToday(t) ? "Today" : isYesterday(t) ? "Yesterday" : format(t, "MMM d, yyyy");
  return `${day} at ${format(t, "h:mm:ss a")}`;
};

const MessageImpl = (props: MessageProps) => {
  const { id, memberId, isAuthor, authorImage, authorName = "Member", authorStatus, appName } = props;
  const { body, image, file, createdAt, updatedAt, reactions, pinnedBy, broadcastRoot } = props;
  const { isEditing, isCompact, setEditingId, hideThreadButton } = props;
  const { parentMessageId, onOpenProfile, onOpenMessage, onClose } = usePanel();
  // opened from search / activity / a link: flash it yellow (Slack) and bring it into view
  const highlighted = !hideThreadButton && parentMessageId === id;
  const rowRef = useRef<HTMLDivElement>(null);
  // the hover bar (emoji, menus, dialogs) is heavy: mount it only for the row
  // under the pointer / focus, like Slack
  const [hovered, setHovered] = useState(false);
  const [barActive, setBarActive] = useState(false);
  const [forwarding, setForwarding] = useState(false);
  const showBar = (hovered || barActive) && !isEditing;
  const rowHandlers = {
    onMouseEnter: () => setHovered(true),
    // a row re-mounted under a resting pointer gets no mouseenter: any move brings the bar back
    onMouseMove: () => setHovered(true),
    onMouseLeave: () => setHovered(false),
    onFocusCapture: () => setHovered(true),
  };
  useEffect(() => {
    if (highlighted || isEditing) rowRef.current?.scrollIntoView({ block: "nearest" });
  }, [highlighted, isEditing]);

  const [ConfirmDialog, confirm] = useConfirm(
    "Delete Message",
    "Are you sure you want to delete this message? This action is irreversible."
  );
  const edit = useUpdateMessage();
  const remove = useRemoveMessage();
  const react = useToggleReaction();
  const isPending = edit.isPending || react.isPending;

  const workspaceId = useWorkspaceId();
  const { data: savedIds } = useSavedIds({ workspaceId });
  const { mutate: toggleSaved } = useToggleSaved();
  const isSaved = !!savedIds?.includes(id);
  const handleSave = () =>
    toggleSaved({ messageId: id }).then((nowSaved) =>
      toast.success(nowSaved ? "Saved for later" : "Removed from Later")
    );

  const copy = (text: string, done: string) =>
    navigator.clipboard
      .writeText(text)
      .then(() => toast.success(done))
      .catch(() => toast.error("Couldn't copy"));
  const handleCopyLink = () => {
    const root = hideThreadButton ? parentMessageId : id;
    copy(`${window.location.origin}${window.location.pathname}?parentMessageId=${root}`, "Link copied");
  };
  const handleCopyText = () => {
    let text = body;
    try {
      const ops = (JSON.parse(body) as { ops?: { insert?: unknown }[] }).ops ?? [];
      text = ops.map((o) => (typeof o.insert === "string" ? o.insert : "")).join("").trim();
    } catch {}
    copy(text, "Text copied");
  };
  const createReminder = useMutation(api.reminders.create);
  const handleRemind = (at: Date) =>
    createReminder({ workspaceId, messageId: id, remindAt: at.getTime() })
      .then(() => toast.success(`I'll remind you about this message ${describeTime(at)}`))
      .catch((e) => toast.error(e instanceof Error && e.message ? e.message : "Couldn't set reminder"));
  const togglePin = useMutation(api.pins.toggle);
  const { data: currentMember } = useCurrentMember({ workspaceId });
  // thread replies can't be pinned (Slack pins whole conversations' messages)
  const handlePin = hideThreadButton
    ? undefined
    : () =>
        togglePin({ messageId: id })
          .then((now) => toast.success(now ? "Pinned to this conversation" : "Removed from pinned items"))
          .catch((e) => toast.error(e instanceof Error && e.message ? e.message : "Couldn't pin"));
  const pinnedByMe = pinnedBy && pinnedBy.memberId === currentMember?._id;
  const banners = (
    <>
      {pinnedBy && (
        <div className="flex items-center gap-2 text-[13px] text-[#616061]" data-pinned>
          <span className="flex w-10 shrink-0 justify-end">
            <PinIcon className="size-3.5 fill-[#e8912d] text-[#e8912d]" />
          </span>
          <span>
            Pinned by <span className="font-bold">{pinnedByMe ? "you" : pinnedBy.name}</span>
          </span>
        </div>
      )}
      {isSaved && (
        <div className="flex items-center gap-2 text-[13px] font-bold text-[#e8912d]">
          <span className="flex w-10 shrink-0 justify-end">
            <BookmarkIcon className="size-3.5 fill-current" />
          </span>
          Saved for later
        </div>
      )}
    </>
  );
  const handleMarkUnread = () =>
    markUnread({ _id: id, _creationTime: createdAt })
      .then(() => toast.success("Marked unread"))
      .catch(() => toast.error("Couldn't mark unread"));

  const handleReaction = (value: string) =>
    react.mutate({ messageId: id, value }, { onError: () => toast.error("Failed to toggle reaction") });

  const confirmDelete = async () => {
    if (!(await confirm())) return;
    remove.mutate(
      { id },
      {
        // deleting the root of the open thread closes the panel
        onSuccess: () => parentMessageId === id && onClose(),
        onError: () => toast.error("Failed to delete message"),
      }
    );
  };

  const saveEdit = ({ body }: { body: string }) =>
    edit.mutate(
      { id, body },
      { onSuccess: () => setEditingId(null), onError: () => toast.error("Failed to update message") }
    );

  const openThread = () => onOpenMessage(id);
  const openProfile = () => {
    if (!appName) onOpenProfile(memberId);
  };

  const editor = (
    <div className={isCompact ? "h-full w-full" : "w-full"}>
      <Editor
        variant="update"
        defaultValue={JSON.parse(body)}
        disabled={isPending}
        onSubmit={saveEdit}
        onCancel={() => setEditingId(null)}
      />
    </div>
  );

  // everything below the name line, shared by full and compact rows
  const content = (
    <>
      {broadcastRoot && (
        <p className="text-[13px] text-[#616061]">
          replied to a thread:{" "}
          <button onClick={() => onOpenMessage(broadcastRoot.id)} className="text-[#1264a3] hover:underline">
            {broadcastRoot.text || "View thread"}
          </button>
        </p>
      )}
      <Renderer value={body} edited={!!updatedAt} />
      <LinkPreviews body={body} />
      <Thumbnail url={image} />
      {file && <FileCard file={file} />}
      <Reactions data={reactions} onChange={handleReaction} />
      <ThreadBar
        count={props.threadCount}
        image={props.threadImage}
        name={props.threadName}
        timestamp={props.threadTimestamp}
        onClick={openThread}
      />
    </>
  );

  const header = (
    <div className="text-sm">
      <button onClick={openProfile} className={cn("font-bold text-primary", appName ? "cursor-default" : "hover:underline")}>
        {authorName}
      </button>
      {appName && (
        <span className="ml-1 rounded-sm bg-[#1d1c1d14] px-1 py-px align-[1px] text-[10px] font-bold text-[#616061]">APP</span>
      )}
      {!appName && <RemoteBadge workspaceId={workspaceId} memberId={memberId} />}
      {authorStatus?.emoji && (
        <Hint label={authorStatus.text || authorStatus.emoji}>
          <span className="ml-1 cursor-default text-[13px]">{authorStatus.emoji}</span>
        </Hint>
      )}
      <span>&nbsp;&nbsp;</span>
      <Hint label={fullTime(createdAt)}>
        <button className="text-xs text-muted-foreground hover:underline">{format(createdAt, "h:mm a")}</button>
      </Hint>
    </div>
  );

  // left column: the author's avatar, or (compact) the hover-only time
  const gutter = isCompact ? (
    <Hint label={fullTime(createdAt)}>
      <button className="w-[40px] text-center text-xs leading-[22px] text-muted-foreground opacity-0 hover:underline group-hover:opacity-100">
        {format(createdAt, "hh:mm")}
      </button>
    </Hint>
  ) : (
    <button onClick={openProfile} className={appName ? "cursor-default" : undefined}>
      <Avatar>
        <AvatarImage src={appName ? undefined : authorImage} />
        <AvatarFallback className={appName ? "bg-[#1264a3] text-white" : undefined}>
          {authorName.charAt(0).toUpperCase()}
        </AvatarFallback>
      </Avatar>
    </button>
  );

  return (
    <>
      <ConfirmDialog />
      <ForwardDialog open={forwarding} onOpenChange={setForwarding} body={body} authorName={authorName} />
      <div
        ref={rowRef}
        {...rowHandlers}
        data-message-row={id}
        className={cn(
          "group relative flex flex-col gap-0.5 px-5 hover:bg-[#f8f8f8]",
          isCompact ? "py-1" : "pb-1 pt-2",
          highlighted && "os-flash",
          (isSaved || pinnedBy) && "bg-[#fef9ec] hover:bg-[#fdf3d6]",
          isEditing && "bg-[#f2c74433] hover:bg-[#f2c74433]",
          remove.isPending && "os-removing"
        )}
      >
        {banners}
        <div className="flex items-start gap-2">
          {gutter}
          {isEditing ? (
            editor
          ) : isCompact ? (
            <div className="flex w-full flex-col">{content}</div>
          ) : (
            <div className="flex w-full flex-col overflow-hidden">
              {header}
              {content}
            </div>
          )}
        </div>
        {showBar && (
          <Toolbar
            isAuthor={isAuthor}
            isPending={isPending}
            hideThreadButton={hideThreadButton}
            handleEdit={() => setEditingId(id)}
            handleThread={openThread}
            handleDelete={confirmDelete}
            handleReaction={handleReaction}
            isSaved={isSaved}
            handleSave={handleSave}
            handleMarkUnread={handleMarkUnread}
            handleCopyLink={handleCopyLink}
            handleCopyText={handleCopyText}
            handleRemind={handleRemind}
            isPinned={!!pinnedBy}
            handlePin={handlePin}
            handleForward={() => setForwarding(true)}
            onActiveChange={setBarActive}
          />
        )}
      </div>
    </>
  );
};

// rows re-render only when their own data changed (cache keeps unchanged
// objects identical); authorStatus is compared by value since callers build it inline
export const Message = memo(MessageImpl, (a, b) => {
  for (const k of Object.keys(b) as (keyof MessageProps)[]) {
    if (k === "authorStatus") {
      if (a.authorStatus?.emoji !== b.authorStatus?.emoji || a.authorStatus?.text !== b.authorStatus?.text) return false;
    } else if (a[k] !== b[k]) return false;
  }
  return Object.keys(a).length === Object.keys(b).length;
});
