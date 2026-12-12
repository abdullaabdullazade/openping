import { formatDistanceToNow } from "date-fns";
import { ChevronRight } from "lucide-react";
import { Avatar, AvatarFallback, AvatarImage } from "./ui/avatar";

interface ThreadBarProps {
  count?: number;
  image?: string;
  name?: string;
  timestamp?: number;
  onClick?: () => void;
}

// "3 replies · Last reply 5 minutes ago" under a message; swaps to "View Thread" on hover.
export const ThreadBar = ({ count, image, name = "Member", timestamp, onClick }: ThreadBarProps) => {
  if (!count || !timestamp) return null;
  const label = count === 1 ? "reply" : "replies";
  const hint = "text-xs text-muted-foreground truncate";

  return (
    <button
      onClick={onClick}
      className="group/thread-bar flex max-w-[600px] items-center justify-start rounded-md border border-transparent p-1 transition hover:border-border hover:bg-white"
    >
      <div className="flex items-center gap-2 overflow-hidden">
        <Avatar className="size-6 shrink-0">
          <AvatarImage src={image} />
          <AvatarFallback>{name[0]?.toUpperCase() ?? ""}</AvatarFallback>
        </Avatar>
        <span className="truncate text-xs font-bold text-sky-700 hover:underline">
          {count} {label}
        </span>
        <span className={`${hint} block group-hover/thread-bar:hidden`}>
          Last reply {formatDistanceToNow(timestamp, { addSuffix: true })}
        </span>
        <span className={`${hint} hidden group-hover/thread-bar:block`}>View Thread</span>
      </div>
      <ChevronRight className="ml-auto size-4 shrink-0 text-muted-foreground opacity-0 group-hover/thread-bar:opacity-100" />
    </button>
  );
};
