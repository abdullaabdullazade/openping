"use client";

import { useState } from "react";
import { toast } from "sonner";
import { api } from "@/lib/backend/api";
import { useMutation } from "@/lib/backend/react";
import type { ChannelView } from "@/lib/backend/types";
import { ChannelDetails, ChannelIcon, type DetailsTab } from "./channel-details";

// What Slack shows instead of the composer when you're previewing a public channel.
export const JoinChannelBar = ({ channel }: { channel: ChannelView }) => {
  const join = useMutation(api.channels.join);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<DetailsTab>("about");
  const onJoin = async () => {
    setBusy(true);
    try {
      await join({ id: channel._id });
    } catch {
      toast.error("Couldn't join the channel");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mx-5 mb-5 flex flex-col items-center gap-3 rounded-lg border bg-[#f8f8f8] px-5 py-5">
      <ChannelDetails channel={channel} open={open} onOpenChange={setOpen} tab={tab} onTabChange={setTab} />
      <p className="flex items-center gap-1 text-lg font-bold text-[#1d1c1d]">
        You are viewing <ChannelIcon isPrivate={channel.isPrivate} className="size-4" />
        {channel.name}
      </p>
      <div className="flex gap-2">
        <button
          onClick={() => setOpen(true)}
          className="h-9 rounded-md border border-[#bbbbbb] bg-white px-4 text-[15px] font-bold text-[#1d1c1d] hover:bg-[#f8f8f8]"
        >
          Details
        </button>
        <button
          onClick={onJoin}
          disabled={busy}
          className="h-9 rounded-md bg-[#007a5a] px-4 text-[15px] font-bold text-white hover:bg-[#148567] disabled:opacity-60"
        >
          Join channel
        </button>
      </div>
    </div>
  );
};

// Slack's footer for an archived channel: read-only, with Unarchive for the
// channel's creator or a workspace admin.
/** Slack: announcement channels where only admins post */
export const AdminsOnlyBar = ({ channel }: { channel: ChannelView }) => (
  <div className="mx-5 mb-5 rounded-lg border bg-[#f8f8f8] px-5 py-4 text-center text-[15px] text-[#616061]" data-admins-only-bar>
    Only Workspace Admins can post in{" "}
    <b className="inline-flex items-center gap-0.5 align-bottom text-[#1d1c1d]">
      <ChannelIcon isPrivate={channel.isPrivate} className="size-3.5" />
      {channel.name}
    </b>
    .{channel.threadReplies !== false && " You can still reply in threads."}
  </div>
);

export const ArchivedChannelBar = ({ channel, canUnarchive }: { channel: ChannelView; canUnarchive: boolean }) => {
  const archive = useMutation(api.channels.archive);
  const [busy, setBusy] = useState(false);
  const onUnarchive = async () => {
    setBusy(true);
    try {
      await archive({ id: channel._id, archived: false });
      toast.success(`#${channel.name} was unarchived`);
    } catch {
      toast.error("Couldn't unarchive the channel");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mx-5 mb-5 flex flex-col items-center gap-3 rounded-lg border bg-[#f8f8f8] px-5 py-5" data-archived-bar>
      <p className="text-[15px] text-[#1d1c1d]">
        You are viewing{" "}
        <b className="inline-flex items-center gap-0.5 align-bottom">
          <ChannelIcon isPrivate={channel.isPrivate} className="size-3.5" />
          {channel.name}
        </b>
        , an archived channel
      </p>
      {canUnarchive && (
        <button
          onClick={onUnarchive}
          disabled={busy}
          className="h-9 rounded-md border border-[#bbbbbb] bg-white px-4 text-[15px] font-bold text-[#1d1c1d] hover:bg-[#f0f0f0] disabled:opacity-60"
        >
          Unarchive channel
        </button>
      )}
    </div>
  );
};
