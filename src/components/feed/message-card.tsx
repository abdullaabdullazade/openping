"use client";

import Link from "next/link";
import { format, isToday, isYesterday } from "date-fns";
import type { ReactNode } from "react";

import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { deltaToText } from "@/lib/delta";
import type { Id } from "@/lib/backend/types";

export type MessageLocation =
  | { kind: "channel"; channelId: Id<"channels">; label: string }
  | { kind: "dm"; memberId?: Id<"members">; label: string }
  | { kind: "unknown"; label: string };

export const formatWhen = (t: number) =>
  isToday(t) ? format(t, "h:mm a") : isYesterday(t) ? `Yesterday ${format(t, "h:mm a")}` : format(t, "MMM d, h:mm a");

/** Link that opens the message (in its thread panel) in its channel or DM. */
export function messageHref(
  workspaceId: string,
  location: MessageLocation,
  message: { _id: string; parentMessageId?: string }
) {
  const root = message.parentMessageId ?? message._id;
  if (location.kind === "channel") return `/workspace/${workspaceId}/channel/${location.channelId}?parentMessageId=${root}`;
  if (location.kind === "dm" && location.memberId)
    return `/workspace/${workspaceId}/member/${location.memberId}?parentMessageId=${root}`;
  return `/workspace/${workspaceId}`;
}

export const MessageCard = ({
  href,
  name,
  image,
  location,
  time,
  body,
  badge,
  aside,
}: {
  href: string;
  name?: string;
  image?: string;
  location: string;
  time: number;
  body: string;
  badge?: ReactNode;
  aside?: ReactNode;
}) => (
  <Link href={href} className="group flex gap-x-3 px-5 py-3 border-b hover:bg-[#f8f8f8] transition">
    <Avatar className="size-9 rounded-md shrink-0">
      <AvatarImage src={image} />
      <AvatarFallback className="rounded-md">{name?.charAt(0).toUpperCase()}</AvatarFallback>
    </Avatar>
    <div className="min-w-0 flex-1">
      <div className="flex items-center gap-x-2 text-xs text-muted-foreground">
        {badge}
        <span className="font-semibold">{location}</span>
        <span className="ml-auto shrink-0">{formatWhen(time)}</span>
      </div>
      <p className="text-[15px] font-bold text-[#1d1c1d] leading-6">{name}</p>
      <p className="text-[15px] text-[#1d1c1d] line-clamp-2 break-words">{deltaToText(body)}</p>
    </div>
    {aside}
  </Link>
);
