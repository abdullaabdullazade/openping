"use client";

// Channel settings › Channel permissions: per-channel overrides on top of the
// workspace roles (Mattermost "channel moderation"). Turned-off actions still
// work for people with "manage channels". Posting itself is the existing
// "Posting permissions" setting.

import { toast } from "sonner";

import { useMutation } from "@/lib/backend/react";
import type { ChannelView } from "@/lib/backend/types";

import { roles, type ChannelAction } from "./api";

const ACTIONS: [ChannelAction, string, string][] = [
  ["thread_replies", "Reply in threads", "People can answer messages in threads"],
  ["reactions", "Add reactions", "People can react with emoji"],
  ["mention_channel", "Use @channel and @here", "People can notify everyone in the channel at once"],
];

export function ChannelPermissions({ channel }: { channel: ChannelView }) {
  const set = useMutation(roles.setChannelPermissions);
  const denied = ((channel as ChannelView & { deniedActions?: ChannelAction[] }).deniedActions ?? []) as ChannelAction[];
  const toggle = (a: ChannelAction, allowed: boolean) =>
    set({ id: channel._id, deniedActions: allowed ? denied.filter((x) => x !== a) : [...denied, a] }).then(
      () => toast.success("Channel permissions updated"),
      (e) => toast.error(e instanceof Error ? e.message : "Couldn't change the channel permissions")
    );
  return (
    <div className="mb-3 rounded-lg border bg-white px-5 py-4" data-channel-permissions>
      <p className="text-[15px] font-bold text-[#1d1c1d]">Channel permissions</p>
      <p className="mt-0.5 text-[13px] text-[#616061]">What members can do here. People who manage channels are never restricted.</p>
      {ACTIONS.map(([a, label, hint]) => (
        <label key={a} className="mt-3 flex items-start gap-2 text-[14px] text-[#1d1c1d]">
          <input
            type="checkbox"
            aria-label={label}
            checked={!denied.includes(a)}
            onChange={(e) => void toggle(a, e.target.checked)}
            className="mt-0.5 size-4 accent-[#007a5a]"
          />
          <span>
            {label}
            <span className="block text-[12px] text-[#616061]">{hint}</span>
          </span>
        </label>
      ))}
    </div>
  );
}
