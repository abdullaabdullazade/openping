"use client";

// Slack's "All unreads": every unread message in your channels and DMs, grouped
// by conversation (newest first). "Mark as read" clears a group; the header
// clears everything.

import Link from "next/link";
import { CheckCheck } from "lucide-react";
import { toast } from "sonner";

import { EmptyState, PageShell } from "@/components/feed/page-shell";
import { formatWhen, messageHref, type MessageLocation } from "@/components/feed/message-card";
import Renderer from "@/components/renderer";
import { Thumbnail } from "@/components/thumbnail";
import { FileCard } from "@/components/file-card";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { api, type UnreadGroup } from "@/lib/backend/api";
import { useMutation, useQuery } from "@/lib/backend/react";
import { useWorkspaceId } from "@/hooks/use-workspace-id";
import type { FileInfo } from "@/lib/backend/types";

type Msg = UnreadGroup["messages"][number] & { file?: FileInfo };

function Row({ m }: { m: Msg }) {
  return (
    <div className="flex gap-2 px-4 py-1.5" data-unread-message={m._id}>
      <Avatar className="size-9 shrink-0 rounded-md">
        <AvatarImage src={m.user.image} className="object-cover" />
        <AvatarFallback className="rounded-md bg-sky-500 text-white">{(m.user.name ?? "?").charAt(0).toUpperCase()}</AvatarFallback>
      </Avatar>
      <div className="min-w-0 flex-1">
        <p className="flex items-baseline gap-2">
          <span className="text-[15px] font-black text-[#1d1c1d]">{m.user.name}</span>
          <span className="text-xs text-[#616061]">{formatWhen(m._creationTime)}</span>
        </p>
        <Renderer value={m.body} edited={!!m.updatedAt} />
        {m.image && <Thumbnail url={m.image} />}
        {m.file && <FileCard file={m.file} />}
      </div>
    </div>
  );
}

const UnreadsPage = () => {
  const workspaceId = useWorkspaceId();
  const groups = useQuery(api.unread.messages, { workspaceId }) as UnreadGroup[] | undefined;
  const markRead = useMutation(api.unread.markRead);
  const markAll = useMutation(api.unread.markAllRead);

  const total = (groups ?? []).reduce((n, g) => n + g.messages.length, 0);

  return (
    <PageShell
      title="All unreads"
      actions={
        !!groups?.length && (
          <button
            onClick={() =>
              markAll({ workspaceId })
                .then(() => toast.success("All caught up"))
                .catch(() => toast.error("Couldn't mark as read"))
            }
            className="flex h-8 items-center gap-1.5 rounded-md border px-3 text-[13px] font-bold text-[#1d1c1d] hover:bg-[#f8f8f8]"
          >
            <CheckCheck className="size-4" /> Mark all as read
          </button>
        )
      }
    >
      {groups && !groups.length && (
        <EmptyState
          icon={<CheckCheck className="size-8" />}
          title="You're all caught up"
          text="New messages in your channels and direct messages show up here."
        />
      )}
      {!!groups?.length && (
        <p className="px-5 pt-3 text-[13px] text-[#616061]">
          {total} unread {total === 1 ? "message" : "messages"} in {groups.length}{" "}
          {groups.length === 1 ? "conversation" : "conversations"}
        </p>
      )}
      <div className="space-y-4 bg-[#f8f8f8] p-5">
        {(groups ?? []).map((g) => {
          const loc = g.location as MessageLocation;
          return (
            <section key={g.targetId} data-unread-group={g.targetId} className="rounded-lg border bg-white py-2 shadow-sm">
              <header className="flex items-center gap-2 px-4 pb-1 pt-1">
                <Link
                  href={messageHref(workspaceId, loc, g.messages[g.messages.length - 1])}
                  className="min-w-0 truncate text-[15px] font-black text-[#1d1c1d] hover:underline"
                >
                  {loc.label || "Conversation"}
                </Link>
                <span className="text-[13px] text-[#616061]">{g.messages.length} new</span>
                <button
                  onClick={() =>
                    markRead({
                      workspaceId,
                      ...(g.channelId ? { channelId: g.channelId } : { conversationId: g.conversationId! }),
                    }).catch(() => toast.error("Couldn't mark as read"))
                  }
                  className="ml-auto h-7 rounded-md border px-2.5 text-[13px] font-bold text-[#1d1c1d] hover:bg-[#f8f8f8]"
                >
                  Mark as read
                </button>
              </header>
              {g.messages.map((m) => (
                <Row key={m._id} m={m as Msg} />
              ))}
            </section>
          );
        })}
      </div>
    </PageShell>
  );
};

export default UnreadsPage;
