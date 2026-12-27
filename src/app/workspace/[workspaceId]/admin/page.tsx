"use client";

// Admin console (Slack: "Manage members" + Enterprise "Audit logs"), admins only.

import { useMemo, useState } from "react";
import { toast } from "sonner";
import { useQueryState } from "nuqs";
import {
  Archive,
  ChevronDown,
  ChevronRight,
  Download,
  FolderSync,
  History,
  KeyRound,
  Lock,
  Megaphone,
  Network,
  ScrollText,
  Search,
  ShieldAlert,
  Tag,
  Users,
  Webhook,
  type LucideIcon,
} from "lucide-react";

import { PageShell } from "@/components/feed/page-shell";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { api, type AuditEntry } from "@/lib/backend/api";
import { useMutation, useQuery } from "@/lib/backend/react";
import { rpc } from "@/lib/backend/remote";
import type { Id } from "@/lib/backend/types";
import { useConfirm } from "@/hooks/use-confirm";
import { useWorkspaceId } from "@/hooks/use-workspace-id";
import { useGetMembers } from "@/features/members/api/use-get-members";
import { useCurrentMember } from "@/features/members/api/use-current-member";
import { cn } from "@/lib/utils";
import { ClassificationAdmin } from "@/features/channels/components/classification";
import { useGetChannels } from "@/features/channels/api/use-get-channels";
import { DirectorySyncAdmin } from "@/features/directory-sync/directory-sync-admin";
import { ComplianceExport } from "@/features/compliance/compliance-export";
import { ADMIN_PERMISSIONS, usePermissions, type Permission } from "@/features/governance/api";
import { RolesAdmin } from "@/features/governance/roles-admin";
import { BannerAdmin, TermsAdmin } from "@/features/governance/policy-admin";
import { FederationAdmin } from "@/features/federation/components/federation-admin";
import { HuddlesSection } from "./huddles-section";
import { useResetPassword } from "./reset-password";

type Tab = "members" | "security" | "classification" | "retention" | "apps" | "export" | "audit" | "roles" | "terms" | "banner" | "federation" | "directory";

/** Which permissions show each tab (tabs not listed: Workspace Admins only). */
const TAB_PERMS: Partial<Record<string, Permission[]>> = {
  members: ["manage_members", "manage_security"],
  security: ["manage_security"],
  classification: ["manage_classifications"],
  retention: ["manage_retention", "manage_legal_hold"],
  apps: ["manage_integrations"],
  export: ["export_data"],
  audit: ["view_audit_log"],
  roles: ["manage_roles", "manage_members"],
  terms: ["manage_terms", "view_audit_log"],
  banner: ["manage_announcements"],
  federation: ["manage_federation"],
  directory: ["manage_members"],
};

type Section = { key: Tab; label: string; icon: LucideIcon; blurb: string };

/** Left-hand navigation, grouped like Slack's / Mattermost's admin consoles. */
const GROUPS: { title: string; items: Section[] }[] = [
  {
    title: "People",
    items: [
      { key: "members", label: "Members", icon: Users, blurb: "Everyone in the workspace, their roles, and account status." },
      { key: "roles", label: "Roles & permissions", icon: KeyRound, blurb: "Delegate admin work with custom roles; nobody can grant more than they hold." },
      { key: "directory", label: "Directory sync", icon: FolderSync, blurb: "Keep members and channels in step with Active Directory / LDAP groups." },
    ],
  },
  {
    title: "Security",
    items: [
      { key: "security", label: "Authentication", icon: Lock, blurb: "Two-factor authentication, session length, sign-out, the IP allowlist and huddles." },
      { key: "classification", label: "Classification", icon: Tag, blurb: "Labels like Internal or Confidential shown as a banner on channels." },
      { key: "terms", label: "Terms of service", icon: ScrollText, blurb: "Terms everyone must accept before using the workspace." },
    ],
  },
  {
    title: "Compliance",
    items: [
      { key: "retention", label: "Retention & legal hold", icon: Archive, blurb: "How long messages are kept, and people whose history must be preserved." },
      { key: "export", label: "Data export", icon: Download, blurb: "Full workspace exports and scheduled compliance exports (Actiance, Global Relay, CSV)." },
      { key: "audit", label: "Audit log", icon: History, blurb: "Every security-relevant action, who did it, and from where." },
    ],
  },
  {
    title: "Integrations",
    items: [
      { key: "apps", label: "Webhooks", icon: Webhook, blurb: "Let other systems post messages into channels." },
      { key: "federation", label: "Shared channels", icon: Network, blurb: "Share channels with other organizations' OpenPing servers." },
    ],
  },
  {
    title: "Communication",
    items: [{ key: "banner", label: "Announcement banner", icon: Megaphone, blurb: "A message shown at the top of the app for everyone." }],
  },
];
const ALL = GROUPS.flatMap((g) => g.items);

export default function AdminPage() {
  const workspaceId = useWorkspaceId();
  const { data: me } = useCurrentMember({ workspaceId });
  const perms = usePermissions(workspaceId);
  // ?tab= keeps the open section on reload and makes it linkable
  const [picked, setTab] = useQueryState("tab");
  const allowed = (k: string) => (TAB_PERMS[k] ? perms.canAny(TAB_PERMS[k]!) : me?.role === "admin");

  if (me === undefined) return <PageShell title="Admin console">{null}</PageShell>;
  if (!me || !perms.canAny(ADMIN_PERMISSIONS)) {
    return (
      <PageShell title="Admin console">
        <div className="flex flex-col items-center gap-2 pt-24 text-center">
          <ShieldAlert className="size-8 text-[#616061]" />
          <p className="font-bold text-[#1d1c1d]">Only workspace admins can open the admin console</p>
          <p className="text-[14px] text-[#616061]">You don&apos;t have any admin permissions in this workspace.</p>
        </div>
      </PageShell>
    );
  }
  // the picked section, or the first one this person may open
  const visible = GROUPS.map((g) => ({ ...g, items: g.items.filter((i) => allowed(i.key)) })).filter((g) => g.items.length);
  const current = ALL.find((i) => i.key === picked && allowed(i.key)) ?? visible[0]?.items[0] ?? ALL.find((i) => i.key === "audit")!;
  const tab = current.key;

  return (
    <PageShell title="Admin console">
      <div className="flex h-full min-h-0 flex-col md:flex-row">
        <nav
          aria-label="Admin sections"
          className="flex shrink-0 gap-1 overflow-x-auto border-b px-3 py-2 md:w-60 md:flex-col md:gap-0 md:overflow-y-auto md:border-b-0 md:border-r md:py-4"
        >
          {visible.map((g) => (
            <div key={g.title} className="contents md:mb-4 md:block">
              <p lang="en" className="hidden px-3 pb-1 text-[11px] font-bold uppercase tracking-wide text-[#616061] md:block">{g.title}</p>
              {g.items.map(({ key, label, icon: Icon }) => (
                <button
                  key={key}
                  onClick={() => void setTab(key)}
                  aria-current={tab === key ? "page" : undefined}
                  className={cn(
                    "flex shrink-0 items-center gap-2.5 whitespace-nowrap rounded-md px-3 py-1.5 text-left text-[14px] md:w-full",
                    tab === key
                      ? "bg-[#1164a3] font-bold text-white"
                      : "text-[#1d1c1d] hover:bg-[#f8f8f8] dark:hover:bg-white/10"
                  )}
                >
                  <Icon className="size-4 shrink-0" />
                  {label}
                </button>
              ))}
            </div>
          ))}
        </nav>
        <section className="min-h-0 min-w-0 flex-1 overflow-y-auto messages-scrollbar">
          <header className="px-5 pb-1 pt-5 md:px-8">
            <h2 className="text-[22px] font-bold text-[#1d1c1d]">{current.label}</h2>
            <p className="mt-0.5 text-[14px] text-[#616061]">{current.blurb}</p>
          </header>
          <div className="md:px-3">
            {tab === "members" ? (
              <MembersTab workspaceId={workspaceId} myId={me._id} />
            ) : tab === "security" ? (
              <SecurityTab workspaceId={workspaceId} />
            ) : tab === "classification" ? (
              <ClassificationAdmin workspaceId={workspaceId} />
            ) : tab === "retention" ? (
              <RetentionTab workspaceId={workspaceId} />
            ) : tab === "apps" ? (
              <AppsTab workspaceId={workspaceId} />
            ) : tab === "federation" ? (
              <FederationAdmin workspaceId={workspaceId} />
            ) : tab === "directory" ? (
              <DirectorySyncAdmin workspaceId={workspaceId} />
            ) : tab === "export" ? (
              <>
                <ExportTab workspaceId={workspaceId} />
                <ComplianceExport workspaceId={workspaceId} />
              </>
            ) : tab === "roles" ? (
              <RolesAdmin workspaceId={workspaceId} />
            ) : tab === "terms" ? (
              <TermsAdmin workspaceId={workspaceId} />
            ) : tab === "banner" ? (
              <BannerAdmin workspaceId={workspaceId} />
            ) : (
              <AuditTab workspaceId={workspaceId} />
            )}
          </div>
        </section>
      </div>
    </PageShell>
  );
}

// ---- members -------------------------------------------------------------------

function MembersTab({ workspaceId, myId }: { workspaceId: Id<"workspaces">; myId: string }) {
  const { data } = useGetMembers({ workspaceId });
  const update = useMutation(api.members.update);
  const remove = useMutation(api.members.remove);
  const signOutMember = useMutation(api.admin.signOutMember);
  const { resetPassword, dialogs } = useResetPassword(workspaceId);
  const amAdmin = data?.some((m) => m._id === myId && m.role === "admin");
  const { can } = usePermissions(workspaceId);
  const [q, setQ] = useState("");
  const [ConfirmDialog, confirm] = useConfirm("Remove from workspace?", "They lose access to all channels and conversations here.");
  const rows = (data ?? []).filter((m) => `${m.user.name} ${m.user.email}`.toLowerCase().includes(q.toLowerCase()));
  const admins = (data ?? []).filter((m) => m.role === "admin").length;

  const setRole = async (id: Id<"members">, role: "admin" | "member" | "guest") => {
    try {
      await update({ id, role });
      toast.success(role === "admin" ? "Now a Workspace Admin" : role === "guest" ? "Now a guest" : "Now a regular member");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn't change the role");
    }
  };
  const onRemove = async (id: Id<"members">) => {
    if (!(await confirm())) return;
    try {
      await remove({ id });
      toast.success("Removed from the workspace");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn't remove");
    }
  };

  return (
    <div className="px-5 py-3">
      <ConfirmDialog />
      {dialogs}
      <div className="mb-3 flex items-center gap-3">
        <SearchBox value={q} onChange={setQ} placeholder="Search by name or email" />
        <span className="ml-auto text-sm text-[#616061]">
          {data?.length ?? 0} members · {admins} {admins === 1 ? "admin" : "admins"}
        </span>
      </div>
      <table className="w-full text-[14px]" data-admin-members>
        <thead>
          <tr className="border-b border-[#dddddd] text-left text-[13px] text-[#616061]">
            <th className="py-2 font-bold">Name</th>
            <th className="py-2 font-bold">Email</th>
            <th className="py-2 font-bold">Account type</th>
            <th className="w-40 py-2" />
          </tr>
        </thead>
        <tbody>
          {rows.map((m) => {
            const isMe = m._id === myId;
            return (
              <tr key={m._id} className="border-b border-[#dddddd] hover:bg-[#f8f8f8]" data-admin-member={m.user.email}>
                <td className="py-2">
                  <div className="flex items-center gap-2">
                    <Avatar className="size-7 rounded-md">
                      <AvatarImage src={m.user.image} />
                      <AvatarFallback className="rounded-md text-xs">{m.user.name?.charAt(0).toUpperCase()}</AvatarFallback>
                    </Avatar>
                    <span className="font-bold text-[#1d1c1d]">{m.user.name}</span>
                    {isMe && <span className="text-xs text-[#616061]">(you)</span>}
                  </div>
                </td>
                <td className="py-2 text-[#616061]">{m.user.email}</td>
                <td className="py-2">
                  <select
                    aria-label={`Account type of ${m.user.name}`}
                    value={m.role}
                    disabled={isMe || !can("manage_members")}
                    onChange={(e) => void setRole(m._id, e.target.value as "admin" | "member" | "guest")}
                    className="h-8 rounded-md border border-[#868686] bg-white px-2 text-[14px] text-[#1d1c1d] disabled:opacity-60"
                  >
                    <option value="member">Member</option>
                    <option value="guest">Guest</option>
                    <option value="admin">Workspace Admin</option>
                  </select>
                </td>
                <td className="whitespace-nowrap py-2 text-right">
                  {!isMe && amAdmin && (
                    <button
                      onClick={() => void resetPassword(m)}
                      aria-label={`Reset password of ${m.user.name}`}
                      className="rounded-md px-2 py-1 text-[13px] font-bold text-[#1264a3] hover:bg-[#f8f8f8]"
                    >
                      Reset password
                    </button>
                  )}
                  {!isMe && can("manage_security") && (
                    <button
                      onClick={() =>
                        signOutMember({ workspaceId, memberId: m._id }).then(
                          () => toast.success(`${m.user.name} was signed out everywhere`),
                          (e) => toast.error(e instanceof Error ? e.message : "Couldn't sign them out")
                        )
                      }
                      aria-label={`Sign out ${m.user.name}`}
                      className="rounded-md px-2 py-1 text-[13px] font-bold text-[#1264a3] hover:bg-[#f8f8f8]"
                    >
                      Sign out
                    </button>
                  )}
                  {!isMe && m.role !== "admin" && can("manage_members") && (
                    <button
                      onClick={() => void onRemove(m._id)}
                      className="rounded-md px-2 py-1 text-[13px] font-bold text-[#e01e5a] hover:bg-[#e01e5a]/10"
                    >
                      Remove
                    </button>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

// ---- security ------------------------------------------------------------------

const SESSION_OPTIONS = [
  ["", "12 hours (default)"],
  ["1", "1 hour"],
  ["4", "4 hours"],
  ["8", "8 hours"],
] as const;

function SessionsSection({ workspaceId }: { workspaceId: Id<"workspaces"> }) {
  const pol = useQuery(api.admin.sessionPolicy, { workspaceId });
  const save = useMutation(api.admin.setSessionPolicy);
  const [ips, setIps] = useState<string | null>(null);
  if (!pol) return null;
  const text = ips ?? pol.ipAllowlist.join("\n");
  const list = (t: string) => t.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
  const submit = async (next: { sessionHours: number | null; ipAllowlist: string[] }) => {
    try {
      await save({ workspaceId, ...next });
      toast.success("Session settings saved");
      setIps(null);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn't save");
    }
  };
  return (
    <section className="mt-4 rounded-lg border border-[#dddddd] p-5" data-admin-sessions>
      <h2 className="text-[17px] font-bold text-[#1d1c1d]">Sessions</h2>
      <label className="mt-3 block text-[14px] font-bold text-[#1d1c1d]">
        Sign people out after
        <select
          aria-label="Session length"
          value={pol.sessionHours ?? ""}
          onChange={(e) => void submit({ sessionHours: e.target.value ? Number(e.target.value) : null, ipAllowlist: pol.ipAllowlist })}
          className="mt-1 block h-9 w-64 rounded-md border border-[#868686] bg-white px-2 font-normal text-[#1d1c1d]"
        >
          {SESSION_OPTIONS.map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
          {pol.sessionHours && !SESSION_OPTIONS.some(([v]) => v === String(pol.sessionHours)) && (
            <option value={pol.sessionHours}>{pol.sessionHours} hours</option>
          )}
        </select>
      </label>
      <label className="mt-4 block text-[14px] font-bold text-[#1d1c1d]">
        Allowed IP addresses
        <span className="block text-[13px] font-normal text-[#616061]">
          One address or range per line (e.g. 10.0.0.0/8). Empty = from anywhere. Your address: {pol.yourIp ?? "unknown"}
        </span>
        <textarea
          aria-label="Allowed IP addresses"
          value={text}
          onChange={(e) => setIps(e.target.value)}
          rows={3}
          placeholder="10.0.0.0/8"
          className="mt-1 block w-full rounded-md border border-[#868686] bg-white px-3 py-2 font-mono text-[13px] font-normal text-[#1d1c1d] outline-none focus:border-[#1264a3]"
        />
      </label>
      {ips !== null && (
        <button
          onClick={() => void submit({ sessionHours: pol.sessionHours, ipAllowlist: list(text) })}
          className="mt-2 h-9 rounded-md bg-[#007a5a] px-4 text-[14px] font-bold text-white hover:bg-[#148567]"
        >
          Save addresses
        </button>
      )}
    </section>
  );
}

function SecurityTab({ workspaceId }: { workspaceId: Id<"workspaces"> }) {
  const sec = useQuery(api.admin.security, { workspaceId });
  const setRequire = useMutation(api.admin.setRequireMfa);
  const [busy, setBusy] = useState(false);
  if (!sec) return null;
  const toggle = async () => {
    setBusy(true);
    try {
      await setRequire({ workspaceId, on: !sec.requireMfa });
      toast.success(sec.requireMfa ? "Two-factor authentication is now optional" : "Two-factor authentication is now required");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn't change the setting");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="max-w-[760px] px-5 py-4" data-admin-security>
      <section className="rounded-lg border border-[#dddddd] p-5">
        <div className="flex items-start gap-4">
          <div className="flex-1">
            <h2 className="text-[17px] font-bold text-[#1d1c1d]">Require two-factor authentication</h2>
            <p className="mt-1 text-[14px] text-[#616061]">
              Everyone must use an authenticator app code when they sign in. People who haven&apos;t set it up are asked to
              before they can use the workspace. Turn it on for your own account first.
            </p>
          </div>
          <button
            role="switch"
            aria-checked={sec.requireMfa}
            aria-label="Require two-factor authentication"
            disabled={busy}
            onClick={() => void toggle()}
            className={cn(
              "relative mt-1 h-6 w-11 shrink-0 rounded-full transition disabled:opacity-50",
              sec.requireMfa ? "bg-[#007a5a]" : "bg-[#868686]"
            )}
          >
            <span className={cn("absolute top-0.5 size-5 rounded-full bg-[#fff] transition-all", sec.requireMfa ? "left-[22px]" : "left-0.5")} />
          </button>
        </div>
        <div className="mt-4 border-t border-[#dddddd] pt-3">
          {sec.withoutMfa.length === 0 ? (
            <p className="text-[14px] font-bold text-[#007a5a]">Everyone has two-factor authentication on.</p>
          ) : (
            <>
              <p className="text-[14px] font-bold text-[#1d1c1d]">
                {sec.withoutMfa.length} {sec.withoutMfa.length === 1 ? "person hasn't" : "people haven't"} turned it on yet
              </p>
              <ul className="mt-2 space-y-1 text-[14px]" data-without-mfa>
                {sec.withoutMfa.map((p) => (
                  <li key={p.email} className="text-[#1d1c1d]">
                    {p.name} <span className="text-[#616061]">· {p.email}</span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      </section>
      <SessionsSection workspaceId={workspaceId} />
      <HuddlesSection workspaceId={workspaceId} />
    </div>
  );
}

// ---- data retention + legal holds ---------------------------------------------

const KEEP = [
  ["", "Keep everything"],
  ["30", "30 days"],
  ["90", "90 days"],
  ["180", "6 months"],
  ["365", "1 year"],
  ["730", "2 years"],
  ["1825", "5 years"],
  ["3650", "10 years"],
] as const;

function RetentionTab({ workspaceId }: { workspaceId: Id<"workspaces"> }) {
  const data = useQuery(api.admin.retention, { workspaceId });
  const setRetention = useMutation(api.admin.setRetention);
  const apply = useMutation(api.admin.applyRetention);
  const holdAdd = useMutation(api.admin.holdAdd);
  const holdRelease = useMutation(api.admin.holdRelease);
  const { data: members } = useGetMembers({ workspaceId });
  const { can } = usePermissions(workspaceId);
  const [who, setWho] = useState("");
  const [reason, setReason] = useState("");
  const [ConfirmApply, confirmApply] = useConfirm(
    "Delete old messages now?",
    "Messages older than the retention period are deleted for good (people on legal hold are kept). This also happens automatically every hour."
  );
  if (!data) return null;

  const err = (e: unknown, fallback: string) => toast.error(e instanceof Error && e.message ? e.message : fallback);
  const save = async (next: { retentionDays: number | null; dmRetentionDays: number | null }) => {
    try {
      await setRetention({ workspaceId, ...next });
      toast.success("Retention policy saved");
    } catch (e) {
      err(e, "Couldn't save the policy");
    }
  };
  const days = (v: string) => (v ? Number(v) : null);
  const label = (d: number | null) => (d ? KEEP.find(([v]) => v === String(d))?.[1] ?? `${d} days` : "Keep everything");
  const options = (cur: number | null) =>
    cur && !KEEP.some(([v]) => v === String(cur)) ? [...KEEP, [String(cur), `${cur} days`] as const] : KEEP;
  const held = new Set(data.holds.map((h) => h.memberId));

  return (
    <div className="max-w-[760px] space-y-4 px-5 py-4" data-admin-retention>
      <ConfirmApply />
      {can("manage_retention") && (
      <section className="rounded-lg border border-[#dddddd] p-5">
        <h2 className="text-[17px] font-bold text-[#1d1c1d]">Message retention</h2>
        <p className="mt-1 text-[14px] text-[#616061]">
          Older messages are deleted automatically (with their files&apos; links, reactions and threads). Anything written by people on
          legal hold is kept.
        </p>
        <div className="mt-4 grid grid-cols-2 gap-4">
          <label className="text-[14px] font-bold text-[#1d1c1d]">
            Channels
            <select
              aria-label="Channel message retention"
              value={data.retentionDays ?? ""}
              onChange={(e) => void save({ retentionDays: days(e.target.value), dmRetentionDays: data.dmRetentionDays })}
              className="mt-1 block h-9 w-full rounded-md border border-[#868686] bg-white px-2 font-normal text-[#1d1c1d]"
            >
              {options(data.retentionDays).map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </select>
          </label>
          <label className="text-[14px] font-bold text-[#1d1c1d]">
            Direct messages
            <select
              aria-label="Direct message retention"
              value={data.dmRetentionDays ?? ""}
              onChange={(e) => void save({ retentionDays: data.retentionDays, dmRetentionDays: days(e.target.value) })}
              className="mt-1 block h-9 w-full rounded-md border border-[#868686] bg-white px-2 font-normal text-[#1d1c1d]"
            >
              {options(data.dmRetentionDays).map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </select>
          </label>
        </div>
        {(data.retentionDays || data.dmRetentionDays) && (
          <div className="mt-4 flex items-center gap-3 border-t border-[#dddddd] pt-3 text-[14px] text-[#616061]">
            Channels: {label(data.retentionDays)} · DMs: {label(data.dmRetentionDays)}
            <button
              onClick={async () => {
                if (!(await confirmApply())) return;
                try {
                  const r = await apply({ workspaceId });
                  toast.success(r.deleted ? `Deleted ${r.deleted} old ${r.deleted === 1 ? "message" : "messages"}` : "Nothing to delete");
                } catch (e) {
                  err(e, "Couldn't apply the policy");
                }
              }}
              className="ml-auto h-8 rounded-md border border-[#868686] px-3 font-bold text-[#1d1c1d] hover:bg-[#f8f8f8]"
            >
              Apply now
            </button>
          </div>
        )}
      </section>
      )}

      {can("manage_legal_hold") && (
      <section className="rounded-lg border border-[#dddddd] p-5">
        <h2 className="text-[17px] font-bold text-[#1d1c1d]">Legal holds</h2>
        <p className="mt-1 text-[14px] text-[#616061]">
          Keep everything a person writes — including edited and deleted messages — regardless of retention, until the hold is
          released. People on hold can&apos;t be removed from the workspace.
        </p>
        <form
          className="mt-4 flex gap-2"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!who) return;
            try {
              await holdAdd({ workspaceId, memberId: who as Id<"members">, reason });
              toast.success("Legal hold placed");
              setWho("");
              setReason("");
            } catch (e) {
              err(e, "Couldn't place the hold");
            }
          }}
        >
          <select
            aria-label="Person to hold"
            value={who}
            onChange={(e) => setWho(e.target.value)}
            className="h-9 w-56 rounded-md border border-[#868686] bg-white px-2 text-[14px] text-[#1d1c1d]"
          >
            <option value="">Choose a person…</option>
            {(members ?? [])
              .filter((m) => !held.has(m._id))
              .map((m) => (
                <option key={m._id} value={m._id}>
                  {m.user.name}
                </option>
              ))}
          </select>
          <input
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Reason / matter reference"
            aria-label="Hold reason"
            className="h-9 min-w-0 flex-1 rounded-md border border-[#868686] bg-white px-3 text-[14px] text-[#1d1c1d] outline-none focus:border-[#1264a3]"
          />
          <button
            disabled={!who || !reason.trim()}
            className="h-9 rounded-md bg-[#007a5a] px-4 text-[14px] font-bold text-white hover:bg-[#148567] disabled:opacity-50"
          >
            Place hold
          </button>
        </form>
        {data.holds.length > 0 && (
          <ul className="mt-4 divide-y divide-[#dddddd] rounded-md border border-[#dddddd]" data-legal-holds>
            {data.holds.map((h) => (
              <li key={h.id} className="flex items-center gap-3 px-3 py-2 text-[14px]" data-legal-hold={h.email}>
                <div className="min-w-0 flex-1">
                  <span className="font-bold text-[#1d1c1d]">{h.name}</span>
                  <span className="text-[#616061]"> · {h.email}</span>
                  <p className="truncate text-[13px] text-[#616061]">
                    {h.reason} · since {new Date(h.createdAt).toLocaleDateString()}
                  </p>
                </div>
                <button
                  onClick={() => holdRelease({ workspaceId, id: h.id }).then(() => toast.success("Hold released"), (e) => err(e, "Couldn't release"))}
                  className="rounded-md px-2 py-1 text-[13px] font-bold text-[#1264a3] hover:bg-[#f8f8f8]"
                >
                  Release
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
      )}
    </div>
  );
}

// ---- compliance export ---------------------------------------------------------

// ---- apps: Slack "Incoming Webhooks" ------------------------------------------------

function AppsTab({ workspaceId }: { workspaceId: Id<"workspaces"> }) {
  const hooks = useQuery(api.webhooks.list, { workspaceId });
  const create = useMutation(api.webhooks.create);
  const remove = useMutation(api.webhooks.remove);
  const { data: channels } = useGetChannels({ workspaceId });
  const { data: members } = useGetMembers({ workspaceId });
  const active = (channels ?? []).filter((c) => !c.archivedAt);
  const [name, setName] = useState("");
  const [channelId, setChannelId] = useState("");
  const [created, setCreated] = useState<{ name: string; url: string } | null>(null);
  const [ConfirmRemove, confirmRemove] = useConfirm(
    "Remove this webhook?",
    "Anything still posting to its URL will start failing. Messages it already posted stay."
  );
  const chName = (id: string) => channels?.find((c) => c._id === id)?.name ?? "deleted-channel";
  const who = (id: string) => members?.find((m) => m._id === id)?.user.name ?? "Unknown";
  const field = "h-9 rounded-md border border-[#868686] bg-white px-2 text-[14px] text-[#1d1c1d]";

  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    const ch = channelId || active.find((c) => c.name === "general")?._id || active[0]?._id;
    if (!ch || !name.trim()) return;
    try {
      const r = await create({ workspaceId, channelId: ch as Id<"channels">, name: name.trim() });
      setCreated({ name: name.trim(), url: `${window.location.origin}${r.path}` });
      setName("");
    } catch (err) {
      toast.error(err instanceof Error && err.message ? err.message : "Couldn't create the webhook");
    }
  };
  const copy = (url: string) =>
    navigator.clipboard.writeText(url).then(() => toast.success("Webhook URL copied")).catch(() => toast.error("Couldn't copy"));
  const example = created
    ? `curl -X POST -H "Content-Type: application/json" \\\n  -d '{"text":"Deploy *finished* :white_check_mark:"}' \\\n  ${created.url}`
    : "";

  return (
    <div className="max-w-[760px] space-y-4 px-5 py-4" data-admin-apps>
      <ConfirmRemove />
      <section className="rounded-lg border border-[#dddddd] p-5">
        <h2 className="text-[17px] font-bold text-[#1d1c1d]">Incoming webhooks</h2>
        <p className="mt-1 text-[14px] text-[#616061]">
          Let other systems (monitoring, CI, backend alerts) post messages into a channel. Send a JSON body like{" "}
          <code className="rounded bg-[#f8f8f8] px-1">{`{"text": "…"}`}</code> — Slack formatting (*bold*, _italic_, `code`, &lt;url|text&gt;) works.
        </p>
        <form onSubmit={add} className="mt-4 flex flex-wrap items-end gap-2">
          <label className="text-[13px] font-bold text-[#1d1c1d]">
            App name
            <input
              aria-label="App name"
              value={name}
              maxLength={80}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Monitoring"
              className={cn(field, "mt-1 block w-56 font-normal")}
            />
          </label>
          <label className="text-[13px] font-bold text-[#1d1c1d]">
            Posts to
            <select
              aria-label="Posts to channel"
              value={channelId}
              onChange={(e) => setChannelId(e.target.value)}
              className={cn(field, "mt-1 block w-56 font-normal")}
            >
              <option value="">#general</option>
              {active
                .filter((c) => c.name !== "general")
                .map((c) => (
                  <option key={c._id} value={c._id}>
                    {c.isPrivate ? "🔒 " : "#"}
                    {c.name}
                  </option>
                ))}
            </select>
          </label>
          <button
            disabled={!name.trim()}
            className="h-9 rounded-md bg-[#007a5a] px-4 text-[14px] font-bold text-white hover:bg-[#148567] disabled:bg-[#dddddd] disabled:text-[#868686]"
          >
            Add webhook
          </button>
        </form>
        {created && (
          <div className="mt-4 rounded-lg border border-[#1264a3] bg-[#e8f5fa] p-4" data-webhook-created>
            <p className="text-[14px] font-bold text-[#1d1c1d]">Webhook URL for {created.name}</p>
            <p className="mt-0.5 text-[13px] text-[#616061]">
              Copy it now — for security it won&apos;t be shown again. Anyone with this URL can post to the channel.
            </p>
            <div className="mt-2 flex gap-2">
              <input readOnly aria-label="Webhook URL" value={created.url} className={cn(field, "flex-1 font-mono text-[12px]")} />
              <button
                type="button"
                onClick={() => copy(created.url)}
                className="h-9 rounded-md border border-[#868686] bg-white px-3 text-[14px] font-bold hover:bg-[#f8f8f8]"
              >
                Copy
              </button>
            </div>
            <pre className="mt-2 overflow-x-auto rounded bg-[#1d1c1d] p-2 text-[12px] text-white">{example}</pre>
          </div>
        )}
      </section>
      <section className="overflow-hidden rounded-lg border border-[#dddddd]">
        {(hooks ?? []).length === 0 ? (
          <p className="p-5 text-[14px] text-[#616061]">No webhooks yet.</p>
        ) : (
          (hooks ?? []).map((h) => (
            <div key={h._id} className="flex items-center gap-3 border-b px-5 py-3 last:border-b-0" data-webhook-row>
              <span className="flex size-9 items-center justify-center rounded-md bg-[#e8f5fa] text-[13px] font-black text-[#1264a3]">
                {h.name.charAt(0).toUpperCase()}
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-[15px] font-bold text-[#1d1c1d]">
                  {h.name} <span className="font-normal text-[#616061]">→ #{chName(h.channelId)}</span>
                </p>
                <p className="text-[13px] text-[#616061]">
                  Added by {who(h.createdBy)} · {h.lastUsedAt ? `last used ${new Date(h.lastUsedAt).toLocaleString()}` : "never used"}
                </p>
              </div>
              <button
                onClick={async () => {
                  if (!(await confirmRemove())) return;
                  remove({ id: h._id }).catch(() => toast.error("Couldn't remove"));
                }}
                className="h-8 rounded-md border px-3 text-[13px] font-bold text-[#e01e5a] hover:bg-[#f8f8f8]"
              >
                Remove
              </button>
            </div>
          ))
        )}
      </section>
    </div>
  );
}

function ExportTab({ workspaceId }: { workspaceId: Id<"workspaces"> }) {
  // dates in local time (toISOString would be the UTC day)
  const day = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const [from, setFrom] = useState(() => {
    const d = new Date();
    d.setDate(d.getDate() - 30);
    return day(d);
  });
  const [to, setTo] = useState(() => day(new Date()));
  const [format, setFormat] = useState<"json" | "csv">("csv");
  const href = () => {
    const p = new URLSearchParams({ workspaceId, format });
    if (from) p.set("from", String(new Date(`${from}T00:00:00`).getTime()));
    if (to) p.set("to", String(new Date(`${to}T00:00:00`).getTime() + 86400000));
    return `/api/admin/export?${p}`;
  };
  const field = "mt-1 block h-9 w-full rounded-md border border-[#868686] bg-white px-2 font-normal text-[#1d1c1d]";
  return (
    <div className="max-w-[760px] px-5 py-4" data-admin-export>
      <section className="rounded-lg border border-[#dddddd] p-5">
        <h2 className="text-[17px] font-bold text-[#1d1c1d]">Export messages</h2>
        <p className="mt-1 text-[14px] text-[#616061]">
          Every message in the date range — public and private channels, direct messages and threads — with who wrote it and
          when, plus edit history and deleted messages kept for compliance. Each export is recorded in the audit log.
        </p>
        <div className="mt-4 grid grid-cols-3 gap-4 text-[14px] font-bold text-[#1d1c1d]">
          <label>
            From
            <input type="date" aria-label="Export from" value={from} max={to} onChange={(e) => setFrom(e.target.value)} className={field} />
          </label>
          <label>
            To
            <input type="date" aria-label="Export to" value={to} min={from} onChange={(e) => setTo(e.target.value)} className={field} />
          </label>
          <label>
            Format
            <select aria-label="Export format" value={format} onChange={(e) => setFormat(e.target.value as "json" | "csv")} className={field}>
              <option value="csv">CSV (Excel)</option>
              <option value="json">JSON</option>
            </select>
          </label>
        </div>
        <a
          href={href()}
          download
          className="mt-4 inline-flex h-9 items-center gap-1.5 rounded-md bg-[#007a5a] px-4 text-[14px] font-bold text-white hover:bg-[#148567]"
        >
          <Download className="size-4" /> Export
        </a>
      </section>
    </div>
  );
}

// ---- audit log -----------------------------------------------------------------

const LABELS: Record<string, string> = {
  "auth.signin": "Signed in",
  "auth.signin_failed": "Failed sign-in attempt",
  "auth.signout": "Signed out",
  "auth.signup": "Created an account",
  "files.upload": "Uploaded a file",
  "messages.create": "Sent a message",
  "messages.update": "Edited a message",
  "messages.remove": "Deleted a message",
  "channels.create": "Created a channel",
  "channels.update": "Changed a channel",
  "channels.remove": "Deleted a channel",
  "channels.archive": "Archived / unarchived a channel",
  "channels.setPrivate": "Changed a channel's privacy",
  "channels.setPosting": "Changed who can post in a channel",
  "channels.join": "Joined a channel",
  "channels.leave": "Left a channel",
  "channels.addMembers": "Added people to a channel",
  "channels.removeMember": "Removed someone from a channel",
  "members.update": "Changed an account type",
  "members.remove": "Removed a member",
  "members.updateProfile": "Updated their profile",
  "workspaces.create": "Created the workspace",
  "workspaces.update": "Renamed the workspace",
  "workspaces.join": "Joined the workspace",
  "invites.create": "Invited someone by email",
  "invites.revoke": "Revoked an invitation",
  "invites.accept": "Accepted an invitation",
  "emoji.add": "Added a custom emoji",
  "emoji.remove": "Removed a custom emoji",
  "groups.create": "Created a user group",
  "groups.update": "Changed a user group",
  "groups.remove": "Deleted a user group",
  "pins.toggle": "Pinned / unpinned a message",
  "huddles.join": "Joined a huddle",
  "huddles.leave": "Left a huddle",
  "auth.mfa_enabled": "Turned on two-factor authentication",
  "auth.mfa_disabled": "Turned off two-factor authentication",
  "auth.mfa_failed": "Entered a wrong 2FA code",
  "auth.mfa_locked": "2FA locked after too many wrong codes",
  "auth.mfa_recovery_used": "Signed in with a recovery code",
  "auth.mfa_recovery_regenerated": "Got new recovery codes",
  "admin.setRequireMfa": "Changed the 2FA requirement",
  "admin.setRetention": "Changed the retention policy",
  "admin.applyRetention": "Applied the retention policy",
  "admin.holdAdd": "Placed a legal hold",
  "admin.holdRelease": "Released a legal hold",
  "admin.export": "Exported messages",
  "compliance.run": "Started a compliance export",
  "compliance.export_done": "Compliance export finished",
  "compliance.export_failed": "Compliance export failed",
  "compliance.download": "Downloaded a compliance export",
  "huddles.end": "Ended a huddle for everyone",
  "admin.setHuddles": "Changed what huddles allow",
  "huddles.record_start": "Started recording a huddle",
  "huddles.record_stop": "Stopped recording a huddle",
  "huddles.recording_saved": "Huddle recording saved",
  "huddles.recording_failed": "Huddle recording failed",
  "admin.setHuddleRecording": "Changed the huddle recording policy",
  "admin.setSessionPolicy": "Changed session settings",
  "admin.signOutMember": "Signed someone out everywhere",
  "admin.resetPassword": "Reset someone's password",
  "auth.password_changed": "Chose a new password",
  "auth.signout_others": "Signed out of all other sessions",
  "admin.classificationSave": "Saved a classification label",
  "admin.classificationRemove": "Deleted a classification label",
  "admin.classificationDefault": "Changed the default classification",
  "channels.setClassification": "Changed a channel's classification",
  "retention.applied": "Retention deleted old messages",
  "workspaces.remove": "Deleted the workspace",
  "workspaces.newJoinCode": "Reset the join code",
  "conversations.createOrGet": "Opened a direct message",
  "reactions.toggle": "Reacted to a message",
  "saved.toggle": "Saved / unsaved a message",
  "members.setStatus": "Changed their status",
  "members.setAway": "Changed their availability",
  "users.setTimezone": "Changed their time zone",
  "dnd.set": "Paused / resumed notifications",
  "dnd.setSchedule": "Changed their notification schedule",
  "bookmarks.add": "Added a channel bookmark",
  "bookmarks.update": "Edited a channel bookmark",
  "bookmarks.remove": "Removed a channel bookmark",
  "scheduled.create": "Scheduled a message",
  "scheduled.remove": "Deleted a scheduled message",
  "scheduled.sendNow": "Sent a scheduled message now",
  "scheduled.reschedule": "Rescheduled a message",
  "reminders.create": "Set a reminder",
  "reminders.remove": "Deleted a reminder",
  "reminders.complete": "Completed a reminder",
  "reminders.snooze": "Snoozed a reminder",
  "unread.markUnread": "Marked a message unread",
  "links.unfurl": "Previewed a link",
};
const label = (a: string) => LABELS[a] ?? a;

const CATEGORIES = [
  ["", "All activity"],
  ["auth.", "Sign-ins"],
  ["messages.", "Messages"],
  ["channels.", "Channels"],
  ["members.", "Members"],
  ["files.", "Files"],
  ["invites.", "Invitations"],
] as const;

function AuditTab({ workspaceId }: { workspaceId: Id<"workspaces"> }) {
  const [q, setQ] = useState("");
  const [cat, setCat] = useState("");
  const search = (q.trim() || cat) || undefined;
  const first = useQuery(api.admin.auditLog, { workspaceId, q: search });
  const [older, setOlder] = useState<{ key: string; items: AuditEntry[]; next: number | null }>({ key: "", items: [], next: null });
  const [open, setOpen] = useState<number | null>(null);
  const key = search ?? "";
  const extra = older.key === key ? older : { key, items: [], next: null };
  const items = useMemo(() => [...(first?.items ?? []), ...extra.items], [first, extra.items]);
  const next = extra.items.length ? extra.next : (first?.next ?? null);

  const loadMore = async () => {
    if (next == null) return;
    const r = await rpc<{ items: AuditEntry[]; next: number | null }>("admin.auditLog", { workspaceId, q: search, before: next });
    setOlder({ key, items: [...extra.items, ...r.items], next: r.next });
  };

  const exportCsv = () => {
    const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const lines = [
      ["Time", "User", "Email", "Action", "IP", "Details"].join(","),
      ...items.map((e) =>
        [new Date(e.at).toISOString(), e.name, e.email, e.action, e.ip, JSON.stringify(e.details)].map(esc).join(",")
      ),
    ];
    const url = URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/csv" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `audit-log-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="px-5 py-3" data-admin-audit>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <SearchBox value={q} onChange={setQ} placeholder="Search by person, email, action or IP" />
        <select
          aria-label="Activity type"
          value={cat}
          onChange={(e) => setCat(e.target.value)}
          className="h-9 rounded-md border border-[#868686] bg-white px-2 text-[14px] text-[#1d1c1d]"
        >
          {CATEGORIES.map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </select>
        <button
          onClick={exportCsv}
          disabled={!items.length}
          className="ml-auto flex h-9 items-center gap-1.5 rounded-md border border-[#868686] px-3 text-[14px] font-bold text-[#1d1c1d] hover:bg-[#f8f8f8] disabled:opacity-50"
        >
          <Download className="size-4" /> Export CSV
        </button>
      </div>
      <table className="w-full table-fixed text-[14px]">
        <thead>
          <tr className="border-b border-[#dddddd] text-left text-[13px] text-[#616061]">
            <th className="w-44 py-2 font-bold">Time</th>
            <th className="w-56 py-2 font-bold">Person</th>
            <th className="py-2 font-bold">Action</th>
            <th className="w-36 py-2 font-bold">IP address</th>
          </tr>
        </thead>
        <tbody>
          {items.map((e) => (
            <AuditRow key={e.id} e={e} open={open === e.id} onToggle={() => setOpen(open === e.id ? null : e.id)} />
          ))}
        </tbody>
      </table>
      {first && !items.length && <p className="py-10 text-center text-sm text-[#616061]">No matching activity</p>}
      {next != null && (
        <div className="py-4 text-center">
          <button onClick={() => void loadMore()} className="rounded-md border border-[#868686] px-4 py-1.5 text-[14px] font-bold text-[#1d1c1d] hover:bg-[#f8f8f8]">
            Load older activity
          </button>
        </div>
      )}
    </div>
  );
}

function AuditRow({ e, open, onToggle }: { e: AuditEntry; open: boolean; onToggle: () => void }) {
  const d = new Date(e.at);
  const failed = e.action === "auth.signin_failed";
  return (
    <>
      <tr
        onClick={onToggle}
        className="cursor-pointer border-b border-[#dddddd] align-top hover:bg-[#f8f8f8]"
        data-audit-entry={e.action}
      >
        <td className="py-2 text-[#616061]">
          <span className="flex items-center gap-1">
            {open ? <ChevronDown className="size-3.5 shrink-0" /> : <ChevronRight className="size-3.5 shrink-0" />}
            {d.toLocaleDateString([], { month: "short", day: "numeric" })}, {d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" })}
          </span>
        </td>
        <td className="truncate py-2">
          <span className="font-bold text-[#1d1c1d]">{e.name ?? "Unknown"}</span>
          {e.email && <span className="block truncate text-xs text-[#616061]">{e.email}</span>}
          {!e.name && typeof e.details.email === "string" && <span className="block truncate text-xs text-[#616061]">{e.details.email}</span>}
        </td>
        <td className={cn("py-2", failed ? "font-bold text-[#e01e5a]" : "text-[#1d1c1d]")}>
          {label(e.action)}
          <span className="ml-2 font-mono text-[11px] text-[#868686]">{e.action}</span>
        </td>
        <td className="py-2 font-mono text-[12px] text-[#616061]">{e.ip ?? "—"}</td>
      </tr>
      {open && (
        <tr className="border-b border-[#dddddd] bg-[#f8f8f8]">
          <td colSpan={4} className="px-6 py-2">
            <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-all font-mono text-[12px] text-[#1d1c1d]">
              {Object.keys(e.details).length ? JSON.stringify(e.details, null, 2) : "No additional details"}
            </pre>
          </td>
        </tr>
      )}
    </>
  );
}

function SearchBox({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder: string }) {
  return (
    <div className="flex h-9 w-80 items-center gap-x-2 rounded-md border px-2 focus-within:ring-2 ring-[#1264a3]/40">
      <Search className="size-4 text-muted-foreground" />
      <input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        aria-label={placeholder}
        className="flex-1 bg-transparent text-sm outline-none"
      />
    </div>
  );
}
