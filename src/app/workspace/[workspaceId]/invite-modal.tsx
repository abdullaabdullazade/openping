// Admin "Invite people" dialog: the shared join code (with a reset), plus
// personal per-email invitations below it.

import { useState } from "react";
import { CopyIcon, RefreshCcw } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useNewJoinCode } from "@/features/workspaces/api/use-new-join-code";
import { useConfirm } from "@/hooks/use-confirm";
import { useWorkspaceId } from "@/hooks/use-workspace-id";
import { api, type InviteView } from "@/lib/backend/api";
import { useMutation, useQuery } from "@/lib/backend/react";
import type { Id } from "@/lib/backend/types";

interface InviteModalProps {
  open: boolean;
  setOpen: (open: boolean) => void;
  name: string;
  joinCode: string;
}

export const InviteModal = ({ open, setOpen, name, joinCode }: InviteModalProps) => {
  const workspaceId = useWorkspaceId();
  const reset = useNewJoinCode();
  // anyone holding the /join link gets in, so admins can rotate the code
  const [ConfirmDialog, confirm] = useConfirm(
    "Are you sure?",
    "This will deactivate the current invite code & generate a new one."
  );

  const copyJoinLink = () =>
    navigator.clipboard
      .writeText(`${window.location.origin}/join/${workspaceId}`)
      .then(() => toast.success("Copied to clipboard"));

  const rotateCode = async () => {
    if (!(await confirm())) return;
    reset.mutate(
      { id: workspaceId },
      {
        onSuccess: () => toast.success("Invite code generated"),
        onError: () => toast.error("Failed to regenerate invite code"),
      }
    );
  };

  return (
    <>
      <ConfirmDialog />
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Invite People to {name}</DialogTitle>
            <DialogDescription>Use this code below to invite people to {name}</DialogDescription>
          </DialogHeader>
          {/* codes are case-insensitive; always shown lowercase */}
          <div className="flex flex-col items-center justify-center gap-y-4 py-10">
            <p className="text-4xl font-bold lowercase tracking-widest">{joinCode}</p>
            <Button variant="ghost" size="sm" onClick={copyJoinLink}>
              Copy Link
              <CopyIcon className="ml-2 size-4" />
            </Button>
          </div>
          <EmailInvites workspaceId={workspaceId} name={name} />
          <div className="flex w-full items-center justify-between">
            <Button variant="outline" onClick={rotateCode} disabled={reset.isPending}>
              New code
              <RefreshCcw className="ml-2 size-4" />
            </Button>
            <DialogClose asChild>
              <Button>Close</Button>
            </DialogClose>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
};

// Slack "Invite people": one personal link per email address (no mail server
// needed: copy the link into an email / chat). Pending invites can be revoked.
function EmailInvites({ workspaceId, name }: { workspaceId: Id<"workspaces">; name: string }) {
  const pending = (useQuery(api.invites.list, { workspaceId }) as InviteView[] | undefined) ?? [];
  const create = useMutation(api.invites.create);
  const revoke = useMutation(api.invites.revoke);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [role, setRole] = useState<"member" | "guest">("member");
  const [chosen, setChosen] = useState<Id<"channels">[]>([]);
  const channels = (useQuery(api.channels.get, { workspaceId }) ?? []).filter((c) => !c.archivedAt);
  const link = (i: { token: string; email: string }) =>
    `${window.location.origin}/invite/${i.token}?email=${encodeURIComponent(i.email)}&signup=1`;
  const copy = (i: { token: string; email: string }) =>
    navigator.clipboard.writeText(link(i)).then(() => toast.success(`Invite link for ${i.email} copied`));

  const submit = async () => {
    const emails = text.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);
    if (!emails.length) return;
    setBusy(true);
    try {
      if (role === "guest" && !chosen.length) {
        toast.error("Pick at least one channel for guests");
        return;
      }
      const res = await create({ workspaceId, emails, role, channelIds: role === "guest" ? chosen : undefined });
      const made = res.filter((r) => r.token);
      const members = res.filter((r) => r.member).map((r) => r.email);
      if (made.length === 1) await copy(made[0] as { token: string; email: string });
      else if (made.length) toast.success(`${made.length} invitations created — copy each link below`);
      if (members.length) toast.message(`Already in ${name}: ${members.join(", ")}`);
      setText("");
    } catch (e) {
      toast.error(e instanceof Error && e.message ? e.message : "Couldn't create invitations");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="border-t pt-4" data-email-invites>
      <p className="mb-1 text-sm font-bold">Invite by email</p>
      <div className="mb-2 flex items-center gap-2 text-sm">
        <label htmlFor="invite-role" className="text-[#616061]">
          Invite as
        </label>
        <select
          id="invite-role"
          aria-label="Invite as"
          value={role}
          onChange={(e) => setRole(e.target.value as "member" | "guest")}
          className="h-8 rounded-md border border-[#868686] bg-white px-2 text-[14px] text-[#1d1c1d]"
        >
          <option value="member">Member</option>
          <option value="guest">Guest (only chosen channels)</option>
        </select>
      </div>
      {role === "guest" && (
        <div className="mb-2 max-h-[140px] overflow-y-auto rounded-md border px-3 py-2" data-guest-channels>
          <p className="mb-1 text-xs text-[#616061]">Guests can only see these channels and the people in them</p>
          {channels.map((c) => (
            <label key={c._id} className="flex cursor-pointer items-center gap-2 py-0.5 text-sm text-[#1d1c1d]">
              <input
                type="checkbox"
                checked={chosen.includes(c._id)}
                onChange={(e) =>
                  setChosen((x) => (e.target.checked ? [...x, c._id] : x.filter((y) => y !== c._id)))
                }
                className="size-4 accent-[#1264a3]"
              />
              {c.isPrivate ? "🔒" : "#"} {c.name}
            </label>
          ))}
        </div>
      )}
      <div className="flex gap-2">
        <Input
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && void submit()}
          placeholder="name@acmecorp.example, another@acmecorp.example"
          aria-label="Email addresses"
        />
        <Button onClick={submit} disabled={!text.trim() || busy} className="bg-[#007a5a] text-white hover:bg-[#148567]">
          Invite
        </Button>
      </div>
      {pending.length > 0 && (
        <div className="mt-3 max-h-[180px] overflow-y-auto rounded-md border">
          {pending.map((i) => (
            <div key={i.token} className="flex items-center gap-2 border-b px-3 py-2 last:border-0" data-invite={i.email}>
              <span className="min-w-0 flex-1 truncate text-sm">{i.email}</span>
              <span className="text-xs text-[#616061]">{i.role === "guest" ? "guest · pending" : "pending"}</span>
              <Button size="sm" variant="ghost" onClick={() => void copy(i)} aria-label={`Copy invite link for ${i.email}`}>
                <CopyIcon className="size-3.5" />
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => revoke({ workspaceId, token: i.token }).catch(() => toast.error("Couldn't revoke"))}
                className="text-[#e01e5a]"
              >
                Revoke
              </Button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
