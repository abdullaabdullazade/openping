"use client";

import Link from "next/link";
import { useState } from "react";
import { Search } from "lucide-react";

import { PageShell } from "@/components/feed/page-shell";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { useGetMembers } from "@/features/members/api/use-get-members";
import { useGrowingList } from "@/hooks/use-long-list";
import { useWorkspaceId } from "@/hooks/use-workspace-id";
import { UserGroupsPanel } from "@/features/groups/groups";
import { cn } from "@/lib/utils";

const PeoplePage = () => {
  const workspaceId = useWorkspaceId();
  const { data } = useGetMembers({ workspaceId });
  const [q, setQ] = useState("");
  const [tab, setTab] = useState<"people" | "groups">("people");
  const people = (data ?? []).filter((m) =>
    `${m.user.name} ${m.user.email}`.toLowerCase().includes(q.toLowerCase())
  );
  const { shown, more } = useGrowingList(people);
  return (
    <PageShell title="People" actions={<span className="text-xs text-muted-foreground">{data?.length ?? 0} members</span>}>
      <div className="flex gap-4 border-b px-5 text-[14px]">
        {(
          [
            ["people", "People"],
            ["groups", "User groups"],
          ] as const
        ).map(([k, label]) => (
          <button
            key={k}
            onClick={() => setTab(k)}
            className={cn(
              "-mb-px border-b-2 py-2 font-bold",
              tab === k ? "border-[#1264a3] text-[#1d1c1d]" : "border-transparent text-[#616061] hover:text-[#1d1c1d]"
            )}
          >
            {label}
          </button>
        ))}
      </div>
      {tab === "groups" ? (
        <div className="pt-3">
          <UserGroupsPanel workspaceId={workspaceId} />
        </div>
      ) : (
      <>
      <div className="px-5 py-3">
        <div className="flex items-center gap-x-2 border rounded-md px-2 h-9 focus-within:ring-2 ring-[#1264a3]/40">
          <Search className="size-4 text-muted-foreground" />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search for people"
            className="flex-1 text-sm outline-none bg-transparent"
          />
        </div>
      </div>
      <div className="px-5 pb-5 grid grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-4">
        {shown.map((m) => (
          <Link
            key={m._id}
            href={`/workspace/${workspaceId}/member/${m._id}`}
            className="border rounded-lg overflow-hidden hover:shadow-md transition"
          >
            <Avatar className="w-full h-40 rounded-none">
              <AvatarImage large src={m.user.image} className="object-cover" />
              <AvatarFallback className="rounded-none text-5xl">{m.user.name?.charAt(0).toUpperCase()}</AvatarFallback>
            </Avatar>
            <div className="p-3">
              <p className="font-bold text-[15px] text-[#1d1c1d] truncate">{m.user.name}</p>
              <p className="text-xs text-muted-foreground truncate">{m.role === "admin" ? "Workspace Admin" : m.user.email}</p>
            </div>
          </Link>
        ))}
      </div>
      {more}
      </>
      )}
    </PageShell>
  );
};

export default PeoplePage;
