"use client";

// Slack's "Drafts & sent": unsent drafts, scheduled messages and what you sent.

import { Suspense, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { toast } from "sonner";
import { Clock, Pencil, Send, Trash2 } from "lucide-react";

import { EmptyState, PageShell, Tab } from "@/components/feed/page-shell";
import { MessageCard, messageHref, type MessageLocation } from "@/components/feed/message-card";
import { TimePickerDialog } from "@/components/time-picker-dialog";
import { Hint } from "@/components/hint";
import { api } from "@/lib/backend/api";
import { useMutation, useQuery } from "@/lib/backend/react";
import { describeTime } from "@/lib/when";
import type { ScheduledView } from "@/lib/backend/types";
import { useWorkspaceId } from "@/hooks/use-workspace-id";
import { clearDraft, useDrafts } from "@/features/messages/drafts";
import { useCurrentUser } from "@/features/auth/components/api/use-current-user";

type TabName = "drafts" | "scheduled" | "sent";

const DraftsPage = () => {
  const workspaceId = useWorkspaceId();
  const router = useRouter();
  const params = useSearchParams();
  const tab = (params.get("tab") as TabName) || "drafts";
  const setTab = (t: TabName) => router.replace(`/workspace/${workspaceId}/drafts${t === "drafts" ? "" : `?tab=${t}`}`);
  const drafts = useDrafts().filter((d) => d.workspaceId === workspaceId);
  const scheduled = useQuery(api.scheduled.list, { workspaceId });

  return (
    <PageShell
      title="Drafts & sent"
      tabs={
        <>
          <Tab active={tab === "drafts"} onClick={() => setTab("drafts")}>
            <Pencil className="size-3.5" /> Drafts {drafts.length ? drafts.length : ""}
          </Tab>
          <Tab active={tab === "scheduled"} onClick={() => setTab("scheduled")}>
            <Clock className="size-3.5" /> Scheduled {scheduled?.length ? scheduled.length : ""}
          </Tab>
          <Tab active={tab === "sent"} onClick={() => setTab("sent")}>
            <Send className="size-3.5" /> Sent
          </Tab>
        </>
      }
    >
      {tab === "drafts" && <Drafts />}
      {tab === "scheduled" && <Scheduled items={scheduled} />}
      {tab === "sent" && <Sent />}
    </PageShell>
  );
};

function Drafts() {
  const workspaceId = useWorkspaceId();
  const drafts = useDrafts().filter((d) => d.workspaceId === workspaceId);
  const channels = useQuery(api.channels.get, { workspaceId });
  const members = useQuery(api.members.get, { workspaceId });
  const { data: me } = useCurrentUser();
  if (!drafts.length)
    return (
      <EmptyState
        icon={<Pencil className="size-8" />}
        title="No drafts"
        text="Anything you type but don't send is saved here, so you can pick up where you left off."
      />
    );
  const where = (d: (typeof drafts)[number]) => {
    if (d.parentMessageId) return "Thread";
    if (d.channelId) return `# ${channels?.find((c) => c._id === d.channelId)?.name ?? "channel"}`;
    const id = d.href.split("/member/")[1];
    return members?.find((m) => m._id === id)?.user.name ?? "Direct message";
  };
  return (
    <div>
      {drafts.map((d) => (
        <div key={d.key} className="group relative">
          <MessageCard
            href={d.href}
            name={me?.name ?? "You"}
            image={me?.image}
            location={where(d)}
            time={d.updatedAt}
            body={d.body}
            aside={
              <Hint label="Delete draft">
                <button
                  aria-label="Delete draft"
                  onClick={(e) => {
                    e.preventDefault();
                    clearDraft(d.key);
                  }}
                  className="flex size-8 items-center justify-center self-start rounded-md text-[#616061] opacity-0 hover:bg-gray-100 group-hover:opacity-100"
                >
                  <Trash2 className="size-4" />
                </button>
              </Hint>
            }
          />
        </div>
      ))}
    </div>
  );
}

function Scheduled({ items }: { items: ScheduledView[] | undefined }) {
  const workspaceId = useWorkspaceId();
  const { data: me } = useCurrentUser();
  const remove = useMutation(api.scheduled.remove);
  const sendNow = useMutation(api.scheduled.sendNow);
  const reschedule = useMutation(api.scheduled.reschedule);
  const [editing, setEditing] = useState<string | null>(null);

  if (items && !items.length)
    return (
      <EmptyState
        icon={<Clock className="size-8" />}
        title="No scheduled messages"
        text="Use the arrow next to the send button to send a message later."
      />
    );
  const err = (e: unknown, f: string) => toast.error(e instanceof Error && e.message ? e.message : f);
  return (
    <div>
      <TimePickerDialog
        open={!!editing}
        onOpenChange={(v) => !v && setEditing(null)}
        title="Reschedule message"
        confirmLabel="Reschedule"
        onPick={(at) =>
          editing &&
          reschedule({ id: editing, sendAt: at.getTime() })
            .then(() => toast.success(`Will be sent ${describeTime(at)}`))
            .catch((e) => err(e, "Couldn't reschedule"))
        }
      />
      {(items ?? []).map((s) => {
        const href = s.channelId
          ? `/workspace/${workspaceId}/channel/${s.channelId}`
          : s.memberId
            ? `/workspace/${workspaceId}/member/${s.memberId}`
            : `/workspace/${workspaceId}`;
        return (
          <div key={s._id} className="group relative border-b">
            <p className="flex items-center gap-1.5 px-5 pt-3 text-[13px] text-[#616061]">
              <Clock className="size-3.5" />
              {s.error ? <span className="text-[#e01e5a]">Not sent: {s.error}</span> : <>Send {describeTime(s.sendAt)}</>}
              {s.parentMessageId && <span>· in a thread</span>}
            </p>
            <MessageCard
              href={href}
              name={me?.name ?? "You"}
              image={me?.image}
              location={s.channelName ? `# ${s.channelName}` : (s.memberName ?? "Direct message")}
              time={s.sendAt}
              body={s.body}
              aside={
                <div className="flex gap-1 self-start opacity-0 group-hover:opacity-100">
                  <button
                    onClick={(e) => {
                      e.preventDefault();
                      sendNow({ id: s._id }).then(() => toast.success("Sending now")).catch((x) => err(x, "Couldn't send"));
                    }}
                    className="h-8 rounded-md border bg-white px-2 text-[13px] font-bold hover:bg-[#f8f8f8]"
                  >
                    Send now
                  </button>
                  <button
                    onClick={(e) => {
                      e.preventDefault();
                      setEditing(s._id);
                    }}
                    className="h-8 rounded-md border bg-white px-2 text-[13px] font-bold hover:bg-[#f8f8f8]"
                  >
                    Reschedule
                  </button>
                  <Hint label="Delete">
                    <button
                      aria-label="Delete scheduled message"
                      onClick={(e) => {
                        e.preventDefault();
                        remove({ id: s._id }).then(() => toast.success("Scheduled message deleted")).catch((x) => err(x, "Couldn't delete"));
                      }}
                      className="flex size-8 items-center justify-center rounded-md border bg-white text-[#e01e5a] hover:bg-[#f8f8f8]"
                    >
                      <Trash2 className="size-4" />
                    </button>
                  </Hint>
                </div>
              }
            />
          </div>
        );
      })}
    </div>
  );
}

function Sent() {
  const workspaceId = useWorkspaceId();
  const items = useQuery(api.messages.sent, { workspaceId });
  if (items && !items.length)
    return <EmptyState icon={<Send className="size-8" />} title="Nothing sent yet" text="Messages you send show up here." />;
  return (
    <div>
      {(items ?? []).map((it) => (
        <MessageCard
          key={it.message._id}
          href={messageHref(workspaceId, it.location as MessageLocation, it.message)}
          name={it.message.user.name}
          image={it.message.user.image}
          location={(it.location as MessageLocation).label}
          time={it.message._creationTime}
          body={it.message.body}
        />
      ))}
      {items && items.length > 0 && (
        <p className="px-5 py-4 text-center text-[13px] text-[#616061]">
          Showing your last {items.length} messages · <Link href={`/workspace/${workspaceId}`} className="text-[#1264a3] hover:underline">Back to channels</Link>
        </p>
      )}
    </div>
  );
}

// useSearchParams needs a Suspense boundary
const Page = () => (
  <Suspense>
    <DraftsPage />
  </Suspense>
);

export default Page;
