// A direct-message row in the sidebar: avatar with presence, name, status, badge.

import Link from "next/link";
import { cva, type VariantProps } from "class-variance-authority";

import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { prefetchDm } from "@/features/conversations/conversation-cache";
import { useWorkspaceId } from "@/hooks/use-workspace-id";
import type { Id } from "@/lib/backend/types";
import { cn } from "@/lib/utils";

import { UnreadBadge } from "./sidebar-item";

const rowStyle = cva("flex h-7 items-center justify-start gap-1.5 overflow-hidden px-4 text-sm font-normal", {
  variants: {
    variant: { default: "text-[#f9edffcc]", active: "bg-white/90 text-[#481349]" },
  },
  defaultVariants: { variant: "default" },
});

interface UserItemProps {
  id: Id<"members">;
  label?: string;
  image?: string;
  variant?: VariantProps<typeof rowStyle>["variant"];
  online?: boolean;
  isYou?: boolean;
  unread?: boolean;
  badge?: number;
  statusEmoji?: string;
  statusText?: string;
  muted?: boolean;
  /** notifications paused (Slack shows a little "z") */
  dnd?: boolean;
}

export const UserItem = ({
  id,
  label = "Member",
  image,
  variant,
  online,
  isYou,
  unread,
  badge,
  statusEmoji,
  statusText,
  muted,
  dnd,
}: UserItemProps) => {
  const workspaceId = useWorkspaceId();
  const warm = () => prefetchDm(workspaceId, id);
  const bold = unread && !muted;

  return (
    <Button
      variant="transparent"
      size="sm"
      asChild
      className={cn(rowStyle({ variant }), bold && "text-white font-bold", muted && variant !== "active" && "opacity-50")}
    >
      <Link
        href={`/workspace/${workspaceId}/member/${id}`}
        data-nav="conv"
        data-unread={bold ? "" : undefined}
        onMouseEnter={warm}
        onFocus={warm}
      >
        <span className="relative mr-1 shrink-0">
          <Avatar className="size-5 rounded-md">
            <AvatarImage src={image} className="rounded-md" />
            <AvatarFallback className="rounded-md">{label.charAt(0).toUpperCase()}</AvatarFallback>
          </Avatar>
          <PresenceDot online={!!online} active={variant === "active"} />
          {dnd && (
            <span
              title="Notifications paused"
              className="absolute -right-1.5 -top-1.5 text-[9px] font-black leading-none text-[#f9edffcc]"
            >
              z
            </span>
          )}
        </span>
        <span className="truncate text-sm">{label}</span>
        {statusEmoji && (
          <span className="shrink-0 text-[13px]" title={statusText || undefined}>
            {statusEmoji}
          </span>
        )}
        {isYou && <span className="text-xs opacity-60 font-normal shrink-0">you</span>}
        {!!badge && <UnreadBadge count={badge} />}
      </Link>
    </Button>
  );
};

/** Slack presence: filled green = active, hollow = away. */
export const PresenceDot = ({ online, active }: { online: boolean; active?: boolean }) => (
  <span
    className={cn(
      "absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full border-2",
      active ? "border-[#f2f2f2]" : "border-[#5E2C5F]",
      online ? "bg-[#2bac76]" : active ? "bg-[#f2f2f2]" : "bg-[#5E2C5F]",
      !online && "ring-1 ring-inset ring-current"
    )}
    title={online ? "Active" : "Away"}
  />
);
