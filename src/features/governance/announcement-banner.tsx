"use client";

// System announcement banner at the top of the app (Mattermost "announcement
// banner"). Admin changes reach everyone live: the save is a workspace
// mutation, so the server's Hub tells every client to refetch.

import { useEffect, useState } from "react";
import { X } from "lucide-react";

import { useQuery } from "@/lib/backend/react";
import type { Id } from "@/lib/backend/types";
import { cn } from "@/lib/utils";

import { banner as bannerApi, type Severity } from "./api";

export const SEVERITY_STYLE: Record<Severity, string> = {
  info: "bg-[#1264a3] text-white",
  success: "bg-[#007a5a] text-white",
  warning: "bg-[#ecb22e] text-[#1d1c1d]",
  critical: "bg-[#e01e5a] text-white",
};

const dismissKey = (ws: string) => `openping:banner-dismissed:${ws}`;
const storedDismissal = (ws: string) => {
  try {
    return typeof window === "undefined" ? null : localStorage.getItem(dismissKey(ws));
  } catch {
    return null; // storage blocked
  }
};

/** The current time, refreshed when the banner's next start/end time passes. */
function useNow(times: (number | null)[]) {
  const [now, setNow] = useState(() => Date.now());
  const upcoming = times.filter((t): t is number => t != null && t > now);
  const next = upcoming.length ? Math.min(...upcoming) : null;
  useEffect(() => {
    if (next == null) return;
    // setTimeout caps at ~24.8 days; re-check at least daily
    const t = setTimeout(() => setNow(Date.now()), Math.min(Math.max(next - now, 0) + 500, 86_400_000));
    return () => clearTimeout(t);
  }, [next, now]);
  return now;
}

export function AnnouncementBanner({ workspaceId }: { workspaceId: Id<"workspaces"> }) {
  const b = useQuery(bannerApi.get, { workspaceId });
  // dismissals made in this tab, per workspace (the stored one covers earlier visits)
  const [local, setLocal] = useState<Record<string, string>>({});
  const now = useNow(b ? [b.startsAt, b.endsAt] : []);
  if (!b) return null;
  const dismissed = local[workspaceId] ?? storedDismissal(workspaceId);
  if ((b.startsAt != null && b.startsAt > now) || (b.endsAt != null && b.endsAt <= now)) return null;
  // dismissing hides this revision only: an edited banner shows again
  const rev = `${b.revision}:${b.updatedAt}`;
  if (b.dismissible && dismissed === rev) return null;

  return (
    <div
      role={b.severity === "critical" || b.severity === "warning" ? "alert" : "status"}
      className={cn("flex shrink-0 items-center justify-center gap-3 px-4 py-1.5 text-[13px]", SEVERITY_STYLE[b.severity])}
      data-announcement-banner={b.severity}
    >
      <span className="min-w-0 truncate font-bold">{b.body}</span>
      {b.linkUrl && (
        <a href={b.linkUrl} target={b.linkUrl.startsWith("/") ? undefined : "_blank"} rel="noopener noreferrer" className="shrink-0 underline">
          {b.linkText || "Learn more"}
        </a>
      )}
      {b.dismissible && (
        <button
          aria-label="Dismiss announcement"
          onClick={() => {
            setLocal((m) => ({ ...m, [workspaceId]: rev }));
            try {
              localStorage.setItem(dismissKey(workspaceId), rev);
            } catch {
              /* storage blocked */
            }
          }}
          className="ml-1 shrink-0 rounded p-0.5 hover:bg-black/10"
        >
          <X className="size-3.5" />
        </button>
      )}
    </div>
  );
}
