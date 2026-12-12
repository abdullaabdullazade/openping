"use client";

// Admin console → "Directory sync": map Active Directory / LDAP groups to
// workspace membership and channels, run a sync, see what the last runs did.
// Server side: server/src/ldap.rs (RPC "ldap.*", admins only).

import { useState } from "react";
import { toast } from "sonner";

import type { FunctionRef } from "@/lib/backend/api";
import { useMutation, useQuery } from "@/lib/backend/react";
import { rpc } from "@/lib/backend/remote";
import type { Id } from "@/lib/backend/types";
import { useConfirm } from "@/hooks/use-confirm";
import { useGetChannels } from "@/features/channels/api/use-get-channels";
import { cn } from "@/lib/utils";

type Role = "admin" | "member" | "guest";
interface GroupMap {
  id: string;
  groupDn: string;
  role: Role;
  channelIds: string[];
}
interface RunSummary {
  usersSeen?: number;
  provisioned?: number;
  added?: number;
  removed?: number;
  roleChanges?: number;
  channelAdds?: number;
  channelRemovals?: number;
  deactivated?: number;
  reactivated?: number;
  keptOnHold?: number;
}
interface SyncRun {
  id: number;
  startedAt: number;
  finishedAt: number | null;
  trigger: "schedule" | "admin";
  ok: boolean | null;
  summary: RunSummary;
  error: string | null;
}
type Status =
  | { enabled: false }
  | {
      enabled: true;
      server: string;
      intervalMins: number;
      provision: boolean;
      maxRemovals: number;
      syncedMembers: number;
      maps: GroupMap[];
      runs: SyncRun[];
    };
interface DirGroup {
  dn: string;
  name?: string;
  description?: string;
}

// RPC refs for the "ldap.*" functions (server only: no in-browser mock)
const ref = <A, R>(kind: "query" | "mutation", name: string, mock: R) =>
  ({ kind, name, handler: () => mock }) as unknown as FunctionRef<A, R>;
const ldapStatus = ref<{ workspaceId: Id<"workspaces"> }, Status>("query", "ldap.status", { enabled: false });
const ldapSaveMap = ref<
  { workspaceId: Id<"workspaces">; id?: string; groupDn: string; role: Role; channelIds: string[] },
  string
>("mutation", "ldap.saveMap", "");
const ldapRemoveMap = ref<{ workspaceId: Id<"workspaces">; id: string }, boolean>("mutation", "ldap.removeMap", true);
const ldapSyncNow = ref<{ workspaceId: Id<"workspaces"> }, RunSummary>("mutation", "ldap.syncNow", {});

const field = "h-9 rounded-md border border-[#868686] bg-white px-2 text-[14px] text-[#1d1c1d] outline-none focus:border-[#1264a3]";
const errText = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback);

function describe(s: RunSummary) {
  const parts = [
    [s.added, "added"],
    [s.removed, "removed"],
    [s.provisioned, "new accounts"],
    [s.roleChanges, "role changes"],
    [s.channelAdds, "channel adds"],
    [s.channelRemovals, "channel removals"],
    [s.deactivated, "deactivated"],
    [s.reactivated, "reactivated"],
    [s.keptOnHold, "kept (legal hold)"],
  ]
    .filter(([n]) => Number(n) > 0)
    .map(([n, l]) => `${n} ${l}`);
  return `${s.usersSeen ?? 0} people read · ${parts.length ? parts.join(", ") : "no changes"}`;
}

export function DirectorySyncAdmin({ workspaceId }: { workspaceId: Id<"workspaces"> }) {
  const status = useQuery(ldapStatus, { workspaceId });
  const syncNow = useMutation(ldapSyncNow);
  const removeMap = useMutation(ldapRemoveMap);
  const { data: channels } = useGetChannels({ workspaceId });
  const [editing, setEditing] = useState<GroupMap | "new" | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [ConfirmRemove, confirmRemove] = useConfirm(
    "Remove this group mapping?",
    "On the next sync, people the sync added through this group are removed from the workspace and its channels (unless another mapped group still includes them). Removing someone from the workspace also removes their messages."
  );

  if (status === undefined) return null;
  // null: this server can't answer (not upgraded yet) - same guide as "off"
  if (!status?.enabled) return <SetupGuide />;

  const chName = (id: string) => channels?.find((c) => c._id === id)?.name ?? "deleted-channel";
  const last = status.runs[0];
  const run = async () => {
    setSyncing(true);
    try {
      const s = await syncNow({ workspaceId });
      toast.success(`Sync finished: ${describe(s)}`);
    } catch (e) {
      toast.error(errText(e, "Sync failed"));
    } finally {
      setSyncing(false);
    }
  };

  return (
    <div className="max-w-[860px] space-y-4 px-5 py-4" data-admin-directory>
      <ConfirmRemove />
      <section className="rounded-lg border border-[#dddddd] p-5">
        <div className="flex items-start gap-4">
          <div className="min-w-0 flex-1">
            <h2 className="text-[17px] font-bold text-[#1d1c1d]">Directory sync</h2>
            <p className="mt-1 text-[14px] text-[#616061]">
              Members of the mapped groups in <span className="font-mono text-[13px]">{status.server}</span> join this
              workspace and the chosen channels.{" "}
              {status.intervalMins > 0 ? `Syncs every ${status.intervalMins} minutes.` : "Scheduled syncs are off."}{" "}
              People who leave a group lose only what the sync gave them; people you added by hand are never removed.
              Accounts disabled in the directory are deactivated and signed out.
            </p>
            <p className="mt-2 text-[13px] text-[#616061]">
              {status.syncedMembers} {status.syncedMembers === 1 ? "member was" : "members were"} added by the sync ·
              at most {status.maxRemovals} removals per run
            </p>
          </div>
          <button
            onClick={() => void run()}
            disabled={syncing}
            className="h-9 shrink-0 rounded-md bg-[#007a5a] px-4 text-[14px] font-bold text-white hover:bg-[#148567] disabled:opacity-50"
          >
            {syncing ? "Syncing…" : "Sync now"}
          </button>
        </div>
        {last && (
          <div
            className={cn(
              "mt-4 rounded-md border px-3 py-2 text-[14px]",
              last.ok ? "border-[#dddddd] bg-[#f8f8f8]" : "border-[#e01e5a] bg-[#fdf2f5]"
            )}
            data-last-sync
          >
            <p className="font-bold text-[#1d1c1d]">
              Last sync {last.ok ? "succeeded" : last.ok === false ? "had problems" : "is running"} ·{" "}
              {new Date(last.startedAt).toLocaleString()} ({last.trigger === "schedule" ? "scheduled" : "by an admin"})
            </p>
            <p className="text-[#616061]">{describe(last.summary)}</p>
            {last.error && <p className="mt-1 text-[#e01e5a]">{last.error}</p>}
          </div>
        )}
      </section>

      <section className="rounded-lg border border-[#dddddd] p-5">
        <div className="flex items-center">
          <h2 className="flex-1 text-[17px] font-bold text-[#1d1c1d]">Group mappings</h2>
          {editing === null && (
            <button
              onClick={() => setEditing("new")}
              className="h-9 rounded-md border border-[#868686] px-3 text-[14px] font-bold text-[#1d1c1d] hover:bg-[#f8f8f8]"
            >
              Add mapping
            </button>
          )}
        </div>
        {editing !== null && (
          <MapForm
            workspaceId={workspaceId}
            initial={editing === "new" ? null : editing}
            channels={(channels ?? []).filter((c) => !c.archivedAt).map((c) => ({ id: c._id, name: c.name, isPrivate: !!c.isPrivate }))}
            onDone={() => setEditing(null)}
          />
        )}
        {status.maps.length === 0 ? (
          <p className="mt-3 text-[14px] text-[#616061]">No groups mapped yet.</p>
        ) : (
          <ul className="mt-3 divide-y divide-[#dddddd] rounded-md border border-[#dddddd]" data-ldap-maps>
            {status.maps.map((m) => (
              <li key={m.id} className="flex items-center gap-3 px-3 py-2 text-[14px]" data-ldap-map={m.groupDn}>
                <div className="min-w-0 flex-1">
                  <p className="truncate font-mono text-[13px] text-[#1d1c1d]">{m.groupDn}</p>
                  <p className="text-[13px] text-[#616061]">
                    Joins as {m.role}
                    {m.channelIds.length > 0 && ` · ${m.channelIds.map((c) => `#${chName(c)}`).join(", ")}`}
                  </p>
                </div>
                <button
                  onClick={() => setEditing(m)}
                  className="rounded-md px-2 py-1 text-[13px] font-bold text-[#1264a3] hover:bg-[#f8f8f8]"
                >
                  Edit
                </button>
                <button
                  onClick={async () => {
                    if (!(await confirmRemove())) return;
                    removeMap({ workspaceId, id: m.id }).then(
                      () => toast.success("Mapping removed"),
                      (e) => toast.error(errText(e, "Couldn't remove"))
                    );
                  }}
                  className="rounded-md px-2 py-1 text-[13px] font-bold text-[#e01e5a] hover:bg-[#f8f8f8]"
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {status.runs.length > 1 && (
        <section className="rounded-lg border border-[#dddddd] p-5">
          <h2 className="text-[17px] font-bold text-[#1d1c1d]">Recent syncs</h2>
          <ul className="mt-2 space-y-1 text-[13px]" data-ldap-runs>
            {status.runs.map((r) => (
              <li key={r.id} className="text-[#1d1c1d]">
                <span className={r.ok ? "text-[#007a5a]" : "text-[#e01e5a]"}>{r.ok ? "✓" : "!"}</span>{" "}
                {new Date(r.startedAt).toLocaleString()} · {describe(r.summary)}
                {r.error && <span className="text-[#e01e5a]"> · {r.error}</span>}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function MapForm({
  workspaceId,
  initial,
  channels,
  onDone,
}: {
  workspaceId: Id<"workspaces">;
  initial: GroupMap | null;
  channels: { id: string; name: string; isPrivate: boolean }[];
  onDone: () => void;
}) {
  const save = useMutation(ldapSaveMap);
  const [groupDn, setGroupDn] = useState(initial?.groupDn ?? "");
  const [role, setRole] = useState<Role>(initial?.role ?? "member");
  const [picked, setPicked] = useState<string[]>(initial?.channelIds ?? []);
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<DirGroup[] | null>(null);
  const [searching, setSearching] = useState(false);

  const search = async () => {
    setSearching(true);
    try {
      setFound(await rpc<DirGroup[]>("ldap.searchGroups", { workspaceId, query }));
    } catch (e) {
      toast.error(errText(e, "Directory search failed"));
    } finally {
      setSearching(false);
    }
  };
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await save({ workspaceId, id: initial?.id, groupDn: groupDn.trim(), role, channelIds: picked });
      toast.success("Mapping saved. It applies on the next sync.");
      onDone();
    } catch (err) {
      toast.error(errText(err, "Couldn't save"));
    }
  };

  return (
    <form onSubmit={submit} className="mt-3 space-y-3 rounded-md border border-[#1264a3] bg-[#f8fbfd] p-4" data-ldap-map-form>
      <label className="block text-[13px] font-bold text-[#1d1c1d]">
        Directory group (distinguished name)
        <input
          aria-label="Group DN"
          value={groupDn}
          onChange={(e) => setGroupDn(e.target.value)}
          placeholder="cn=OpenPing-Users,ou=Groups,dc=company,dc=example"
          className={cn(field, "mt-1 block w-full font-mono text-[13px] font-normal")}
        />
      </label>
      <div className="flex gap-2">
        <input
          aria-label="Search directory groups"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void search();
            }
          }}
          placeholder="Find a group by name"
          className={cn(field, "w-64")}
        />
        <button
          type="button"
          onClick={() => void search()}
          disabled={searching}
          className="h-9 rounded-md border border-[#868686] px-3 text-[14px] font-bold text-[#1d1c1d] hover:bg-white disabled:opacity-50"
        >
          {searching ? "Searching…" : "Search directory"}
        </button>
      </div>
      {found && (
        <ul className="max-h-48 overflow-y-auto rounded-md border border-[#dddddd] bg-white text-[13px]" data-ldap-groups>
          {found.length === 0 && <li className="px-3 py-2 text-[#616061]">No groups found</li>}
          {found.map((g) => (
            <li key={g.dn}>
              <button
                type="button"
                onClick={() => {
                  setGroupDn(g.dn);
                  setFound(null);
                }}
                className="block w-full px-3 py-1.5 text-left hover:bg-[#f8f8f8]"
              >
                <span className="font-bold text-[#1d1c1d]">{g.name ?? g.dn}</span>
                {g.description && <span className="text-[#616061]"> · {g.description}</span>}
                <span className="block truncate font-mono text-[12px] text-[#616061]">{g.dn}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <label className="block text-[13px] font-bold text-[#1d1c1d]">
        Joins the workspace as
        <select
          aria-label="Role"
          value={role}
          onChange={(e) => setRole(e.target.value as Role)}
          className={cn(field, "mt-1 block w-48 font-normal")}
        >
          <option value="member">Member</option>
          <option value="guest">Guest</option>
          <option value="admin">Admin</option>
        </select>
      </label>
      <fieldset>
        <legend className="text-[13px] font-bold text-[#1d1c1d]">And these channels</legend>
        <div className="mt-1 grid grid-cols-2 gap-1 text-[14px] text-[#1d1c1d]">
          {channels.map((c) => (
            <label key={c.id} className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={picked.includes(c.id)}
                onChange={(e) => setPicked((p) => (e.target.checked ? [...p, c.id] : p.filter((x) => x !== c.id)))}
              />
              {c.isPrivate ? "🔒 " : "#"}
              {c.name}
            </label>
          ))}
        </div>
      </fieldset>
      <div className="flex gap-2">
        <button
          disabled={!groupDn.trim()}
          className="h-9 rounded-md bg-[#007a5a] px-4 text-[14px] font-bold text-white hover:bg-[#148567] disabled:opacity-50"
        >
          Save mapping
        </button>
        <button
          type="button"
          onClick={onDone}
          className="h-9 rounded-md border border-[#868686] px-4 text-[14px] font-bold text-[#1d1c1d] hover:bg-white"
        >
          Cancel
        </button>
      </div>
    </form>
  );
}

const code = "rounded bg-[#f8f8f8] px-1 font-mono text-[12.5px] dark:bg-white/10";

const AD_ENV = `LDAP_URL=ldaps://dc1.acmecorp.local:636
LDAP_BIND_DN=CN=svc-openping,OU=Service Accounts,DC=acmecorp,DC=local
LDAP_BIND_PASSWORD_FILE=/run/secrets/ldap_bind_password
LDAP_CA_FILE=/etc/ssl/acmecorp-ca.pem
LDAP_BASE_DN=DC=acmecorp,DC=local
LDAP_USER_FILTER=(&(objectCategory=person)(objectClass=user))
LDAP_GROUP_FILTER=(objectClass=group)
LDAP_ATTR_DISABLED=userAccountControl
LDAP_SYNC_INTERVAL_MINS=60`;

/** Shown while directory sync isn't configured: what it does and how IT turns it on. */
function SetupGuide() {
  return (
    <div className="max-w-[820px] space-y-4 px-5 py-4" data-admin-directory>
      <section className="rounded-lg border border-[#dddddd] p-5 dark:border-white/15">
        <h2 className="text-[17px] font-bold text-[#1d1c1d]">Directory sync isn&apos;t connected yet</h2>
        <p className="mt-1 text-[14px] text-[#616061]">
          Connect OpenPing to Active Directory and AD groups decide who is in the workspace and in which channels. Nobody
          has to be invited by hand, and people who leave the company lose access automatically.
        </p>
        <ul className="mt-3 list-disc space-y-1 pl-5 text-[14px] text-[#1d1c1d]">
          <li>
            <b>New employee</b> added to an AD group (e.g. <span className={code}>OpenPing-Credit</span>) → gets an
            account and joins the mapped channels (#finance ...) on the next sync; they sign in with SSO.
          </li>
          <li>
            <b>Moves department</b> → removed from the old group&apos;s channels, added to the new ones.
          </li>
          <li>
            <b>Account disabled in AD</b> → deactivated in OpenPing and signed out everywhere. People on legal hold
            are never removed.
          </li>
          <li>Every change is written to the audit log; a run that would remove too many people stops by itself.</li>
        </ul>
      </section>

      <section className="rounded-lg border border-[#dddddd] p-5 dark:border-white/15">
        <h3 className="text-[15px] font-bold text-[#1d1c1d]">How to turn it on (IT / server administrator)</h3>
        <ol className="mt-2 list-decimal space-y-2 pl-5 text-[14px] text-[#1d1c1d]">
          <li>
            In AD create a <b>read-only service account</b> (e.g. <span className={code}>svc-openping</span>) that can
            read users and groups. No write rights are needed.
          </li>
          <li>
            Add these settings to the server&apos;s <span className={code}>.env</span> (use <b>ldaps://</b> with the
            company&apos;s CA certificate; keep the password in a secret file):
            <pre className="mt-2 overflow-x-auto rounded-md bg-[#1d1c1d] p-3 text-[12px] leading-relaxed text-[#e8e8e8]">
              {AD_ENV}
            </pre>
          </li>
          <li>Restart the OpenPing server. This page then shows the connection status.</li>
          <li>
            Here, click <b>Add group mapping</b>: pick an AD group, the role its people get (member / guest) and the
            channels they join. Then <b>Sync now</b> — after that it runs by itself every hour.
          </li>
          <li>
            For sign-in, connect the same AD through SSO (Entra ID / ADFS via OIDC or SAML) so people use their
            Windows password.
          </li>
        </ol>
      </section>
    </div>
  );
}
