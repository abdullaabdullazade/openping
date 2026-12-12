"use client";

// Slack's "Later": saved messages plus reminders, with a Completed tab.

import { Suspense, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Bookmark, BookmarkCheck, Check, CheckCircle2, Clock, RotateCcw, Trash2 } from "lucide-react";
import { toast } from "sonner";

import { EmptyState, PageShell, Tab } from "@/components/feed/page-shell";
import { MessageCard, messageHref } from "@/components/feed/message-card";
import { TimePickerDialog } from "@/components/time-picker-dialog";
import { Hint } from "@/components/hint";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useSavedList, useToggleSaved } from "@/features/extra/api";
import { useWorkspaceId } from "@/hooks/use-workspace-id";
import { api } from "@/lib/backend/api";
import { useMutation, useQuery } from "@/lib/backend/react";
import type { ReminderView } from "@/lib/backend/types";
import { REMIND_PRESETS, describeTime } from "@/lib/when";
import { cn } from "@/lib/utils";

type TabName = "saved" | "reminders" | "completed";

const LaterPage = () => {
  const workspaceId = useWorkspaceId();
  const router = useRouter();
  const params = useSearchParams();
  const tab = (params.get("tab") as TabName) || "saved";
  const setTab = (t: TabName) => router.replace(`/workspace/${workspaceId}/later${t === "saved" ? "" : `?tab=${t}`}`);
  const { data } = useSavedList({ workspaceId });
  const reminders = useQuery(api.reminders.list, { workspaceId });
  const open = (reminders ?? []).filter((r) => !r.completed);
  const done = (reminders ?? []).filter((r) => r.completed);

  return (
    <PageShell
      title="Later"
      tabs={
        <>
          <Tab active={tab === "saved"} onClick={() => setTab("saved")}>
            <Bookmark className="size-3.5" /> Saved {data?.length ? data.length : ""}
          </Tab>
          <Tab active={tab === "reminders"} onClick={() => setTab("reminders")}>
            <Clock className="size-3.5" /> Reminders {open.length ? open.length : ""}
          </Tab>
          <Tab active={tab === "completed"} onClick={() => setTab("completed")}>
            <CheckCircle2 className="size-3.5" /> Completed
          </Tab>
        </>
      }
    >
      {tab === "saved" && <Saved />}
      {tab === "reminders" &&
        (reminders && !open.length ? (
          <EmptyState
            icon={<Clock className="size-8" />}
            title="No reminders"
            text="Use “Remind me about this” on a message, or type /remind me to … in 10 minutes."
          />
        ) : (
          <Reminders items={open} />
        ))}
      {tab === "completed" &&
        (reminders && !done.length ? (
          <EmptyState icon={<CheckCircle2 className="size-8" />} title="Nothing completed yet" text="Reminders you mark complete end up here." />
        ) : (
          <Reminders items={done} />
        ))}
    </PageShell>
  );
};

function Saved() {
  const workspaceId = useWorkspaceId();
  const { data, isLoading } = useSavedList({ workspaceId });
  const { mutate: toggle } = useToggleSaved();
  if (!isLoading && data?.length === 0)
    return (
      <EmptyState
        icon={<Bookmark className="size-8" />}
        title="Nothing saved yet"
        text="Hover over any message and click the bookmark to save it for later."
      />
    );
  return (
    <>
      {data?.map((item) => (
        <MessageCard
          key={item.message._id}
          href={messageHref(workspaceId, item.location, item.message)}
          name={item.message.user.name}
          image={item.message.user.image}
          location={item.location.label}
          time={item.message._creationTime}
          body={item.message.body}
          aside={
            <button
              title="Remove from Later"
              onClick={(e) => {
                e.preventDefault();
                toggle({ messageId: item.message._id }).then(() => toast.success("Removed from Later"));
              }}
              className="flex size-8 items-center justify-center self-start rounded-md text-[#1264a3] hover:bg-gray-100"
            >
              <BookmarkCheck className="size-4" />
            </button>
          }
        />
      ))}
    </>
  );
}

const reminderHref = (ws: string, r: ReminderView) => {
  const root = r.parentMessageId ?? r.messageId;
  const q = root ? `?parentMessageId=${root}` : "";
  if (r.channelId) return `/workspace/${ws}/channel/${r.channelId}${q}`;
  if (r.memberId) return `/workspace/${ws}/member/${r.memberId}${q}`;
  return null;
};

function Reminders({ items }: { items: ReminderView[] }) {
  const workspaceId = useWorkspaceId();
  const complete = useMutation(api.reminders.complete);
  const remove = useMutation(api.reminders.remove);
  const snooze = useMutation(api.reminders.snooze);
  const [custom, setCustom] = useState<string | null>(null);
  const err = (e: unknown, f: string) => toast.error(e instanceof Error && e.message ? e.message : f);
  const doSnooze = (id: string, at: Date) =>
    snooze({ id, remindAt: at.getTime() })
      .then(() => toast.success(`I'll remind you ${describeTime(at)}`))
      .catch((e) => err(e, "Couldn't snooze"));
  const btn = "flex size-8 items-center justify-center rounded-md border bg-white hover:bg-[#f8f8f8]";

  return (
    <div>
      <TimePickerDialog
        open={!!custom}
        onOpenChange={(v) => !v && setCustom(null)}
        title="Remind me"
        confirmLabel="Set reminder"
        onPick={(at) => custom && doSnooze(custom, at)}
      />
      {items.map((r) => {
        const href = reminderHref(workspaceId, r);
        const due = r.fired && !r.completed;
        return (
          <div key={r._id} data-reminder={r._id} className="group flex items-start gap-3 border-b px-5 py-3 hover:bg-[#f8f8f8]">
            <Clock className={cn("mt-0.5 size-4 shrink-0", due ? "text-[#e01e5a]" : "text-[#616061]")} />
            <div className="min-w-0 flex-1">
              <p className={cn("text-[15px] text-[#1d1c1d]", r.completed && "text-[#616061] line-through")}>{r.text}</p>
              <p className="mt-0.5 text-[13px] text-[#616061]">
                {r.completed ? "Completed" : due ? `Due ${describeTime(r.remindAt)}` : `Reminder ${describeTime(r.remindAt)}`}
                {href && (
                  <>
                    {" · "}
                    <Link href={href} className="text-[#1264a3] hover:underline">
                      View message
                    </Link>
                  </>
                )}
              </p>
            </div>
            <div className="flex gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100">
              {r.completed ? (
                <Hint label="Mark as not complete">
                  <button
                    aria-label="Mark as not complete"
                    className={btn}
                    onClick={() => complete({ id: r._id, completed: false }).catch((e) => err(e, "Couldn't update"))}
                  >
                    <RotateCcw className="size-4" />
                  </button>
                </Hint>
              ) : (
                <>
                  <Hint label="Mark complete">
                    <button
                      aria-label="Mark complete"
                      className={btn}
                      onClick={() =>
                        complete({ id: r._id, completed: true })
                          .then(() => toast.success("Reminder completed"))
                          .catch((e) => err(e, "Couldn't complete"))
                      }
                    >
                      <Check className="size-4 text-[#007a5a]" />
                    </button>
                  </Hint>
                  <DropdownMenu modal={false}>
                    <DropdownMenuTrigger asChild>
                      <button aria-label="Snooze" className={cn(btn, "w-auto px-2 text-[13px] font-bold")}>
                        Snooze
                      </button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="w-56 py-2">
                      {REMIND_PRESETS.map((p) => (
                        <DropdownMenuItem key={p.label} onClick={() => doSnooze(r._id, p.at())}>
                          {p.label}
                          {p.hint && <DropdownMenuShortcut>{p.hint}</DropdownMenuShortcut>}
                        </DropdownMenuItem>
                      ))}
                      <DropdownMenuSeparator />
                      <DropdownMenuItem onClick={() => setCustom(r._id)}>Custom…</DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </>
              )}
              <Hint label="Delete reminder">
                <button
                  aria-label="Delete reminder"
                  className={cn(btn, "text-[#e01e5a]")}
                  onClick={() =>
                    remove({ id: r._id })
                      .then(() => toast.success("Reminder deleted"))
                      .catch((e) => err(e, "Couldn't delete"))
                  }
                >
                  <Trash2 className="size-4" />
                </button>
              </Hint>
            </div>
          </div>
        );
      })}
    </div>
  );
}

// useSearchParams needs a Suspense boundary
const Page = () => (
  <Suspense>
    <LaterPage />
  </Suspense>
);

export default Page;
