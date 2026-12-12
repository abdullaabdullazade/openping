// One row in the channel sidebar: a channel, or a fixed page (Threads, Drafts…).

import Link from "next/link";
import { cva, type VariantProps } from "class-variance-authority";
import type { LucideIcon } from "lucide-react";
import type { IconType } from "react-icons/lib";

import { Button } from "@/components/ui/button";
import { prefetchChannel } from "@/features/conversations/conversation-cache";
import { useWorkspaceId } from "@/hooks/use-workspace-id";
import { cn } from "@/lib/utils";

const rowStyle = cva("flex h-7 items-center justify-start gap-1.5 overflow-hidden px-[18px] text-sm font-normal", {
  variants: {
    variant: { default: "text-[#f9edffcc]", active: "bg-white/90 text-[#481349]" },
  },
  defaultVariants: { variant: "default" },
});

interface SidebarItemProps {
  isChannel: boolean;
  label: string;
  id: string;
  icon: LucideIcon | IconType;
  variant?: VariantProps<typeof rowStyle>["variant"];
  /** bold white label, like Slack's unread channels */
  unread?: boolean;
  /** explicit link (pages like Unreads) */
  href?: string;
  /** red mention count */
  badge?: number;
  /** Slack greys muted channels out and never makes them bold */
  muted?: boolean;
}

export const SidebarItem = ({ isChannel, label, id, icon: Icon, variant, unread, badge, href, muted }: SidebarItemProps) => {
  const workspaceId = useWorkspaceId();
  const base = `/workspace/${workspaceId}`;
  // isChannel: true → channel, false → Threads, left out → Drafts & Sent
  const channel = isChannel === true;
  const target = href ?? (channel ? `${base}/channel/${id}` : isChannel === false ? `${base}/threads` : `${base}/drafts`);
  const warm = channel ? () => prefetchChannel(id) : undefined;

  return (
    <Button
      variant="transparent"
      size="sm"
      asChild
      className={cn(
        rowStyle({ variant }),
        unread && !muted && "text-white font-bold",
        muted && variant !== "active" && "opacity-50"
      )}
    >
      <Link
        href={target}
        data-nav={channel ? "conv" : undefined}
        data-unread={channel && unread && !muted ? "" : undefined}
        onMouseEnter={warm}
        onFocus={warm}
      >
        <Icon className="mr-1 size-3.5 shrink-0" />
        <span className="truncate text-sm">{label}</span>
        {!!badge && <UnreadBadge count={badge} />}
      </Link>
    </Button>
  );
};

export const UnreadBadge = ({ count }: { count: number }) => (
  <span className="ml-auto shrink-0 min-w-[18px] h-[18px] px-1.5 rounded-full bg-[#cd2553] text-white text-[11px] font-bold leading-[18px] text-center">
    {count > 99 ? "99+" : count}
  </span>
);
