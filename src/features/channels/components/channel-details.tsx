"use client";

// Slack's channel details: About (name, topic, description, created, leave),
// Members (search, add people, remove) and Settings (delete).

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { format } from "date-fns";
import { toast } from "sonner";
import { Hash, Lock, Search, Trash2, Archive, UserPlus, X } from "lucide-react";

import { api } from "@/lib/backend/api";
import { useMutation, useQuery } from "@/lib/backend/react";
import type { ChannelView, Id } from "@/lib/backend/types";
import { cn } from "@/lib/utils";
import { useGrowingList } from "@/hooks/use-long-list";
import { useWorkspaceId } from "@/hooks/use-workspace-id";
import { useConfirm } from "@/hooks/use-confirm";
import { useCurrentMember } from "@/features/members/api/use-current-member";
import { ClassificationSelect } from "./classification";
import { usePermissions } from "@/features/governance/api";
import { ChannelPermissions } from "@/features/governance/channel-permissions";
import { useGetMembers } from "@/features/members/api/use-get-members";
import { useOnline } from "@/features/realtime";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";

export type DetailsTab = "about" | "members" | "settings";

const errText = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback);

export const ChannelIcon = ({ isPrivate, className }: { isPrivate?: boolean; className?: string }) =>
  isPrivate ? <Lock className={cn("shrink-0", className)} /> : <Hash className={cn("shrink-0", className)} />;

export function ChannelDetails({
  channel,
  open,
  onOpenChange,
  tab,
  onTabChange,
}: {
  channel: ChannelView;
  open: boolean;
  onOpenChange: (v: boolean) => void;
  tab: DetailsTab;
  onTabChange: (t: DetailsTab) => void;
}) {
  const workspaceId = useWorkspaceId();
  const { data: me } = useCurrentMember({ workspaceId });
  const { can } = usePermissions(workspaceId);
  const canManage = !!me && (can("manage_channels") || channel.createdBy === me._id);
  const isGeneral = channel.name === "general";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[580px] gap-0 overflow-hidden bg-[#f8f8f8] p-0">
        <div className="bg-white px-7 pb-0 pt-6">
          <DialogTitle className="flex items-center gap-1 text-[22px] font-black text-[#1d1c1d]">
            <ChannelIcon isPrivate={channel.isPrivate} className="size-5" />
            {channel.name}
          </DialogTitle>
          <div className="mt-4 flex gap-5 text-sm font-bold">
            {(["about", "members", "settings"] as const)
              .filter((t) => t !== "settings" || (canManage && !isGeneral))
              .map((t) => (
                <button
                  key={t}
                  onClick={() => onTabChange(t)}
                  className={cn(
                    "border-b-2 pb-2 capitalize",
                    tab === t ? "border-[#1264a3] text-[#1d1c1d]" : "border-transparent text-[#616061] hover:text-[#1d1c1d]"
                  )}
                >
                  {t === "members" ? `Members ${channel.memberCount}` : t}
                </button>
              ))}
          </div>
        </div>
        <div className="max-h-[60vh] min-h-[300px] overflow-y-auto border-t p-5">
          {tab === "about" && <About channel={channel} canManage={canManage} onClose={() => onOpenChange(false)} />}
          {tab === "members" && <Members channel={channel} canManage={canManage} />}
          {tab === "settings" && <Settings channel={channel} onClose={() => onOpenChange(false)} />}
        </div>
      </DialogContent>
    </Dialog>
  );
}

// ---- About -------------------------------------------------------------------

function EditableRow({
  label,
  value,
  placeholder,
  canEdit,
  onSave,
  prefix,
  multiline,
}: {
  label: string;
  value: string;
  placeholder: string;
  canEdit: boolean;
  onSave: (v: string) => Promise<unknown>;
  prefix?: string;
  multiline?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      await onSave(draft);
      setEditing(false);
    } catch (e) {
      toast.error(errText(e, "Couldn't save"));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={cn("px-5 py-3", canEdit && !editing && "cursor-pointer hover:bg-[#f8f8f8]")} onClick={() => canEdit && !editing && (setDraft(value), setEditing(true))}>
      <div className="flex items-center justify-between">
        <span className="text-[15px] font-bold text-[#1d1c1d]">{label}</span>
        {canEdit && !editing && <span className="text-[13px] font-bold text-[#1264a3] hover:underline">Edit</span>}
      </div>
      {editing ? (
        <div className="mt-2 space-y-2" onClick={(e) => e.stopPropagation()}>
          {multiline ? (
            <textarea
              autoFocus
              value={draft}
              maxLength={250}
              rows={3}
              onChange={(e) => setDraft(e.target.value)}
              className="w-full resize-none rounded-md border border-[#868686] p-2 text-[15px] outline-none focus:border-[#1264a3] focus:shadow-[0_0_0_3px_rgba(29,155,209,0.3)]"
            />
          ) : (
            <input
              autoFocus
              value={draft}
              maxLength={prefix ? 80 : 250}
              onChange={(e) => setDraft(prefix ? e.target.value.replace(/\s+/g, "-").toLowerCase() : e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && save()}
              className="h-9 w-full rounded-md border border-[#868686] px-2 text-[15px] outline-none focus:border-[#1264a3] focus:shadow-[0_0_0_3px_rgba(29,155,209,0.3)]"
            />
          )}
          <div className="flex justify-end gap-2">
            <button className="h-8 rounded-md border px-3 text-sm font-bold hover:bg-[#f8f8f8]" onClick={() => setEditing(false)}>
              Cancel
            </button>
            <button disabled={busy} className="h-8 rounded-md bg-[#007a5a] px-3 text-sm font-bold text-white hover:bg-[#148567] disabled:opacity-60" onClick={save}>
              Save
            </button>
          </div>
        </div>
      ) : (
        <p className={cn("mt-0.5 whitespace-pre-wrap text-[15px]", value ? "text-[#1d1c1d]" : "text-[#616061]")}>
          {value ? `${prefix ?? ""}${value}` : placeholder}
        </p>
      )}
    </div>
  );
}

function About({ channel, canManage, onClose }: { channel: ChannelView; canManage: boolean; onClose: () => void }) {
  const router = useRouter();
  const workspaceId = useWorkspaceId();
  const update = useMutation(api.channels.update);
  const leave = useMutation(api.channels.leave);
  const { data: members } = useGetMembers({ workspaceId });
  const creator = members?.find((m) => m._id === channel.createdBy)?.user.name;
  const isGeneral = channel.name === "general";
  const [LeaveDialog, confirmLeave] = useConfirm(
    `Leave ${channel.isPrivate ? "private channel" : "channel"}?`,
    channel.isPrivate ? "You won't be able to rejoin unless someone adds you back." : "You can rejoin any time from Browse channels."
  );

  const onLeave = async () => {
    if (!(await confirmLeave())) return;
    try {
      await leave({ id: channel._id });
      toast.success(`You left #${channel.name}`);
      onClose();
      if (channel.isPrivate) router.push(`/workspace/${workspaceId}`);
    } catch (e) {
      toast.error(errText(e, "Couldn't leave the channel"));
    }
  };

  return (
    <div className="space-y-4">
      <LeaveDialog />
      <div className="divide-y overflow-hidden rounded-lg border bg-white">
        <EditableRow
          label="Channel name"
          value={channel.name}
          prefix={channel.isPrivate ? "🔒 " : "# "}
          placeholder=""
          canEdit={canManage && !isGeneral}
          onSave={(name) => update({ id: channel._id, name })}
        />
      </div>
      <div className="divide-y overflow-hidden rounded-lg border bg-white">
        <EditableRow
          label="Topic"
          value={channel.topic ?? ""}
          placeholder="Add a topic"
          canEdit={channel.isMember}
          onSave={(topic) => update({ id: channel._id, topic })}
        />
        <EditableRow
          label="Description"
          value={channel.description ?? ""}
          placeholder="Add a description"
          canEdit={channel.isMember}
          multiline
          onSave={(description) => update({ id: channel._id, description })}
        />
        <div className="px-5 py-3">
          <span className="text-[15px] font-bold text-[#1d1c1d]">Created by</span>
          <p className="mt-0.5 text-[15px] text-[#1d1c1d]">
            {creator ?? "Unknown"} on {format(new Date(channel._creationTime), "MMMM d, yyyy")}
          </p>
        </div>
        {channel.isMember && !isGeneral && (
          <button onClick={onLeave} className="w-full px-5 py-3 text-left text-[15px] font-bold text-[#e01e5a] hover:bg-[#f8f8f8]">
            Leave channel
          </button>
        )}
      </div>
      {isGeneral && (
        <p className="px-1 text-[13px] text-[#616061]">
          This is the one channel that will always include everyone. It&apos;s a great place for announcements and team-wide conversations.
        </p>
      )}
    </div>
  );
}

// ---- Members -----------------------------------------------------------------

function Members({ channel, canManage }: { channel: ChannelView; canManage: boolean }) {
  const workspaceId = useWorkspaceId();
  const ids = useQuery(api.channels.members, { id: channel._id });
  const { data: all } = useGetMembers({ workspaceId });
  const { data: me } = useCurrentMember({ workspaceId });
  const online = useOnline({ workspaceId });
  const remove = useMutation(api.channels.removeMember);
  const [q, setQ] = useState("");
  const [adding, setAdding] = useState(false);

  const inChannel = useMemo(() => {
    const set = new Set(ids ?? []);
    return (all ?? []).filter((m) => set.has(m._id));
  }, [ids, all]);
  const shown = inChannel.filter((m) => (m.user.name ?? "").toLowerCase().includes(q.trim().toLowerCase()));
  const list = useGrowingList(shown);
  const isGeneral = channel.name === "general";

  if (adding) return <AddPeople channel={channel} already={new Set(ids ?? [])} onDone={() => setAdding(false)} />;

  return (
    <div className="space-y-3">
      <div className="relative">
        <Search className="absolute left-3 top-2.5 size-4 text-[#616061]" />
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Find members"
          className="h-9 w-full rounded-md border border-[#868686] bg-white pl-9 pr-3 text-[15px] outline-none focus:border-[#1264a3] focus:shadow-[0_0_0_3px_rgba(29,155,209,0.3)]"
        />
      </div>
      <div className="overflow-hidden rounded-lg border bg-white">
        {channel.isMember && !isGeneral && (
          <button onClick={() => setAdding(true)} className="flex w-full items-center gap-3 px-4 py-2 text-left hover:bg-[#f8f8f8]">
            <span className="flex size-9 items-center justify-center rounded-md bg-[#e8f5fa] text-[#1264a3]">
              <UserPlus className="size-5" />
            </span>
            <span className="text-[15px] font-bold">Add people</span>
          </button>
        )}
        {list.shown.map((m) => (
          <div key={m._id} className="group flex items-center gap-3 px-4 py-2 hover:bg-[#f8f8f8]">
            <div className="relative">
              <Avatar className="size-9 rounded-md">
                <AvatarImage src={m.user.image} />
                <AvatarFallback>{m.user.name?.charAt(0).toUpperCase()}</AvatarFallback>
              </Avatar>
              <span
                className={cn(
                  "absolute -bottom-0.5 -right-0.5 size-3 rounded-full border-2 border-white",
                  online.has(m._id) ? "bg-[#2bac76]" : "bg-white ring-1 ring-inset ring-[#616061]"
                )}
              />
            </div>
            <span className="text-[15px] font-bold text-[#1d1c1d]">{m.user.name}</span>
            {m._id === me?._id && <span className="text-[13px] text-[#616061]">(you)</span>}
            {m.statusEmoji && <span title={m.statusText}>{m.statusEmoji}</span>}
            {m._id === channel.createdBy && <span className="text-[13px] text-[#616061]">Channel Manager</span>}
            {canManage && !isGeneral && m._id !== me?._id && (
              <button
                aria-label={`Remove ${m.user.name}`}
                onClick={() =>
                  remove({ id: channel._id, memberId: m._id })
                    .then(() => toast.success(`${m.user.name} was removed from #${channel.name}`))
                    .catch((e) => toast.error(errText(e, "Couldn't remove")))
                }
                className="ml-auto hidden text-[13px] font-bold text-[#1264a3] hover:underline group-hover:block"
              >
                Remove
              </button>
            )}
          </div>
        ))}
        {list.more}
        {shown.length === 0 && <p className="px-4 py-6 text-center text-sm text-[#616061]">No matches</p>}
      </div>
    </div>
  );
}

function AddPeople({ channel, already, onDone }: { channel: ChannelView; already: Set<string>; onDone: () => void }) {
  const workspaceId = useWorkspaceId();
  const { data: all } = useGetMembers({ workspaceId });
  const add = useMutation(api.channels.addMembers);
  const [picked, setPicked] = useState<Id<"members">[]>([]);
  const [q, setQ] = useState("");
  const candidates = (all ?? []).filter(
    (m) => !already.has(m._id) && !picked.includes(m._id) && (m.user.name ?? "").toLowerCase().includes(q.trim().toLowerCase())
  );
  const list = useGrowingList(candidates);
  const byId = (id: string) => all?.find((m) => m._id === id);
  const submit = async () => {
    try {
      await add({ id: channel._id, memberIds: picked });
      toast.success(`Added ${picked.length} ${picked.length === 1 ? "person" : "people"} to #${channel.name}`);
      onDone();
    } catch (e) {
      toast.error(errText(e, "Couldn't add people"));
    }
  };
  return (
    <div className="space-y-3">
      <p className="text-[15px] font-bold">Add people to #{channel.name}</p>
      <div className="flex min-h-10 flex-wrap items-center gap-1 rounded-md border border-[#868686] bg-white p-1.5 focus-within:border-[#1264a3] focus-within:shadow-[0_0_0_3px_rgba(29,155,209,0.3)]">
        {picked.map((id) => (
          <span key={id} className="flex items-center gap-1 rounded bg-[#e8f5fa] px-1.5 py-0.5 text-sm font-bold text-[#1264a3]">
            {byId(id)?.user.name}
            <button aria-label="Remove" onClick={() => setPicked((p) => p.filter((x) => x !== id))}>
              <X className="size-3.5" />
            </button>
          </span>
        ))}
        <input
          autoFocus
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder={picked.length ? "" : "Enter a name"}
          className="min-w-[120px] flex-1 px-1 text-[15px] outline-none"
        />
      </div>
      <div className="max-h-56 overflow-y-auto rounded-lg border bg-white">
        {list.shown.map((m) => (
          <button
            key={m._id}
            onClick={() => (setPicked((p) => [...p, m._id]), setQ(""))}
            className="flex w-full items-center gap-3 px-4 py-2 text-left hover:bg-[#1264a3] hover:text-white"
          >
            <Avatar className="size-7 rounded-md">
              <AvatarImage src={m.user.image} />
              <AvatarFallback>{m.user.name?.charAt(0).toUpperCase()}</AvatarFallback>
            </Avatar>
            <span className="text-[15px] font-bold">{m.user.name}</span>
          </button>
        ))}
        {list.more}
        {candidates.length === 0 && <p className="px-4 py-4 text-center text-sm text-[#616061]">Everyone is already here</p>}
      </div>
      <div className="flex justify-end gap-2">
        <button className="h-9 rounded-md border bg-white px-4 text-[15px] font-bold hover:bg-[#f8f8f8]" onClick={onDone}>
          Cancel
        </button>
        <button
          disabled={picked.length === 0}
          onClick={submit}
          className="h-9 rounded-md bg-[#007a5a] px-4 text-[15px] font-bold text-white hover:bg-[#148567] disabled:bg-[#dddddd] disabled:text-[#868686]"
        >
          Add
        </button>
      </div>
    </div>
  );
}

// ---- Settings ----------------------------------------------------------------

/** Slack "Posting permissions" (workspace admins only) */
function PostingPermissions({ channel }: { channel: ChannelView }) {
  const setPosting = useMutation(api.channels.setPosting);
  const posting = channel.posting ?? "everyone";
  const threadReplies = channel.threadReplies ?? true;
  const save = async (next: { posting: "everyone" | "admins"; threadReplies: boolean }) => {
    try {
      await setPosting({ id: channel._id, ...next });
      toast.success("Posting permissions updated");
    } catch (e) {
      toast.error(errText(e, "Couldn't change posting permissions"));
    }
  };
  return (
    <div className="mb-3 rounded-lg border bg-white px-5 py-4" data-posting-permissions>
      <p className="text-[15px] font-bold text-[#1d1c1d]">Posting permissions</p>
      <p className="mt-0.5 text-[13px] text-[#616061]">Who can send messages in this channel</p>
      <select
        aria-label="Who can post"
        value={posting}
        onChange={(e) => void save({ posting: e.target.value as "everyone" | "admins", threadReplies })}
        className="mt-2 h-9 w-full rounded-md border border-[#868686] bg-white px-2 text-[14px] text-[#1d1c1d]"
      >
        <option value="everyone">Everyone</option>
        <option value="admins">Only Workspace Admins</option>
      </select>
      {posting === "admins" && (
        <label className="mt-3 flex cursor-pointer items-center gap-2 text-[14px] text-[#1d1c1d]">
          <input
            type="checkbox"
            checked={threadReplies}
            onChange={(e) => void save({ posting, threadReplies: e.target.checked })}
            className="size-4 accent-[#1264a3]"
          />
          Everyone can still reply in threads
        </label>
      )}
    </div>
  );
}

function Settings({ channel, onClose }: { channel: ChannelView; onClose: () => void }) {
  const router = useRouter();
  const workspaceId = useWorkspaceId();
  const { can } = usePermissions(workspaceId);
  const remove = useMutation(api.channels.remove);
  const archive = useMutation(api.channels.archive);
  const setPrivate = useMutation(api.channels.setPrivate);
  const toPrivate = !channel.isPrivate;
  const [PrivacyDialog, confirmPrivacy] = useConfirm(
    toPrivate ? `Change #${channel.name} to a private channel?` : `Change ${channel.name} to a public channel?`,
    toPrivate
      ? "Only current members will be able to see and join it. People who aren't members won't find it in search or Browse channels."
      : "Anyone in the workspace will be able to find, read and join it, including its message history."
  );
  const onPrivacy = async () => {
    if (!(await confirmPrivacy())) return;
    try {
      await setPrivate({ id: channel._id, isPrivate: toPrivate });
      toast.success(toPrivate ? `#${channel.name} is now private` : `${channel.name} is now public`);
    } catch (e) {
      toast.error(errText(e, "Couldn't change the channel"));
    }
  };
  const [ArchiveDialog, confirmArchive] = useConfirm(
    `Archive #${channel.name}?`,
    "It disappears from the sidebar and no one can post in it. Its messages stay searchable, and you can unarchive it any time."
  );
  const onArchive = async () => {
    if (!(await confirmArchive())) return;
    try {
      await archive({ id: channel._id, archived: true });
      toast.success(`#${channel.name} was archived`);
      onClose();
    } catch (e) {
      toast.error(errText(e, "Couldn't archive the channel"));
    }
  };
  const [ConfirmDialog, confirm] = useConfirm(
    `Delete #${channel.name}?`,
    "All messages in this channel will be removed. This can't be undone."
  );
  const onDelete = async () => {
    if (!(await confirm())) return;
    try {
      await remove({ id: channel._id });
      toast.success(`#${channel.name} was deleted`);
      onClose();
      router.push(`/workspace/${workspaceId}`);
    } catch (e) {
      toast.error(errText(e, "Couldn't delete the channel"));
    }
  };
  return (
    <>
    {can("manage_channels") && !channel.archivedAt && <PostingPermissions channel={channel} />}
    {can("manage_channels") && !channel.archivedAt && <ChannelPermissions channel={channel} />}
    {can("manage_classifications") && <ClassificationSelect channel={channel} />}
    <div className="overflow-hidden rounded-lg border bg-white">
      <ConfirmDialog />
      <ArchiveDialog />
      <PrivacyDialog />
      {channel.name !== "general" && !channel.archivedAt && (
        <button onClick={onPrivacy} className="flex w-full items-center gap-2 border-b px-5 py-3 text-left text-[15px] font-bold text-[#1d1c1d] hover:bg-[#f8f8f8]">
          {toPrivate ? <Lock className="size-4" /> : <Hash className="size-4" />}
          {toPrivate ? "Change to a private channel" : "Change to a public channel"}
        </button>
      )}
      {channel.name !== "general" && !channel.archivedAt && (
        <button onClick={onArchive} className="flex w-full items-center gap-2 border-b px-5 py-3 text-left text-[15px] font-bold text-[#e01e5a] hover:bg-[#f8f8f8]">
          <Archive className="size-4" /> Archive channel for everyone
        </button>
      )}
      <button onClick={onDelete} className="flex w-full items-center gap-2 px-5 py-3 text-left text-[15px] font-bold text-[#e01e5a] hover:bg-[#f8f8f8]">
        <Trash2 className="size-4" /> Delete this channel
      </button>
    </div>
    </>
  );
}
