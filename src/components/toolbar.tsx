import { useEffect, useState } from "react";
import { Bookmark, BookmarkCheck, Copy, Link2, MessageSquareTextIcon, MoreVertical, Pencil, Smile, Trash2, Mail, Clock, Pin, PinOff, Forward } from "lucide-react";
import { cn } from "@/lib/utils";
import { REMIND_PRESETS } from "@/lib/when";
import { useWorkspaceId } from "@/hooks/use-workspace-id";
import { usePermissions } from "@/features/governance/api";
import { Button } from "./ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { EmojiPopover } from "./emoji-popover";
import { TimePickerDialog } from "./time-picker-dialog";
import { Hint } from "./hint";

interface ToolbarProps {
  isAuthor: boolean;
  isPending: boolean;
  handleEdit: () => void;
  handleThread: () => void;
  handleDelete: () => void;
  handleReaction: (value: string) => void;
  hideThreadButton?: boolean;
  isSaved?: boolean;
  handleSave?: () => void;
  handleMarkUnread?: () => void;
  handleCopyLink?: () => void;
  handleCopyText?: () => void;
  handleRemind?: (at: Date) => void;
  isPinned?: boolean;
  handlePin?: () => void;
  handleForward?: () => void;
  /** a menu / picker / dialog of the bar is open: keep it mounted */
  onActiveChange?: (active: boolean) => void;
}

const QUICK_REACTIONS = ["✅", "👀", "🙌"];

/** one square button of the bar, labelled for both the tooltip and screen readers */
const BarButton = ({
  label,
  onClick,
  disabled,
  className,
  children,
}: {
  label: string;
  onClick?: () => void;
  disabled?: boolean;
  className?: string;
  children: React.ReactNode;
}) => (
  <Hint label={label}>
    <Button variant="ghost" size="iconSm" className={className} aria-label={label} onClick={onClick} disabled={disabled}>
      {children}
    </Button>
  </Hint>
);

// Slack's message hover bar: quick reactions | emoji · thread · save · ⋮ More actions
export const Toolbar = (props: ToolbarProps) => {
  const { isAuthor, isPending, handleEdit, handleThread, handleDelete, handleReaction, hideThreadButton } = props;
  const { isSaved, handleSave, handleMarkUnread, handleCopyLink, handleCopyText, handleRemind } = props;
  const { isPinned, handlePin, handleForward, onActiveChange } = props;
  // moderators (delete_others_messages) can delete anyone's message
  const { can } = usePermissions(useWorkspaceId());
  const canDelete = isAuthor || can("delete_others_messages");
  // keep the bar visible while its menu / emoji picker is open
  const [menuOpen, setMenuOpen] = useState(false);
  const [customRemind, setCustomRemind] = useState(false);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const active = menuOpen || customRemind || emojiOpen;
  useEffect(() => {
    onActiveChange?.(active);
  }, [active, onActiveChange]);
  const saveLabel = isSaved ? "Remove from Later" : "Save for later";

  return (
    <div className="absolute -top-4 right-5 z-10">
      <div
        className={cn(
          "flex items-center rounded-lg border bg-white p-0.5 shadow-md",
          active ? "opacity-100" : "opacity-0 group-hover:opacity-100"
        )}
      >
        {QUICK_REACTIONS.map((emoji) => (
          <BarButton
            key={emoji}
            label={`React with ${emoji}`}
            className="text-base"
            onClick={() => handleReaction(emoji)}
            disabled={isPending}
          >
            {emoji}
          </BarButton>
        ))}
        <div className="mx-0.5 h-5 w-px bg-border" />
        <EmojiPopover hint="Find another reaction" onOpenChange={setEmojiOpen} onEmojiSelect={({ native }) => handleReaction(native)}>
          <Button variant="ghost" size="iconSm" disabled={isPending} aria-label="Add reaction">
            <Smile className="size-4" />
          </Button>
        </EmojiPopover>
        {!hideThreadButton && (
          <BarButton label="Reply in thread" onClick={handleThread} disabled={isPending}>
            <MessageSquareTextIcon className="size-4" />
          </BarButton>
        )}
        {handleSave && (
          <BarButton label={saveLabel} onClick={handleSave} disabled={isPending}>
            {isSaved ? <BookmarkCheck className="size-4 text-[#1264a3]" /> : <Bookmark className="size-4" />}
          </BarButton>
        )}
        <DropdownMenu modal={false} open={menuOpen} onOpenChange={setMenuOpen}>
          <Hint label="More actions">
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="iconSm" aria-label="More actions" disabled={isPending}>
                <MoreVertical className="size-4" />
              </Button>
            </DropdownMenuTrigger>
          </Hint>
          <DropdownMenuContent align="end" className="w-60 py-2">
            {handleMarkUnread && (
              <DropdownMenuItem onClick={handleMarkUnread}>
                <Mail className="mr-2 size-4" /> Mark unread
              </DropdownMenuItem>
            )}
            {handleRemind && (
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>
                  <Clock className="mr-2 size-4" /> Remind me about this
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="w-56 py-2">
                  {REMIND_PRESETS.map((p) => (
                    <DropdownMenuItem key={p.label} onClick={() => handleRemind(p.at())}>
                      {p.label}
                      {p.hint && <DropdownMenuShortcut>{p.hint}</DropdownMenuShortcut>}
                    </DropdownMenuItem>
                  ))}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={() => setCustomRemind(true)}>Custom…</DropdownMenuItem>
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            )}
            {handlePin && (
              <DropdownMenuItem onClick={handlePin}>
                {isPinned ? <PinOff className="mr-2 size-4" /> : <Pin className="mr-2 size-4" />}
                {isPinned ? "Un-pin from this conversation" : "Pin to this conversation"}
                <DropdownMenuShortcut>P</DropdownMenuShortcut>
              </DropdownMenuItem>
            )}
            {handleForward && (
              <DropdownMenuItem onClick={handleForward}>
                <Forward className="mr-2 size-4" /> Forward message…
                <DropdownMenuShortcut>F</DropdownMenuShortcut>
              </DropdownMenuItem>
            )}
            {handleCopyLink && (
              <DropdownMenuItem onClick={handleCopyLink}>
                <Link2 className="mr-2 size-4" /> Copy link
              </DropdownMenuItem>
            )}
            {handleCopyText && (
              <DropdownMenuItem onClick={handleCopyText}>
                <Copy className="mr-2 size-4" /> Copy text
              </DropdownMenuItem>
            )}
            {canDelete && <DropdownMenuSeparator />}
            {isAuthor && (
              <DropdownMenuItem onClick={handleEdit}>
                <Pencil className="mr-2 size-4" /> Edit message
                <DropdownMenuShortcut>E</DropdownMenuShortcut>
              </DropdownMenuItem>
            )}
            {canDelete && (
              <DropdownMenuItem onClick={handleDelete} className="text-[#e01e5a] focus:bg-[#e01e5a] focus:text-white">
                <Trash2 className="mr-2 size-4" /> Delete message…
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {handleRemind && (
        <TimePickerDialog
          open={customRemind}
          onOpenChange={setCustomRemind}
          title="Remind me about this"
          confirmLabel="Set reminder"
          onPick={handleRemind}
        />
      )}
    </div>
  );
};
