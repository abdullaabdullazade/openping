"use client";

// Roles & permissions, terms of service and the announcement banner
// (server/src/rpc/governance.rs). Server-only features: in mock mode the
// queries return "nothing configured" and permissions follow the base role.

import type { FunctionRef } from "@/lib/backend/api";
import { api } from "@/lib/backend/api";
import { useQuery } from "@/lib/backend/react";
import type { Id } from "@/lib/backend/types";

const serverOnly = (): never => {
  throw new Error("Needs the OpenPing server");
};
const query = <A, R>(name: string, fallback: R) =>
  ({ kind: "query", name, handler: () => fallback }) as unknown as FunctionRef<A, R>;
const mutation = <A, R>(name: string) =>
  ({ kind: "mutation", name, handler: () => serverOnly() }) as unknown as FunctionRef<A, R>;

type Ws = { workspaceId: Id<"workspaces"> };

// ---- permissions -------------------------------------------------------------

/** Mirrors the catalogue in server/src/perms.rs. */
export type Permission =
  | "manage_workspace"
  | "delete_workspace"
  | "manage_members"
  | "invite_members"
  | "invite_guests"
  | "manage_roles"
  | "manage_security"
  | "manage_retention"
  | "manage_legal_hold"
  | "view_audit_log"
  | "export_data"
  | "manage_classifications"
  | "manage_terms"
  | "manage_announcements"
  | "manage_integrations"
  | "manage_federation"
  | "manage_channels"
  | "archive_channels"
  | "delete_others_messages"
  | "manage_emoji"
  | "manage_user_groups"
  | "post_in_announcement"
  | "create_public_channel"
  | "create_private_channel"
  | "add_channel_members"
  | "create_user_groups"
  | "add_emoji";

export const MEMBER_DEFAULTS: Permission[] = [
  "create_public_channel",
  "create_private_channel",
  "add_channel_members",
  "create_user_groups",
  "add_emoji",
];

/** Anything that opens the admin console. */
export const ADMIN_PERMISSIONS: Permission[] = [
  "manage_workspace",
  "manage_members",
  "manage_roles",
  "manage_security",
  "manage_retention",
  "manage_legal_hold",
  "view_audit_log",
  "export_data",
  "manage_classifications",
  "manage_terms",
  "manage_announcements",
  "manage_integrations",
  "manage_federation",
];

export type PermInfo = { name: Permission; group: string; label: string };
export type RoleView = {
  id: string;
  name: string;
  description?: string;
  permissions: Permission[];
  builtIn: boolean;
  editable: boolean;
  memberIds: string[];
};
export type RolesData = { catalogue: PermInfo[]; memberDefaults: Permission[]; roles: RoleView[]; custom: RoleView[] };

export type ChannelAction = "thread_replies" | "reactions" | "mention_channel";

export const roles = {
  list: query<Ws, RolesData | null>("roles.list", null),
  create: mutation<Ws & { name: string; description?: string; permissions: Permission[] }, string>("roles.create"),
  /** id: a custom role id, or "member" for the built-in Member role */
  update: mutation<Ws & { id: string; name?: string; description?: string; permissions?: Permission[] }, string>("roles.update"),
  remove: mutation<{ id: string }, string>("roles.remove"),
  setForMember: mutation<{ memberId: Id<"members">; roleIds: string[] }, string>("members.setRoles"),
  setChannelPermissions: mutation<{ id: Id<"channels">; deniedActions: ChannelAction[] }, string>("channels.setPermissions"),
};

type CurrentMember = {
  _id: Id<"members">;
  role: "admin" | "member" | "guest";
  permissions?: Permission[];
  customRoles?: { id: string; name: string }[];
  termsPending?: boolean;
};

/**
 * The signed-in member's effective permissions (base role + custom roles), as
 * computed by the server. Hiding UI is a convenience: the server enforces.
 */
export function usePermissions(workspaceId: Id<"workspaces"> | undefined) {
  const me = useQuery(api.members.current, workspaceId ? { workspaceId } : "skip") as CurrentMember | null | undefined;
  const list: Permission[] = me
    ? me.permissions ?? (me.role === "admin" ? ADMIN_PERMISSIONS.concat(MEMBER_DEFAULTS) : me.role === "member" ? MEMBER_DEFAULTS : [])
    : [];
  const set = new Set<Permission>(list);
  const can = (p: Permission) => (me?.role === "admin" && !me.permissions) || set.has(p);
  return { loaded: me !== undefined, member: me ?? null, permissions: list, can, canAny: (ps: Permission[]) => ps.some(can) };
}

// ---- terms of service ----------------------------------------------------------

export type TermsView = { version: number; body: string; updatedAt: number | null; accepted: boolean; acceptedAt: number | null };
export type TermsAdmin = {
  version: number;
  body: string;
  memberCount: number;
  history: { version: number; createdAt: number; createdBy: string | null; acceptedCount: number; enabled: boolean }[];
};
export type TermsAcceptance = { userId: string; name: string | null; email: string; version: number; acceptedAt: number; ip: string | null };

export const terms = {
  get: query<Ws, TermsView | null>("terms.get", null),
  accept: mutation<Ws & { version: number }, boolean>("terms.accept"),
  admin: query<Ws, TermsAdmin | null>("admin.terms", null),
  /** publishes a new version (everyone accepts again); empty text turns terms off */
  set: mutation<Ws & { body: string }, { version: number; changed: boolean }>("admin.setTerms"),
  acceptances: query<Ws & { version?: number }, { items: TermsAcceptance[]; pending: { name: string | null; email: string }[] } | null>(
    "admin.termsAcceptances",
    null
  ),
};

// ---- announcement banner ---------------------------------------------------------

export type Severity = "info" | "success" | "warning" | "critical";
export type Banner = {
  body: string;
  severity: Severity;
  linkUrl: string | null;
  linkText: string | null;
  startsAt: number | null;
  endsAt: number | null;
  dismissible: boolean;
  revision: number;
  updatedAt: number;
};

export const banner = {
  get: query<Ws, Banner | null>("banner.get", null),
  admin: query<Ws, Banner | null>("admin.banner", null),
  set: mutation<
    Ws & {
      body: string;
      severity: Severity;
      linkUrl?: string | null;
      linkText?: string | null;
      startsAt?: number | null;
      endsAt?: number | null;
      dismissible: boolean;
    },
    boolean
  >("admin.setBanner"),
  clear: mutation<Ws, boolean>("admin.clearBanner"),
};
