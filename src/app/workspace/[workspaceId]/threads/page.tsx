"use client";

// Slack's "Threads": every thread you started or replied to, latest reply
// first, with the root message and its newest replies. "Reply" opens the
// thread panel right here.

import Link from "next/link";
import { MessageSquareText } from "lucide-react";

import { EmptyState, PageShell } from "@/components/feed/page-shell";
import { formatWhen, messageHref, type MessageLocation } from "@/components/feed/message-card";
import Renderer from "@/components/renderer";
import { Thumbnail } from "@/components/thumbnail";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { api, type ThreadView } from "@/lib/backend/api";
import { useQuery } from "@/lib/backend/react";
import { usePanel } from "@/hooks/use-panel";
import { useWorkspaceId } from "@/hooks/use-workspace-id";

type Msg = ThreadView["root"];

function Row({ m }: { m: Msg }) {
  return (
    <div className="flex gap-2 px-4 py-1.5">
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
      </div>
    </div>
  );
}

const ThreadsPage = () => {
  const workspaceId = useWorkspaceId();
  const items = useQuery(api.threads.list, { workspaceId });
  const { onOpenMessage } = usePanel();

  return (
    <PageShell title="Threads">
      {items && !items.length && (
        <EmptyState
          icon={<MessageSquareText className="size-8" />}
          title="No threads yet"
          text="Threads you start or reply to show up here, newest activity first."
        />
      )}
      <div className="space-y-4 bg-[#f8f8f8] p-5">
        {(items ?? []).map((t) => {
          const loc = t.location as MessageLocation;
          const more = t.replyCount - t.replies.length;
          return (
            <section key={t.root._id} data-thread={t.root._id} className="rounded-lg border bg-white py-2 shadow-sm">
              <header className="px-4 pb-1 pt-1">
                <Link href={messageHref(workspaceId, loc, t.root)} className="text-[15px] font-black text-[#1d1c1d] hover:underline">
                  {loc.label || "Thread"}
                </Link>
              </header>
              <Row m={t.root} />
              {more > 0 && (
                <button
                  onClick={() => onOpenMessage(t.root._id)}
                  className="mx-4 my-1 text-[13px] font-bold text-[#1264a3] hover:underline"
                >
                  {more} more {more === 1 ? "reply" : "replies"}
                </button>
              )}
              <div className="ml-6 border-l-2 border-[#e8e8e8]">
                {t.replies.map((r) => (
                  <Row key={r._id} m={r} />
                ))}
              </div>
              <div className="px-4 pt-2">
                <button
                  onClick={() => onOpenMessage(t.root._id)}
                  className="h-9 w-full rounded-lg border border-[#1d1c1d]/20 px-3 text-left text-[15px] text-[#616061] hover:border-[#1d1c1d]/40"
                >
                  Reply…
                </button>
              </div>
            </section>
          );
        })}
      </div>
    </PageShell>
  );
};

export default ThreadsPage;
