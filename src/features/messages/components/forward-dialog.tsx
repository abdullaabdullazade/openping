"use client";

// Slack's "Forward message": pick a channel or person, add an optional note;
// the message arrives quoted with who wrote it.

import { useState } from "react";
import { HashIcon, Lock, Search } from "lucide-react";
import { toast } from "sonner";

import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { useGetChannels } from "@/features/channels/api/use-get-channels";
import { useGetMembers } from "@/features/members/api/use-get-members";
import { resolveConversation } from "@/features/conversations/conversation-cache";
import { useWorkspaceId } from "@/hooks/use-workspace-id";
import { invalidateAll, rpc } from "@/lib/backend/remote";
import { cn } from "@/lib/utils";

type Op = { insert: string; attributes?: Record<string, unknown> };

/** Plain text of a Quill delta body. */
export const deltaText = (body: string) => {
  try {
    const ops = (JSON.parse(body) as { ops?: { insert?: unknown }[] }).ops ?? [];
    return ops.map((o) => (typeof o.insert === "string" ? o.insert : "")).join("").trim();
  } catch {
    return body;
  }
};

function forwardBody(note: string, text: string, author: string) {
  const ops: Op[] = [];
  if (note.trim()) ops.push({ insert: `${note.trim()}\n` });
  for (const line of text.split("\n")) {
    if (line) ops.push({ insert: line });
    ops.push({ insert: "\n", attributes: { blockquote: true } });
  }
  ops.push({ insert: `— ${author}`, attributes: { italic: true } });
  ops.push({ insert: "\n", attributes: { blockquote: true } });
  return JSON.stringify({ ops });
}

type Target = { kind: "channel"; id: string; label: string; isPrivate?: boolean } | { kind: "member"; id: string; label: string; image?: string };

export function ForwardDialog({
  open,
  onOpenChange,
  body,
  authorName,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  body: string;
  authorName: string;
}) {
  if (!open) return null;
  return <ForwardDialogOpen onOpenChange={onOpenChange} body={body} authorName={authorName} />;
}

function ForwardDialogOpen({
  onOpenChange,
  body,
  authorName,
}: {
  onOpenChange: (v: boolean) => void;
  body: string;
  authorName: string;
}) {
  const workspaceId = useWorkspaceId();
  const { data: channels } = useGetChannels({ workspaceId });
  const { data: members } = useGetMembers({ workspaceId });
  const [q, setQ] = useState("");
  const [to, setTo] = useState<Target | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const text = deltaText(body);

  const s = q.trim().toLowerCase();
  const targets: Target[] = [
    ...(channels ?? [])
      .filter((c) => c.isMember && !c.archivedAt)
      .map((c) => ({ kind: "channel" as const, id: c._id, label: c.name, isPrivate: c.isPrivate })),
    ...(members ?? []).map((m) => ({ kind: "member" as const, id: m._id, label: m.user.name ?? "Member", image: m.user.image })),
  ].filter((t) => !s || t.label.toLowerCase().includes(s));

  const send = async () => {
    if (!to) return;
    setBusy(true);
    try {
      const dest =
        to.kind === "channel"
          ? { channelId: to.id }
          : { conversationId: await resolveConversation(workspaceId, to.id) };
      await rpc("messages.create", { workspaceId, ...dest, body: forwardBody(note, text, authorName) });
      invalidateAll();
      toast.success(`Forwarded to ${to.kind === "channel" ? "#" : ""}${to.label}`);
      onOpenChange(false);
    } catch (e) {
      toast.error(e instanceof Error && e.message ? e.message : "Couldn't forward");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[560px] gap-0 p-0">
        <div className="px-7 pb-3 pt-6">
          <DialogTitle className="text-[22px] font-black text-[#1d1c1d]">Forward message</DialogTitle>
        </div>
        <div className="space-y-3 px-7 pb-2">
          {to ? (
            <div className="flex items-center gap-2 rounded-lg border border-[#868686] px-3 py-2 text-[15px]">
              <span className="font-bold">
                {to.kind === "channel" ? "#" : "@"}
                {to.label}
              </span>
              <button onClick={() => setTo(null)} className="ml-auto text-[13px] text-[#1264a3] hover:underline">
                Change
              </button>
            </div>
          ) : (
            <>
              <label className="flex h-10 items-center gap-2 rounded-lg border border-[#868686] px-3 focus-within:border-[#1264a3]">
                <Search className="size-4 text-[#616061]" />
                <input
                  autoFocus
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                  placeholder="Add by name or channel"
                  aria-label="Forward to"
                  className="flex-1 bg-transparent text-[15px] outline-none"
                />
              </label>
              <div className="max-h-56 overflow-y-auto rounded-lg border" role="listbox">
                {targets.map((t) => (
                  <button
                    key={`${t.kind}:${t.id}`}
                    role="option"
                    aria-selected={false}
                    onClick={() => setTo(t)}
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[15px] hover:bg-[#1264a3] hover:text-white"
                  >
                    {t.kind === "channel" ? (
                      t.isPrivate ? <Lock className="size-4" /> : <HashIcon className="size-4" />
                    ) : (
                      <Avatar className="size-5 rounded">
                        <AvatarImage src={t.image} />
                        <AvatarFallback className="rounded text-[10px]">{t.label.charAt(0)}</AvatarFallback>
                      </Avatar>
                    )}
                    {t.label}
                  </button>
                ))}
                {!targets.length && <p className="px-3 py-3 text-[13px] text-[#616061]">No matches</p>}
              </div>
            </>
          )}
          <textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Add a message, if you'd like."
            aria-label="Message"
            rows={2}
            className="w-full resize-none rounded-lg border border-[#868686] px-3 py-2 text-[15px] outline-none focus:border-[#1264a3]"
          />
          <div className="rounded-lg border-l-4 border-[#dddddd] bg-[#f8f8f8] px-3 py-2 text-[14px]">
            <p className="font-bold text-[#1d1c1d]">{authorName}</p>
            <p className="line-clamp-4 whitespace-pre-wrap text-[#1d1c1d]">{text}</p>
          </div>
        </div>
        <div className="flex justify-end gap-2 border-t px-7 py-4">
          <button onClick={() => onOpenChange(false)} className="h-9 rounded-md border px-4 text-[15px] font-bold hover:bg-[#f8f8f8]">
            Cancel
          </button>
          <button
            disabled={!to || busy}
            onClick={send}
            className={cn(
              "h-9 rounded-md bg-[#007a5a] px-4 text-[15px] font-bold text-white hover:bg-[#148567]",
              "disabled:bg-[#dddddd] disabled:text-[#868686]"
            )}
          >
            Forward
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
