"use client";

// Admin console › Roles & permissions (Mattermost "system roles" + custom
// roles): a permission × role checkbox matrix, custom roles (e.g. "Compliance
// officer") and who holds them. You can only grant permissions you hold; the
// server enforces the same rule and keeps at least one role manager.

import { Fragment, useState } from "react";
import { toast } from "sonner";
import { Lock, Plus, Trash2 } from "lucide-react";

import { useConfirm } from "@/hooks/use-confirm";
import { useGetMembers } from "@/features/members/api/use-get-members";
import { useMutation, useQuery } from "@/lib/backend/react";
import type { Id } from "@/lib/backend/types";
import { cn } from "@/lib/utils";

import { roles as rolesApi, usePermissions, type Permission, type RoleView } from "./api";

const err = (e: unknown, fallback: string) => toast.error(e instanceof Error && e.message ? e.message : fallback);

export function RolesAdmin({ workspaceId }: { workspaceId: Id<"workspaces"> }) {
  const data = useQuery(rolesApi.list, { workspaceId });
  const { can, permissions: mine } = usePermissions(workspaceId);
  const update = useMutation(rolesApi.update);
  const create = useMutation(rolesApi.create);
  const remove = useMutation(rolesApi.remove);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [ConfirmRemove, confirmRemove] = useConfirm("Delete this role?", "Everyone holding it loses its permissions right away.");
  if (data === undefined) return null;
  if (!data) return <p className="px-5 py-4 text-[14px] text-[#616061]">You don&apos;t have access to roles.</p>;

  const manage = can("manage_roles");
  const held = new Set<Permission>(mine);
  const columns: RoleView[] = [...data.roles, ...data.custom];
  const groups = [...new Set(data.catalogue.map((p) => p.group))];

  const toggle = async (role: RoleView, perm: Permission, on: boolean) => {
    const next = on ? [...role.permissions, perm] : role.permissions.filter((p) => p !== perm);
    try {
      await update({ workspaceId, id: role.id, permissions: next });
    } catch (e) {
      err(e, "Couldn't change the role");
    }
  };
  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    try {
      await create({ workspaceId, name: name.trim(), description: description.trim(), permissions: [] });
      toast.success(`Role "${name.trim()}" created — tick its permissions below`);
      setName("");
      setDescription("");
    } catch (e2) {
      err(e2, "Couldn't create the role");
    }
  };

  return (
    <div className="space-y-4 px-5 py-4" data-admin-roles>
      <ConfirmRemove />
      <section className="max-w-[980px] rounded-lg border border-[#dddddd] p-5">
        <h2 className="text-[17px] font-bold text-[#1d1c1d]">Roles & permissions</h2>
        <p className="mt-1 text-[14px] text-[#616061]">
          Everyone has one account type (Workspace Admin, Member or Guest). Members can also hold custom roles that add
          permissions — for example a <i>Compliance officer</i> who can read the audit log and export data without being an
          admin. You can only grant permissions you have yourself.
        </p>
        {manage && (
          <form onSubmit={add} className="mt-4 flex flex-wrap items-end gap-2">
            <input
              aria-label="New role name"
              value={name}
              maxLength={40}
              onChange={(e) => setName(e.target.value)}
              placeholder="Role name, e.g. Compliance officer"
              className="h-9 w-64 rounded-md border border-[#868686] bg-white px-3 text-[14px] text-[#1d1c1d]"
            />
            <input
              aria-label="New role description"
              value={description}
              maxLength={200}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="What it's for (optional)"
              className="h-9 min-w-0 flex-1 rounded-md border border-[#868686] bg-white px-3 text-[14px] text-[#1d1c1d]"
            />
            <button
              disabled={!name.trim()}
              className="flex h-9 items-center gap-1 rounded-md bg-[#007a5a] px-4 text-[14px] font-bold text-white hover:bg-[#148567] disabled:opacity-50"
            >
              <Plus className="size-4" /> Create role
            </button>
          </form>
        )}
      </section>

      <div className="max-w-[980px] overflow-x-auto rounded-lg border border-[#dddddd]">
        <table className="w-full border-collapse text-[13px]" data-permission-matrix>
          <thead>
            <tr className="border-b border-[#dddddd] bg-[#f8f8f8] text-left">
              <th className="sticky left-0 z-10 min-w-[300px] bg-[#f8f8f8] px-4 py-2.5 align-bottom font-bold text-[#1d1c1d]">Permission</th>
              {columns.map((r) => (
                <th key={r.id} className="w-[130px] min-w-[110px] px-2 py-2.5 text-center align-bottom font-bold text-[#1d1c1d]" data-role-column={r.name}>
                  <span className="flex items-center justify-center gap-1">
                    {!r.editable && <Lock className="size-3 text-[#868686]" aria-label="Built-in, can't be changed" />}
                    {r.name}
                  </span>
                  <span className="block text-[11px] font-normal text-[#616061]">
                    {r.memberIds.length} {r.memberIds.length === 1 ? "person" : "people"}
                  </span>
                  {!r.builtIn && manage && (
                    <button
                      aria-label={`Delete role ${r.name}`}
                      onClick={async () => {
                        if (!(await confirmRemove())) return;
                        remove({ id: r.id }).then(() => toast.success("Role deleted"), (e) => err(e, "Couldn't delete the role"));
                      }}
                      className="mt-1 rounded p-0.5 text-[#e01e5a] hover:bg-[#e01e5a]/10"
                    >
                      <Trash2 className="size-3.5" />
                    </button>
                  )}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {groups.map((g) => (
              <Fragment key={g}>
                <tr className="border-y border-[#dddddd]">
                  <td lang="en" colSpan={columns.length + 1} className="sticky left-0 bg-[#f8f8f8] px-4 py-1.5 text-[11px] font-bold uppercase tracking-wide text-[#616061]">
                    {g}
                  </td>
                </tr>
                {data.catalogue
                  .filter((p) => p.group === g)
                  .map((p) => (
                    <tr key={p.name} className="group border-b border-[#dddddd] last:border-b-0" data-permission-row={p.name}>
                      <td className="sticky left-0 bg-white px-4 py-2 text-[#1d1c1d] group-hover:bg-[#f8f8f8] dark:bg-[#1a1d21]">
                        <span className="block leading-tight">{p.label}</span>
                        <span className="font-mono text-[11px] text-[#868686]">{p.name}</span>
                      </td>
                      {columns.map((r) => {
                        const on = r.permissions.includes(p.name);
                        // can't change what you don't hold (escalation guard, also on the server)
                        const disabled = !manage || !r.editable || !held.has(p.name);
                        return (
                          <td key={r.id} className="px-2 py-2 text-center group-hover:bg-[#f8f8f8]">
                            <input
                              type="checkbox"
                              aria-label={`${r.name}: ${p.label}`}
                              checked={on}
                              disabled={disabled}
                              onChange={(e) => void toggle(r, p.name, e.target.checked)}
                              className={cn("size-4 cursor-pointer accent-[#007a5a] dark:accent-[#2bac76]", disabled && "cursor-not-allowed opacity-40")}
                            />
                          </td>
                        );
                      })}
                    </tr>
                  ))}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>

      {data.custom.length > 0 && <Assignments workspaceId={workspaceId} custom={data.custom} manage={manage} held={held} />}
    </div>
  );
}

/** Who holds which custom role (members only; guests can't, admins already have everything). */
function Assignments({
  workspaceId,
  custom,
  manage,
  held,
}: {
  workspaceId: Id<"workspaces">;
  custom: RoleView[];
  manage: boolean;
  held: Set<Permission>;
}) {
  const { data: members } = useGetMembers({ workspaceId });
  const setRoles = useMutation(rolesApi.setForMember);
  const [q, setQ] = useState("");
  const rows = (members ?? []).filter(
    (m) => m.role === "member" && `${m.user.name} ${m.user.email}`.toLowerCase().includes(q.toLowerCase())
  );
  const rolesOf = (id: string) => custom.filter((r) => r.memberIds.includes(id)).map((r) => r.id);
  const toggle = async (memberId: Id<"members">, roleId: string, on: boolean) => {
    const cur = rolesOf(memberId);
    try {
      await setRoles({ memberId, roleIds: on ? [...cur, roleId] : cur.filter((x) => x !== roleId) });
    } catch (e) {
      err(e, "Couldn't change their roles");
    }
  };
  return (
    <section className="rounded-lg border border-[#dddddd] p-5" data-role-assignments>
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-[17px] font-bold text-[#1d1c1d]">Who has which role</h2>
        <input
          aria-label="Find a member"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Find a member"
          className="ml-auto h-8 w-64 rounded-md border border-[#868686] bg-white px-3 text-[13px]"
        />
      </div>
      <p className="mt-1 text-[13px] text-[#616061]">Custom roles apply to members. Guests can&apos;t hold them; Workspace Admins already have every permission.</p>
      <table className="mt-3 w-full text-[13px]">
        <thead>
          <tr className="border-b border-[#dddddd] text-left text-[#616061]">
            <th className="py-2 font-bold">Member</th>
            {custom.map((r) => (
              <th key={r.id} className="px-2 py-2 text-center font-bold">
                {r.name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((m) => (
            <tr key={m._id} className="border-b border-[#eeeeee]" data-role-member={m.user.email}>
              <td className="py-1.5">
                <span className="font-bold text-[#1d1c1d]">{m.user.name}</span> <span className="text-[#616061]">· {m.user.email}</span>
              </td>
              {custom.map((r) => {
                const disabled = !manage || !r.permissions.every((p) => held.has(p));
                return (
                  <td key={r.id} className="px-2 py-1.5 text-center">
                    <input
                      type="checkbox"
                      aria-label={`${m.user.name}: ${r.name}`}
                      checked={r.memberIds.includes(m._id)}
                      disabled={disabled}
                      onChange={(e) => void toggle(m._id, r.id, e.target.checked)}
                      className={cn("size-4 accent-[#007a5a]", disabled && "opacity-50")}
                    />
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
