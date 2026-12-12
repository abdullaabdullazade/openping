"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Check, Search } from "lucide-react";

import { PageShell } from "@/components/feed/page-shell";
import { api } from "@/lib/backend/api";
import { useMutation } from "@/lib/backend/react";
import { useWorkspaceId } from "@/hooks/use-workspace-id";
import { useGetChannels } from "@/features/channels/api/use-get-channels";
import { useCreateChannelModal } from "@/features/channels/store/use-create-channel-modal";
import { ChannelIcon } from "@/features/channels/components/channel-details";

// Slack's "All channels" browser.
const BrowseChannelsPage = () => {
  const router = useRouter();
  const workspaceId = useWorkspaceId();
  const { data: channels } = useGetChannels({ workspaceId });
  const [, setCreateOpen] = useCreateChannelModal();
  const join = useMutation(api.channels.join);
  const leave = useMutation(api.channels.leave);
  const [q, setQ] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const archivedCount = (channels ?? []).filter((c) => c.archivedAt).length;
  const list = (channels ?? []).filter(
    (c) =>
      !!c.archivedAt === showArchived &&
      `${c.name} ${c.description ?? ""} ${c.topic ?? ""}`.toLowerCase().includes(q.trim().toLowerCase())
  );
  const open = (id: string) => router.push(`/workspace/${workspaceId}/channel/${id}`);

  return (
    <PageShell
      title="All channels"
      actions={
        <button
          onClick={() => setCreateOpen(true)}
          className="h-8 rounded-md border px-3 text-[13px] font-bold text-[#1d1c1d] hover:bg-[#f8f8f8]"
        >
          Create channel
        </button>
      }
    >
      <div className="px-5 py-3">
        <div className="flex h-9 items-center gap-x-2 rounded-md border border-[#868686] px-2 focus-within:border-[#1264a3] focus-within:shadow-[0_0_0_3px_rgba(29,155,209,0.3)]">
          <Search className="size-4 text-[#616061]" />
          <input
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search for channels"
            className="flex-1 bg-transparent text-[15px] outline-none"
          />
        </div>
        <div className="mt-3 flex items-center justify-between text-[13px] text-[#616061]">
          <p>
            {list.length} {showArchived ? "archived " : ""}
            {list.length === 1 ? "channel" : "channels"}
          </p>
          {(archivedCount > 0 || showArchived) && (
            <label className="flex cursor-pointer items-center gap-1.5">
              <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />
              Show archived channels
            </label>
          )}
        </div>
      </div>
      <div className="border-t">
        {list.map((c) => (
          <div
            key={c._id}
            role="button"
            tabIndex={0}
            onClick={() => open(c._id)}
            onKeyDown={(e) => e.key === "Enter" && open(c._id)}
            className="group flex cursor-pointer items-center gap-3 border-b px-5 py-3 hover:bg-[#f8f8f8]"
          >
            <div className="min-w-0 flex-1">
              <p className="flex items-center gap-1 text-[15px] font-bold text-[#1d1c1d]">
                <ChannelIcon isPrivate={c.isPrivate} className="size-3.5" />
                {c.name}
              </p>
              <p className="mt-0.5 flex items-center gap-1.5 truncate text-[13px] text-[#616061]">
                {c.archivedAt && <span className="font-bold">Archived</span>}
                {c.archivedAt && <span>·</span>}
                {c.isMember && !c.archivedAt && (
                  <span className="flex items-center gap-0.5 font-bold text-[#007a5a]">
                    <Check className="size-3.5" /> Joined
                  </span>
                )}
                {c.isMember && !c.archivedAt && <span>·</span>}
                <span>
                  {c.memberCount} {c.memberCount === 1 ? "member" : "members"}
                </span>
                {c.description && (
                  <>
                    <span>·</span>
                    <span className="truncate">{c.description}</span>
                  </>
                )}
              </p>
            </div>
            {c.archivedAt ? null : c.isMember ? (
              c.name !== "general" && (
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    leave({ id: c._id }).catch(() => toast.error("Couldn't leave"));
                  }}
                  className="hidden h-8 rounded-md border px-3 text-[13px] font-bold hover:bg-white group-hover:block"
                >
                  Leave
                </button>
              )
            ) : (
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  join({ id: c._id }).catch(() => toast.error("Couldn't join"));
                }}
                className="hidden h-8 rounded-md bg-[#007a5a] px-3 text-[13px] font-bold text-white hover:bg-[#148567] group-hover:block"
              >
                Join
              </button>
            )}
          </div>
        ))}
      </div>
    </PageShell>
  );
};

export default BrowseChannelsPage;
