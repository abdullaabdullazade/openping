"use client";

import Link from "next/link";
import { useState } from "react";
import { MessagesSquare, Search } from "lucide-react";

import { EmptyState, PageShell } from "@/components/feed/page-shell";
import { formatWhen } from "@/components/feed/message-card";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { useDmList } from "@/features/extra/api";
import { useGrowingList } from "@/hooks/use-long-list";
import { useWorkspaceId } from "@/hooks/use-workspace-id";

const DmsPage = () => {
  const workspaceId = useWorkspaceId();
  const { data, isLoading } = useDmList({ workspaceId });
  const [q, setQ] = useState("");
  const items = (data ?? []).filter((d) => d.user?.name?.toLowerCase().includes(q.toLowerCase()));
  const { shown, more } = useGrowingList(items);

  return (
    <PageShell title="Direct messages">
      <div className="px-5 py-3 border-b">
        <div className="flex items-center gap-x-2 border rounded-md px-2 h-8 focus-within:ring-2 ring-[#1264a3]/40">
          <Search className="size-4 text-muted-foreground" />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Find a DM"
            className="flex-1 text-sm outline-none bg-transparent"
          />
        </div>
      </div>
      {!isLoading && items.length === 0 && (
        <EmptyState icon={<MessagesSquare className="size-8" />} title="No conversations" text="Nobody matches that name." />
      )}
      {shown.map((d) => (
        <Link
          key={d.memberId}
          href={`/workspace/${workspaceId}/member/${d.memberId}`}
          className="flex items-center gap-x-3 px-5 py-3 border-b hover:bg-[#f8f8f8]"
        >
          <Avatar className="size-9 rounded-md">
            <AvatarImage src={d.user?.image} />
            <AvatarFallback className="rounded-md">{d.user?.name?.charAt(0).toUpperCase()}</AvatarFallback>
          </Avatar>
          <div className="min-w-0 flex-1">
            <div className="flex items-center">
              <p className="font-bold text-[15px] text-[#1d1c1d] truncate">{d.user?.name}</p>
              {d.lastTime > 0 && <span className="ml-auto text-xs text-muted-foreground">{formatWhen(d.lastTime)}</span>}
            </div>
            <p className="text-sm text-muted-foreground truncate">
              {d.lastMessage ? `${d.lastFromMe ? "You: " : ""}${d.lastMessage}` : "Start a conversation"}
            </p>
          </div>
        </Link>
      ))}
      {more}
    </PageShell>
  );
};

export default DmsPage;
