"use client";

import { useState } from "react";
import { AtSign, Bell, MessageSquareText, SmilePlus } from "lucide-react";

import { EmptyState, PageShell, Tab } from "@/components/feed/page-shell";
import { MessageCard, messageHref } from "@/components/feed/message-card";
import { useActivity, useMarkActivitySeen } from "@/features/extra/api";
import { useWorkspaceId } from "@/hooks/use-workspace-id";
import type { ActivityKind } from "@/lib/backend/api";

const TABS: { key: "all" | ActivityKind; label: string }[] = [
  { key: "all", label: "All" },
  { key: "mention", label: "Mentions" },
  { key: "thread", label: "Threads" },
  { key: "reaction", label: "Reactions" },
];

const badgeFor = (kind: ActivityKind, value?: string) => {
  if (kind === "mention") return <span className="flex items-center gap-x-1 text-[#1264a3]"><AtSign className="size-3" /> Mention in</span>;
  if (kind === "thread") return <span className="flex items-center gap-x-1 text-[#007a5a]"><MessageSquareText className="size-3" /> Thread reply in</span>;
  return <span className="flex items-center gap-x-1 text-[#e01e5a]"><SmilePlus className="size-3" /> Reacted {value} in</span>;
};

const ActivityPage = () => {
  const workspaceId = useWorkspaceId();
  const { data, isLoading } = useActivity({ workspaceId });
  useMarkActivitySeen({ workspaceId });
  const [tab, setTab] = useState<(typeof TABS)[number]["key"]>("all");
  const items = (data ?? []).filter((i) => tab === "all" || i.kind === tab);

  return (
    <PageShell
      title="Activity"
      tabs={TABS.map((t) => (
        <Tab key={t.key} active={tab === t.key} onClick={() => setTab(t.key)}>
          {t.label}
          {t.key !== "all" && (
            <span className="text-[11px] text-muted-foreground">
              {(data ?? []).filter((i) => i.kind === t.key).length || ""}
            </span>
          )}
        </Tab>
      ))}
    >
      {!isLoading && items.length === 0 && (
        <EmptyState
          icon={<Bell className="size-8" />}
          title="You're all caught up"
          text="Mentions, thread replies and reactions to your messages will show up here."
        />
      )}
      {items.map((item) => (
        <MessageCard
          key={item.id}
          href={messageHref(workspaceId, item.location, item.message)}
          name={item.actor?.name}
          image={item.actor?.image}
          location={item.location.label}
          time={item.time}
          body={item.message.body}
          badge={badgeFor(item.kind, item.value)}
        />
      ))}
    </PageShell>
  );
};

export default ActivityPage;
