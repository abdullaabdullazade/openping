"use client";

// Slack user groups: "@backend" mentions everyone in the group. Any member can
// create one; its creator or an admin can edit or delete it.

import { useMemo, useState } from "react";
import { toast } from "sonner";
import { Pencil, Plus, Trash2, Users } from "lucide-react";

import { api } from "@/lib/backend/api";
import { useMutation, useQuery } from "@/lib/backend/react";
import type { Id } from "@/lib/backend/types";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useGetMembers } from "@/features/members/api/use-get-members";
import { useCurrentMember } from "@/features/members/api/use-current-member";
import { usePermissions } from "@/features/governance/api";

export type UserGroup = {
  _id: string;
  handle: string;
  name: string;
  description: string;
  createdBy: string;
  memberIds: string[];
};

const NONE: UserGroup[] = [];
export const useGroups = (workspaceId: Id<"workspaces">) =>
  (useQuery(api.groups.list, { workspaceId }) as UserGroup[] | undefined) ?? NONE;

/** handles of the groups I'm in (for highlighting "@backend" like my own name) */
export function useMyGroupHandles(workspaceId: Id<"workspaces">) {
  const groups = useGroups(workspaceId);
  const { data: me } = useCurrentMember({ workspaceId });
  return useMemo(
    () => groups.filter((g) => me && g.memberIds.includes(me._id)).map((g) => g.handle).sort().join("\n"),
    [groups, me]
  );
}

function GroupDialog({
  workspaceId,
  group,
  open,
  onOpenChange,
}: {
  workspaceId: Id<"workspaces">;
  group?: UserGroup;
  open: boolean;
  onOpenChange: (v: boolean) => void;
}) {
  const { data: members } = useGetMembers({ workspaceId });
  const create = useMutation(api.groups.create);
  const update = useMutation(api.groups.update);
  const [handle, setHandle] = useState(group?.handle ?? "");
  const [name, setName] = useState(group?.name ?? "");
  const [description, setDescription] = useState(group?.description ?? "");
  const [picked, setPicked] = useState<Set<string>>(new Set(group?.memberIds ?? []));
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const list = (members ?? []).filter((m) => (m.user.name ?? "").toLowerCase().includes(q.toLowerCase()));

  const save = async () => {
    setBusy(true);
    try {
      const args = { workspaceId, handle, name, description, memberIds: [...picked] };
      if (group) await update({ ...args, id: group._id });
      else await create(args);
      toast.success(group ? `@${handle} updated` : `@${handle} created`);
      onOpenChange(false);
    } catch (e) {
      toast.error(e instanceof Error && e.message ? e.message : "Couldn't save the group");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[520px]" data-group-dialog>
        <DialogHeader>
          <DialogTitle>{group ? "Edit user group" : "Create a user group"}</DialogTitle>
        </DialogHeader>
        <label className="text-sm font-bold">
          Name
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Risk team" className="mt-1" aria-label="Group name" />
        </label>
        <label className="text-sm font-bold">
          Handle
          <div className="mt-1 flex items-center rounded-md border border-input px-2 focus-within:border-[#1264a3]">
            <span className="text-[#616061]">@</span>
            <Input
              value={handle}
              onChange={(e) => setHandle(e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, ""))}
              placeholder="risk-team"
              maxLength={40}
              className="border-0 px-1 shadow-none focus-visible:ring-0"
              aria-label="Group handle"
            />
          </div>
        </label>
        <label className="text-sm font-bold">
          Description <span className="font-normal text-[#616061]">(optional)</span>
          <Input value={description} onChange={(e) => setDescription(e.target.value)} className="mt-1" aria-label="Group description" />
        </label>
        <div>
          <p className="mb-1 text-sm font-bold">Members · {picked.size}</p>
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search people" className="mb-1 h-8" aria-label="Search people" />
          <div className="max-h-[200px] overflow-y-auto rounded-md border">
            {list.map((m) => (
              <label key={m._id} className="flex cursor-pointer items-center gap-2 px-2 py-1.5 hover:bg-[#f8f8f8]">
                <input
                  type="checkbox"
                  checked={picked.has(m._id)}
                  onChange={(e) => {
                    const next = new Set(picked);
                    if (e.target.checked) next.add(m._id);
                    else next.delete(m._id);
                    setPicked(next);
                  }}
                  aria-label={`Add ${m.user.name}`}
                />
                <Avatar className="size-6 rounded">
                  <AvatarImage src={m.user.image} />
                  <AvatarFallback className="rounded text-xs">{m.user.name?.charAt(0).toUpperCase()}</AvatarFallback>
                </Avatar>
                <span className="text-sm">{m.user.name}</span>
              </label>
            ))}
          </div>
        </div>
        <div className="flex justify-end">
          <Button onClick={save} disabled={!handle || !name.trim() || busy} className="bg-[#007a5a] text-white hover:bg-[#148567]">
            {group ? "Save changes" : "Create"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** The "User groups" tab of the People page */
export function UserGroupsPanel({ workspaceId }: { workspaceId: Id<"workspaces"> }) {
  const groups = useGroups(workspaceId);
  const { data: me } = useCurrentMember({ workspaceId });
  const { can } = usePermissions(workspaceId);
  const { data: members } = useGetMembers({ workspaceId });
  const remove = useMutation(api.groups.remove);
  const [editing, setEditing] = useState<UserGroup | "new" | null>(null);
  const nameOf = (id: string) => members?.find((m) => m._id === id)?.user.name ?? "Someone";

  return (
    <div className="px-5 pb-5" data-user-groups>
      <div className="mb-3 flex items-center justify-between">
        <p className="text-[13px] text-[#616061]">
          {groups.length} {groups.length === 1 ? "group" : "groups"} · mention one with @handle to notify everyone in it
        </p>
        {can("create_user_groups") && (
          <Button size="sm" variant="outline" onClick={() => setEditing("new")}>
            <Plus className="mr-1 size-4" /> Create user group
          </Button>
        )}
      </div>
      {groups.length === 0 && (
        <div className="flex flex-col items-center gap-2 py-16 text-center text-[#616061]">
          <Users className="size-8" />
          <p className="font-bold text-[#1d1c1d]">No user groups yet</p>
          <p className="text-sm">Group people by team, e.g. @backend or @risk-team.</p>
        </div>
      )}
      <div className="divide-y rounded-lg border">
        {groups.map((g) => {
          const canEdit = me && (g.createdBy === me._id || can("manage_user_groups"));
          return (
            <div key={g._id} className="group flex items-center gap-3 px-4 py-3" data-group={g.handle}>
              <span className="flex size-9 items-center justify-center rounded-md bg-[#1264a3]/10 text-[#1264a3]">
                <Users className="size-4" />
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-[15px] font-bold text-[#1d1c1d]">
                  {g.name} <span className="font-normal text-[#616061]">@{g.handle}</span>
                </p>
                <p className="truncate text-[13px] text-[#616061]">
                  {g.memberIds.length} {g.memberIds.length === 1 ? "member" : "members"}
                  {g.memberIds.length > 0 && ` · ${g.memberIds.slice(0, 4).map(nameOf).join(", ")}${g.memberIds.length > 4 ? "…" : ""}`}
                  {g.description && ` · ${g.description}`}
                </p>
              </div>
              {canEdit && (
                <div className="flex gap-1 opacity-0 group-hover:opacity-100">
                  <Button size="iconSm" variant="ghost" aria-label={`Edit @${g.handle}`} onClick={() => setEditing(g)}>
                    <Pencil className="size-4" />
                  </Button>
                  <Button
                    size="iconSm"
                    variant="ghost"
                    aria-label={`Delete @${g.handle}`}
                    onClick={() => remove({ workspaceId, id: g._id }).catch(() => toast.error("Couldn't delete the group"))}
                  >
                    <Trash2 className="size-4 text-[#e01e5a]" />
                  </Button>
                </div>
              )}
            </div>
          );
        })}
      </div>
      {editing && (
        <GroupDialog
          key={editing === "new" ? "new" : editing._id}
          workspaceId={workspaceId}
          group={editing === "new" ? undefined : editing}
          open
          onOpenChange={(v) => !v && setEditing(null)}
        />
      )}
    </div>
  );
}
