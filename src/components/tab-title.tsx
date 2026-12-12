"use client";

// Slack-style window title: "(3) #general - Acmecorp" with the number of
// mentions/DMs waiting, or "* " when there's only unread channel chatter.
// Muted channels and DMs don't count.

import { useEffect } from "react";
import { usePathname } from "next/navigation";

import { BRAND } from "@/lib/brand";
import { useUnread } from "@/features/realtime";
import { usePrefs } from "@/features/channels/prefs";
import { useGetChannels } from "@/features/channels/api/use-get-channels";
import { useGetMembers } from "@/features/members/api/use-get-members";
import { useGetWorkspace } from "@/features/workspaces/api/use-get-workspace";
import type { Id } from "@/lib/backend/types";

const PAGES: Record<string, string> = {
  threads: "Threads",
  activity: "Activity",
  later: "Later",
  drafts: "Drafts & sent",
  files: "Files",
  people: "People",
  dms: "Direct messages",
  "browse-channels": "Channels",
};

export function TabTitle({ workspaceId }: { workspaceId: Id<"workspaces"> }) {
  const pathname = usePathname();
  const unread = useUnread({ workspaceId });
  const prefs = usePrefs(workspaceId) as Record<string, { muted?: boolean }>;
  const { data: channels } = useGetChannels({ workspaceId });
  const { data: members } = useGetMembers({ workspaceId });
  const { data: workspace } = useGetWorkspace({ id: workspaceId });

  let mentions = 0;
  let chatter = false;
  for (const [id, u] of Object.entries(unread)) {
    if (prefs[id]?.muted) continue;
    mentions += u.mentions;
    if (u.unread) chatter = true;
  }

  const seg = pathname.split("/");
  const kind = seg[3];
  const id = seg[4];
  const place =
    kind === "channel"
      ? `#${channels?.find((c) => c._id === id)?.name ?? "channel"}`
      : kind === "member"
        ? (members?.find((m) => m._id === id)?.user.name ?? "Direct message")
        : (PAGES[kind] ?? "Home");

  const prefix = mentions ? `(${mentions > 99 ? "99+" : mentions}) ` : chatter ? "* " : "";
  const title = `${prefix}${place} - ${workspace?.name ?? BRAND.name}`;

  useEffect(() => {
    document.title = title;
    // desktop app: the native window title (taskbar) too
    const t = (window as unknown as { __TAURI__?: { window?: { getCurrentWindow: () => { setTitle: (s: string) => Promise<void> } } } })
      .__TAURI__;
    t?.window?.getCurrentWindow().setTitle(title).catch(() => {});
  }, [title]);

  // desktop app: Slack's taskbar badge (red mention count, or a dot for unreads)
  useEffect(() => {
    const t = (window as unknown as { __TAURI__?: { core?: { invoke: (c: string, a: object) => Promise<unknown> } } }).__TAURI__;
    t?.core?.invoke("set_unread", { mentions, unread: chatter }).catch(() => {});
  }, [mentions, chatter]);
  return null;
}
