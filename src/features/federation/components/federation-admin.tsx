"use client";

// Admin console → "Shared channels": connect to other OpenPing servers with a
// one-time invite token, share channels with them, accept channels they share,
// and watch delivery (queued events, last error).

import { useState } from "react";
import { toast } from "sonner";

import { useMutation, useQuery } from "@/lib/backend/react";
import type { Id } from "@/lib/backend/types";
import { useConfirm } from "@/hooks/use-confirm";
import { useGetChannels } from "@/features/channels/api/use-get-channels";
import { cn } from "@/lib/utils";
import { federation, type Remote, type Share } from "../api";

const field = "h-9 rounded-md border border-[#868686] bg-white px-2 text-[14px] text-[#1d1c1d]";
const primary =
  "h-9 rounded-md bg-[#007a5a] px-4 text-[14px] font-bold text-white hover:bg-[#148567] disabled:bg-[#dddddd] disabled:text-[#868686]";
const secondary = "h-8 rounded-md border px-3 text-[13px] font-bold hover:bg-[#f8f8f8]";

const errText = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback);
const when = (t: number) => new Date(t).toLocaleString();

export function FederationAdmin({ workspaceId }: { workspaceId: Id<"workspaces"> }) {
  const status = useQuery(federation.status, { workspaceId });
  if (status === undefined) return null;
  // null: the server couldn't answer (older server / no permission) - same screen as "off"
  if (!status?.enabled) {
    return (
      <div className="max-w-[760px] px-5 py-4" data-admin-federation>
        <section className="rounded-lg border border-[#dddddd] p-5">
          <h2 className="text-[17px] font-bold text-[#1d1c1d]">Shared channels</h2>
          <p className="mt-1 text-[14px] text-[#616061]">
            Share channels with another organization&apos;s own OpenPing server (for example a subsidiary). This is turned off on
            this server — set <code className="rounded bg-[#f8f8f8] px-1">FEDERATION_ENABLED=true</code> and{" "}
            <code className="rounded bg-[#f8f8f8] px-1">FEDERATION_PUBLIC_URL</code> to turn it on.
          </p>
        </section>
      </div>
    );
  }
  return (
    <div className="max-w-[860px] space-y-4 px-5 py-4" data-admin-federation>
      <Connections workspaceId={workspaceId} serverName={status.server?.name ?? ""} publicKey={status.server?.publicKey ?? ""} />
      <Shares workspaceId={workspaceId} allowOverride={status.allowOverride} />
    </div>
  );
}

function Connections({ workspaceId, serverName, publicKey }: { workspaceId: Id<"workspaces">; serverName: string; publicKey: string }) {
  const remotes = useQuery(federation.remotes, { workspaceId });
  const createInvite = useMutation(federation.createInvite);
  const acceptInvite = useMutation(federation.acceptInvite);
  const disconnect = useMutation(federation.disconnect);
  const [invite, setInvite] = useState<{ token: string; expiresAt: number } | null>(null);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [ConfirmDisconnect, confirmDisconnect] = useConfirm(
    "Disconnect this organization?",
    "Every channel shared with them stops syncing, both ways. Messages already copied stay. You'll need a new invite to reconnect."
  );

  const makeInvite = async () => {
    try {
      setInvite(await createInvite({ workspaceId }));
    } catch (e) {
      toast.error(errText(e, "Couldn't create an invite"));
    }
  };
  const connect = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token.trim()) return;
    setBusy(true);
    try {
      const r = await acceptInvite({ workspaceId, token: token.trim() });
      toast.success(`Connected to ${r.name}`);
      setToken("");
    } catch (err) {
      toast.error(errText(err, "Couldn't connect"));
    } finally {
      setBusy(false);
    }
  };
  const copy = (s: string) =>
    navigator.clipboard.writeText(s).then(() => toast.success("Invite copied")).catch(() => toast.error("Couldn't copy"));

  return (
    <>
      <ConfirmDisconnect />
      <section className="rounded-lg border border-[#dddddd] p-5">
        <h2 className="text-[17px] font-bold text-[#1d1c1d]">Connected organizations</h2>
        <p className="mt-1 text-[14px] text-[#616061]">
          This server is <b>{serverName}</b>. Connect it to another OpenPing server: one admin creates an invite, the other pastes
          it. The servers then trust only each other&apos;s keys. Key fingerprint:{" "}
          <code className="break-all rounded bg-[#f8f8f8] px-1 text-[12px]" data-federation-key>
            {publicKey}
          </code>
        </p>
        <div className="mt-4 flex flex-wrap items-end gap-6">
          <div>
            <button onClick={makeInvite} className={primary} data-federation-create-invite>
              Create invite
            </button>
          </div>
          <form onSubmit={connect} className="flex flex-1 items-end gap-2">
            <label className="flex-1 text-[13px] font-bold text-[#1d1c1d]">
              Paste an invite from the other organization
              <input
                aria-label="Invite token"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                placeholder="osfed1.…"
                className={cn(field, "mt-1 block w-full font-mono text-[12px] font-normal")}
              />
            </label>
            <button disabled={!token.trim() || busy} className={primary}>
              {busy ? "Connecting…" : "Connect"}
            </button>
          </form>
        </div>
        {invite && (
          <div className="mt-4 rounded-lg border border-[#1264a3] bg-[#e8f5fa] p-4" data-federation-invite>
            <p className="text-[14px] font-bold text-[#1d1c1d]">Invite (works once, until {when(invite.expiresAt)})</p>
            <p className="mt-0.5 text-[13px] text-[#616061]">
              Send it to the other organization&apos;s admin over a trusted channel. It won&apos;t be shown again.
            </p>
            <div className="mt-2 flex gap-2">
              <input readOnly aria-label="Invite" value={invite.token} className={cn(field, "flex-1 font-mono text-[12px]")} />
              <button type="button" onClick={() => copy(invite.token)} className={cn(secondary, "h-9 bg-white")}>
                Copy
              </button>
            </div>
          </div>
        )}
      </section>
      <section className="overflow-hidden rounded-lg border border-[#dddddd]">
        {(remotes ?? []).length === 0 ? (
          <p className="p-5 text-[14px] text-[#616061]">Not connected to any other organization yet.</p>
        ) : (
          (remotes ?? []).map((r) => (
            <RemoteRow
              key={r.id}
              r={r}
              onDisconnect={async () => {
                if (!(await confirmDisconnect())) return;
                disconnect({ workspaceId, remoteId: r.id }).catch((e) => toast.error(errText(e, "Couldn't disconnect")));
              }}
            />
          ))
        )}
      </section>
    </>
  );
}

function RemoteRow({ r, onDisconnect }: { r: Remote; onDisconnect: () => void }) {
  const active = r.state === "active";
  return (
    <div className="flex items-center gap-3 border-b px-5 py-3 last:border-b-0" data-federation-remote={r.name}>
      <span
        className={cn(
          "flex size-9 items-center justify-center rounded-md text-[13px] font-black",
          active ? "bg-[#e8f5fa] text-[#1264a3]" : "bg-[#f8f8f8] text-[#868686]"
        )}
      >
        {r.name.charAt(0).toUpperCase()}
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-[15px] font-bold text-[#1d1c1d]">
          {r.name} <span className="font-normal text-[#616061]">· {r.endpoint}</span>
        </p>
        <p className="text-[13px] text-[#616061]">
          {active ? `Connected ${when(r.createdAt)}` : `Disconnected ${r.disconnectedAt ? when(r.disconnectedAt) : ""}`}
          {r.pending > 0 && (
            <span className="ml-1 text-[#b35900]">
              · {r.pending} waiting to send{r.oldestPendingAt ? ` since ${when(r.oldestPendingAt)}` : ""}
            </span>
          )}
        </p>
        {r.lastError && <p className="truncate text-[12px] text-[#e01e5a]">Last error: {r.lastError}</p>}
      </div>
      {active && (
        <button onClick={onDisconnect} className={cn(secondary, "text-[#e01e5a]")}>
          Disconnect
        </button>
      )}
    </div>
  );
}

const STATE_LABEL: Record<Share["state"], string> = {
  pending: "Waiting for them to accept",
  offered: "Waiting for you to accept",
  active: "Syncing",
  ended: "Stopped",
};

function Shares({ workspaceId, allowOverride }: { workspaceId: Id<"workspaces">; allowOverride: boolean }) {
  const remotes = (useQuery(federation.remotes, { workspaceId }) ?? []).filter((r) => r.state === "active");
  const shares = useQuery(federation.shares, { workspaceId }) ?? [];
  const { data: channels } = useGetChannels({ workspaceId });
  const shareChannel = useMutation(federation.shareChannel);
  const unshare = useMutation(federation.unshare);
  const [channelId, setChannelId] = useState("");
  const [remoteId, setRemoteId] = useState("");
  const [reason, setReason] = useState("");
  const [ConfirmStop, confirmStop] = useConfirm(
    "Stop sharing this channel?",
    "New messages stop syncing both ways. Messages already copied stay on both servers."
  );
  const active = (channels ?? []).filter((c) => !c.archivedAt);

  const share = async (e: React.FormEvent) => {
    e.preventDefault();
    const rid = remoteId || remotes[0]?.id;
    if (!channelId || !rid) return;
    try {
      await shareChannel({ workspaceId, channelId, remoteId: rid, overrideReason: reason.trim() || undefined });
      toast.success("Invitation sent. The channel syncs once their admin accepts.");
      setChannelId("");
      setReason("");
    } catch (err) {
      toast.error(errText(err, "Couldn't share the channel"));
    }
  };

  return (
    <>
      <ConfirmStop />
      <section className="rounded-lg border border-[#dddddd] p-5">
        <h2 className="text-[17px] font-bold text-[#1d1c1d]">Shared channels</h2>
        <p className="mt-1 text-[14px] text-[#616061]">
          Messages, edits, deletions, reactions, threads and files sync both ways. People from the other organization appear as
          read-only guests marked with their organization. Retention and legal holds still apply here. Channels classified as
          confidential can&apos;t be shared{allowOverride ? " without a recorded reason" : ""}.
        </p>
        {remotes.length === 0 ? (
          <p className="mt-3 text-[14px] text-[#616061]">Connect an organization first.</p>
        ) : (
          <form onSubmit={share} className="mt-4 flex flex-wrap items-end gap-2">
            <label className="text-[13px] font-bold text-[#1d1c1d]">
              Channel
              <select
                aria-label="Channel to share"
                value={channelId}
                onChange={(e) => setChannelId(e.target.value)}
                className={cn(field, "mt-1 block w-56 font-normal")}
              >
                <option value="">Choose a channel</option>
                {active.map((c) => (
                  <option key={c._id} value={c._id}>
                    {c.isPrivate ? "🔒 " : "#"}
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-[13px] font-bold text-[#1d1c1d]">
              Share with
              <select
                aria-label="Share with"
                value={remoteId}
                onChange={(e) => setRemoteId(e.target.value)}
                className={cn(field, "mt-1 block w-48 font-normal")}
              >
                {remotes.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </select>
            </label>
            {allowOverride && (
              <label className="text-[13px] font-bold text-[#1d1c1d]">
                Override reason (classified channels only)
                <input
                  aria-label="Override reason"
                  value={reason}
                  maxLength={500}
                  onChange={(e) => setReason(e.target.value)}
                  className={cn(field, "mt-1 block w-64 font-normal")}
                />
              </label>
            )}
            <button disabled={!channelId} className={primary}>
              Share
            </button>
          </form>
        )}
      </section>
      <section className="overflow-hidden rounded-lg border border-[#dddddd]">
        {shares.length === 0 ? (
          <p className="p-5 text-[14px] text-[#616061]">No shared channels yet.</p>
        ) : (
          shares.map((s) => (
            <ShareRow
              key={s.id}
              s={s}
              workspaceId={workspaceId}
              channels={active.map((c) => ({ id: c._id, name: c.name }))}
              allowOverride={allowOverride}
              onStop={async () => {
                if (!(await confirmStop())) return;
                unshare({ workspaceId, shareId: s.id }).catch((e) => toast.error(errText(e, "Couldn't stop sharing")));
              }}
            />
          ))
        )}
      </section>
    </>
  );
}

function ShareRow({
  s,
  workspaceId,
  channels,
  allowOverride,
  onStop,
}: {
  s: Share;
  workspaceId: Id<"workspaces">;
  channels: { id: string; name: string }[];
  allowOverride: boolean;
  onStop: () => void;
}) {
  const acceptShare = useMutation(federation.acceptShare);
  const [target, setTarget] = useState("new");
  const [name, setName] = useState(s.remoteChannelName);
  const [reason, setReason] = useState("");
  const accept = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await acceptShare({
        workspaceId,
        shareId: s.id,
        ...(target === "new" ? { channelName: name } : { channelId: target }),
        overrideReason: reason.trim() || undefined,
      });
      toast.success("Channel shared");
    } catch (err) {
      toast.error(errText(err, "Couldn't accept"));
    }
  };
  const label = s.channelName ? `#${s.channelName}` : `#${s.remoteChannelName}`;
  return (
    <div className="border-b px-5 py-3 last:border-b-0" data-federation-share={s.remoteChannelName} data-state={s.state}>
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-[15px] font-bold text-[#1d1c1d]">
            {label}{" "}
            <span className="font-normal text-[#616061]">
              {s.role === "origin" ? "→" : "←"} {s.remoteName}
              {s.role === "subscriber" && s.channelName ? ` (their #${s.remoteChannelName})` : ""}
            </span>
          </p>
          <p className="text-[13px] text-[#616061]">
            {STATE_LABEL[s.state]}
            {s.state === "ended" && s.endReason ? ` — ${s.endReason}` : ""}
            {s.pending > 0 ? ` · ${s.pending} waiting to send` : ""}
            {s.overrideReason ? ` · classification override: ${s.overrideReason}` : ""}
          </p>
          {s.lastError && <p className="truncate text-[12px] text-[#e01e5a]">Last error: {s.lastError}</p>}
        </div>
        {s.state !== "ended" && (
          <button onClick={onStop} className={cn(secondary, "text-[#e01e5a]")}>
            {s.state === "offered" ? "Decline" : "Stop sharing"}
          </button>
        )}
      </div>
      {s.state === "offered" && (
        <form onSubmit={accept} className="mt-2 flex flex-wrap items-end gap-2">
          <select aria-label="Map to channel" value={target} onChange={(e) => setTarget(e.target.value)} className={field}>
            <option value="new">Create a new channel</option>
            {channels.map((c) => (
              <option key={c.id} value={c.id}>
                Use #{c.name}
              </option>
            ))}
          </select>
          {target === "new" && (
            <input aria-label="New channel name" value={name} onChange={(e) => setName(e.target.value)} className={cn(field, "w-48")} />
          )}
          {allowOverride && (
            <input
              aria-label="Override reason"
              placeholder="Override reason (classified channels)"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              className={cn(field, "w-64")}
            />
          )}
          <button className={primary}>Accept</button>
        </form>
      )}
    </div>
  );
}
