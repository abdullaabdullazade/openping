"use client";

// Channel header: name (opens details), star, topic, member faces + huddle +
// "more" menu, then the Messages / Files / Pins tabs and the bookmarks bar.

import { useMemo, useState } from "react";
import { FaChevronDown } from "react-icons/fa";
import { toast } from "sonner";
import { Bell, BellOff, FileText, Info, Pin, Star, Link2, LogOut, MessageSquareText, MoreVertical } from "lucide-react";

import { Tab } from "@/components/feed/page-shell";
import { usePinCount } from "@/components/feed/pinned-list";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { BookmarksBar } from "@/features/bookmarks/bookmarks-bar";
import { ChannelDetails, ChannelIcon, type DetailsTab } from "@/features/channels/components/channel-details";
import { usePref } from "@/features/channels/prefs";
import { useChannelTab } from "@/features/channels/store/use-channel-tab";
import { HuddleButton } from "@/features/huddle/huddle-button";
import { useGetMembers } from "@/features/members/api/use-get-members";
import { useWorkspaceId } from "@/hooks/use-workspace-id";
import { api } from "@/lib/backend/api";
import { useMutation, useQuery } from "@/lib/backend/react";
import type { ChannelView } from "@/lib/backend/types";
import { cn } from "@/lib/utils";

export const Header = ({ channel }: { channel: ChannelView }) => {
  const [tab, setTab] = useChannelTab();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [detailsTab, setDetailsTab] = useState<DetailsTab>("about");
  const pinCount = usePinCount({ channelId: channel._id });
  const openDetails = (which: DetailsTab) => {
    setDetailsTab(which);
    setDetailsOpen(true);
  };

  return (
    <div className="border-b bg-white">
      <ChannelDetails
        channel={channel}
        open={detailsOpen}
        onOpenChange={setDetailsOpen}
        tab={detailsTab}
        onTabChange={setDetailsTab}
      />
      <div className="flex h-[49px] items-center gap-2 overflow-hidden px-4">
        <button
          onClick={() => openDetails("about")}
          aria-label="Channel details"
          className="flex min-w-0 shrink-0 items-center gap-1 rounded-md px-2 py-1 text-lg font-black text-[#1d1c1d] hover:bg-[#f8f8f8]"
        >
          <ChannelIcon isPrivate={channel.isPrivate} className="size-[18px]" />
          <span className="truncate">{channel.name}</span>
          <FaChevronDown className="ml-0.5 size-2.5" />
        </button>
        <ChannelStar channel={channel} />
        {channel.topic && (
          <button
            onClick={() => openDetails("about")}
            title={channel.topic}
            className="min-w-0 truncate text-[13px] text-[#616061] hover:text-[#1d1c1d]"
          >
            {channel.topic}
          </button>
        )}
        <ChannelHeaderActions channel={channel} openDetails={openDetails} />
      </div>
      <div className="flex items-center gap-x-1 px-4 text-[13px]">
        <Tab active={tab !== "files" && tab !== "pins"} onClick={() => setTab(null)}>
          <MessageSquareText className="size-3.5" /> Messages
        </Tab>
        <Tab active={tab === "files"} onClick={() => setTab("files")}>
          <FileText className="size-3.5" /> Files
        </Tab>
        <Tab active={tab === "pins"} onClick={() => setTab("pins")}>
          <Pin className="size-3.5" /> Pins{pinCount ? ` ${pinCount}` : ""}
        </Tab>
        <BookmarksBar target={{ channelId: channel._id }} canEdit={channel.isMember && !channel.archivedAt} />
      </div>
    </div>
  );
};

const ChannelStar = ({ channel }: { channel: ChannelView }) => {
  const workspaceId = useWorkspaceId();
  const { starred, toggleStar } = usePref(workspaceId, { channelId: channel._id });
  return (
    <button
      onClick={toggleStar}
      aria-label={starred ? "Unstar channel" : "Star channel"}
      aria-pressed={starred}
      title={starred ? "Unstar channel" : "Star channel"}
      className="-ml-1 flex size-7 shrink-0 items-center justify-center rounded-md hover:bg-[#f8f8f8]"
    >
      <Star className={cn("size-4", starred ? "fill-[#e8912d] text-[#e8912d]" : "text-[#616061]")} />
    </button>
  );
};

const ChannelHeaderActions = ({
  channel,
  openDetails,
}: {
  channel: ChannelView;
  openDetails: (t: DetailsTab) => void;
}) => {
  const workspaceId = useWorkspaceId();
  const [, setTab] = useChannelTab();
  const ids = useQuery(api.channels.members, { id: channel._id });
  const { data: members } = useGetMembers({ workspaceId });
  const leave = useMutation(api.channels.leave);
  const { muted, toggleMute } = usePref(workspaceId, { channelId: channel._id });
  const shown = useMemo(() => {
    const inChannel = new Set(ids);
    return (members ?? []).filter((m) => inChannel.has(m._id)).slice(0, 3);
  }, [members, ids]);

  const copyLink = () => {
    navigator.clipboard
      .writeText(`${window.location.origin}/workspace/${workspaceId}/channel/${channel._id}`)
      .then(() => toast.success("Link copied"))
      .catch(() => toast.error("Could not copy link"));
  };

  return (
    <div className="ml-auto flex shrink-0 items-center gap-x-2">
      <button
        className="flex h-7 items-center gap-x-1 rounded-md border pl-1 pr-2 hover:bg-[#f8f8f8]"
        aria-label={`View all ${channel.memberCount} members`}
        title="View all members of this channel"
        onClick={() => openDetails("members")}
      >
        <div className="flex -space-x-1.5">
          {shown.map((m) => (
            <Avatar key={m._id} className="size-5 rounded-md ring-2 ring-white">
              <AvatarImage src={m.user.image} />
              <AvatarFallback className="text-[10px]">{m.user.name?.charAt(0).toUpperCase()}</AvatarFallback>
            </Avatar>
          ))}
        </div>
        <span className="text-xs font-bold text-[#1d1c1d]">{channel.memberCount}</span>
      </button>
      {channel.isMember && <HuddleButton channelId={channel._id} />}
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger
          aria-label="More channel actions"
          className="flex size-7 items-center justify-center rounded-md outline-none hover:bg-gray-100"
        >
          <MoreVertical className="size-4 text-muted-foreground" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56">
          <DropdownMenuItem onClick={() => openDetails("about")}>
            <Info className="mr-2 size-4" /> Open channel details
          </DropdownMenuItem>
          <DropdownMenuItem onClick={copyLink}>
            <Link2 className="mr-2 size-4" /> Copy link
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => setTab("files")}>
            <FileText className="mr-2 size-4" /> View files
          </DropdownMenuItem>
          {channel.isMember && (
            <DropdownMenuItem onClick={toggleMute}>
              {muted ? <Bell className="mr-2 size-4" /> : <BellOff className="mr-2 size-4" />}
              {muted ? "Unmute channel" : "Mute channel"}
            </DropdownMenuItem>
          )}
          {channel.isMember && channel.name !== "general" && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                className="text-[#e01e5a] focus:text-[#e01e5a]"
                onClick={() =>
                  leave({ id: channel._id })
                    .then(() => toast.success(`You left #${channel.name}`))
                    .catch(() => toast.error("Couldn't leave the channel"))
                }
              >
                <LogOut className="mr-2 size-4" /> Leave channel
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
};
