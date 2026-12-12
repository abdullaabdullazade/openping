// Shared channels with other OpenPing servers (server/src/federation).
// Server-only: in mock mode the queries are empty and the mutations refuse.

import type { FunctionRef } from "@/lib/backend/api";
import type { Id } from "@/lib/backend/types";

type Ws = { workspaceId: Id<"workspaces"> };

const ref = <A, R>(kind: "query" | "mutation", name: string, fallback: () => R) =>
  ({ kind, name, handler: (() => fallback()) as (args: A) => R }) as FunctionRef<A, R>;
const serverOnly = () => {
  throw new Error("Shared channels need the OpenPing server");
};

export type FederationStatus = {
  enabled: boolean;
  allowOverride: boolean;
  server: { id: string; name: string; publicKey: string; endpoint: string } | null;
};

export type Remote = {
  id: string;
  serverId: string;
  name: string;
  endpoint: string;
  state: "active" | "disconnected";
  createdAt: number;
  disconnectedAt: number | null;
  pending: number;
  oldestPendingAt: number | null;
  lastError: string | null;
};

export type Share = {
  id: string;
  remoteId: string;
  remoteName: string;
  role: "origin" | "subscriber";
  state: "pending" | "offered" | "active" | "ended";
  channelId: string | null;
  channelName: string | null;
  remoteChannelName: string;
  overrideReason: string | null;
  createdAt: number;
  endReason: string | null;
  pending: number;
  lastError: string | null;
};

export type ChannelShare = { remoteName: string; role: "origin" | "subscriber"; state: "pending" | "active" };
export type RemoteMember = { memberId: string; origin: string; via: string };

export const federation = {
  status: ref<Ws, FederationStatus>("query", "federation.status", () => ({ enabled: false, allowOverride: false, server: null })),
  remotes: ref<Ws, Remote[]>("query", "federation.remotes", () => []),
  shares: ref<Ws, Share[]>("query", "federation.shares", () => []),
  channelShares: ref<Ws & { channelId: Id<"channels"> }, ChannelShare[]>("query", "federation.channelShares", () => []),
  remoteMembers: ref<Ws, RemoteMember[]>("query", "federation.remoteMembers", () => []),
  createInvite: ref<Ws, { token: string; expiresAt: number }>("mutation", "federation.createInvite", serverOnly),
  acceptInvite: ref<Ws & { token: string }, { remoteId: string; name: string }>("mutation", "federation.acceptInvite", serverOnly),
  disconnect: ref<Ws & { remoteId: string }, { ok: true }>("mutation", "federation.disconnect", serverOnly),
  shareChannel: ref<Ws & { channelId: string; remoteId: string; overrideReason?: string }, { shareId: string }>(
    "mutation",
    "federation.shareChannel",
    serverOnly
  ),
  acceptShare: ref<
    Ws & { shareId: string; channelId?: string; channelName?: string; overrideReason?: string },
    { channelId: string }
  >("mutation", "federation.acceptShare", serverOnly),
  unshare: ref<Ws & { shareId: string }, { ok: true }>("mutation", "federation.unshare", serverOnly),
};
