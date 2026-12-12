// DM header: the other person (click for their profile), star, huddle and the
// "more" menu (mute).

import { FaChevronDown } from "react-icons/fa";
import { Bell, BellOff, MoreVertical, Star } from "lucide-react";

import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { usePref } from "@/features/channels/prefs";
import { HuddleButton } from "@/features/huddle/huddle-button";
import { useWorkspaceId } from "@/hooks/use-workspace-id";
import type { Id } from "@/lib/backend/types";
import { cn } from "@/lib/utils";

interface HeaderProps {
  /** the other person in the DM */
  memberName?: string;
  /** their avatar URL */
  memberImage?: string;
  /** clicking the name opens their profile */
  onClick?: () => void;
  /** enables star, huddle and the mute menu */
  conversationId?: Id<"conversations">;
}

export function Header({ memberName, memberImage, onClick, conversationId }: HeaderProps) {
  const initial = memberName?.charAt(0).toUpperCase();
  return (
    <div className="flex h-[49px] items-center overflow-hidden border-b bg-white px-4">
      <Button variant="ghost" size="sm" onClick={onClick} className="w-auto overflow-hidden px-2 text-lg font-semibold">
        <Avatar className="mr-2 size-6">
          <AvatarImage src={memberImage} alt={memberName ?? ""} />
          <AvatarFallback>{initial}</AvatarFallback>
        </Avatar>
        <span className="truncate">{memberName}</span>
        <FaChevronDown className="ml-2 size-2.5" />
      </Button>
      {conversationId && <DmStar conversationId={conversationId} />}
      <div className="ml-auto flex items-center gap-x-2">
        <HuddleButton conversationId={conversationId} />
        {conversationId && <DmMenu conversationId={conversationId} />}
      </div>
    </div>
  );
}

const DmStar = ({ conversationId }: { conversationId: Id<"conversations"> }) => {
  const { starred, toggleStar } = usePref(useWorkspaceId(), { conversationId });
  return (
    <button
      onClick={toggleStar}
      aria-label={starred ? "Unstar conversation" : "Star conversation"}
      aria-pressed={starred}
      title={starred ? "Unstar conversation" : "Star conversation"}
      className="flex size-7 shrink-0 items-center justify-center rounded-md hover:bg-[#f8f8f8]"
    >
      <Star className={cn("size-4", starred ? "fill-[#e8912d] text-[#e8912d]" : "text-[#616061]")} />
    </button>
  );
};

const DmMenu = ({ conversationId }: { conversationId: Id<"conversations"> }) => {
  const { muted, toggleMute } = usePref(useWorkspaceId(), { conversationId });
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger
        aria-label="More conversation actions"
        className="flex size-7 items-center justify-center rounded-md outline-none hover:bg-gray-100"
      >
        <MoreVertical className="size-4 text-muted-foreground" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuItem onClick={toggleMute}>
          {muted ? <Bell className="mr-2 size-4" /> : <BellOff className="mr-2 size-4" />}
          {muted ? "Unmute conversation" : "Mute conversation"}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
};
