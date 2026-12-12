"use client";

// Admin console › Terms of service and › Announcement banner.

import { useState } from "react";
import { toast } from "sonner";
import { Download } from "lucide-react";

import { useConfirm } from "@/hooks/use-confirm";
import { useMutation, useQuery } from "@/lib/backend/react";
import type { Id } from "@/lib/backend/types";
import { cn } from "@/lib/utils";

import { banner as bannerApi, terms as termsApi, usePermissions, type Banner, type Severity, type TermsAcceptance } from "./api";
import { SEVERITY_STYLE } from "./announcement-banner";
import { Markdown } from "./markdown";

const err = (e: unknown, fallback: string) => toast.error(e instanceof Error && e.message ? e.message : fallback);
const field = "rounded-md border border-[#868686] bg-white px-3 text-[14px] text-[#1d1c1d] outline-none focus:border-[#1264a3]";

function downloadCsv(name: string, rows: (string | number | null)[][]) {
  const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const url = URL.createObjectURL(new Blob(["﻿" + rows.map((r) => r.map(esc).join(",")).join("\n")], { type: "text/csv" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

// ---- terms of service -------------------------------------------------------------

export function TermsAdmin({ workspaceId }: { workspaceId: Id<"workspaces"> }) {
  const { can } = usePermissions(workspaceId);
  const manage = can("manage_terms");
  return (
    <div className="max-w-[860px] space-y-4 px-5 py-4" data-admin-terms>
      {manage && <TermsEditor workspaceId={workspaceId} />}
      <Acceptances workspaceId={workspaceId} />
    </div>
  );
}

function TermsEditor({ workspaceId }: { workspaceId: Id<"workspaces"> }) {
  const data = useQuery(termsApi.admin, { workspaceId });
  const save = useMutation(termsApi.set);
  const [draft, setDraft] = useState<string | null>(null);
  const [preview, setPreview] = useState(false);
  const [ConfirmPublish, confirmPublish] = useConfirm(
    "Publish these terms?",
    "Everyone in the workspace (except you) must read and accept them before they can continue."
  );
  const [ConfirmOff, confirmOff] = useConfirm("Turn off the terms of service?", "People are no longer asked to accept terms. Past acceptances are kept.");
  if (!data) return null;
  const text = draft ?? data.body;
  const changed = draft !== null && draft.trim() !== data.body;

  const publish = async (body: string) => {
    if (!(await (body ? confirmPublish() : confirmOff()))) return;
    try {
      const r = await save({ workspaceId, body });
      toast.success(body ? `Version ${r.version} published` : "Terms of service turned off");
      setDraft(null);
    } catch (e) {
      err(e, "Couldn't save the terms");
    }
  };

  return (
    <section className="rounded-lg border border-[#dddddd] p-5">
      <ConfirmPublish />
      <ConfirmOff />
      <div className="flex items-start gap-3">
        <div className="flex-1">
          <h2 className="text-[17px] font-bold text-[#1d1c1d]">Terms of service</h2>
          <p className="mt-1 text-[14px] text-[#616061]">
            Shown to everyone before they can use the workspace. Publishing a change asks everybody to accept again. Markdown
            works: # headings, **bold**, lists and [links](https://…).
          </p>
        </div>
        <span className={cn("rounded px-2 py-0.5 text-[12px] font-bold", data.version ? "bg-[#007a5a]/10 text-[#007a5a]" : "bg-[#f8f8f8] text-[#616061]")}>
          {data.version ? `Live: version ${data.version}` : "Off"}
        </span>
      </div>
      <div className="mt-3 flex gap-3 text-[13px] font-bold">
        <button onClick={() => setPreview(false)} className={cn(!preview ? "text-[#1d1c1d] underline" : "text-[#1264a3]")}>
          Write
        </button>
        <button onClick={() => setPreview(true)} className={cn(preview ? "text-[#1d1c1d] underline" : "text-[#1264a3]")}>
          Preview
        </button>
      </div>
      {preview ? (
        <div className="mt-2 max-h-96 overflow-y-auto rounded-md border border-[#dddddd] px-4 py-2">
          <Markdown text={text} />
        </div>
      ) : (
        <textarea
          aria-label="Terms of service text"
          value={text}
          onChange={(e) => setDraft(e.target.value)}
          rows={12}
          placeholder={"# Acceptable use\n\nMessages are retained and may be reviewed for compliance…"}
          className={cn(field, "mt-2 block w-full py-2 font-mono text-[13px]")}
        />
      )}
      <div className="mt-3 flex items-center gap-2">
        <button
          disabled={!changed || !text.trim()}
          onClick={() => void publish(text.trim())}
          className="h-9 rounded-md bg-[#007a5a] px-4 text-[14px] font-bold text-white hover:bg-[#148567] disabled:opacity-50"
        >
          Publish new version
        </button>
        {data.version > 0 && (
          <button onClick={() => void publish("")} className="h-9 rounded-md border border-[#868686] px-3 text-[14px] font-bold text-[#1d1c1d] hover:bg-[#f8f8f8]">
            Turn off
          </button>
        )}
        {changed && (
          <button onClick={() => setDraft(null)} className="text-[13px] text-[#1264a3] hover:underline">
            Discard changes
          </button>
        )}
      </div>
      {data.history.length > 0 && (
        <table className="mt-4 w-full text-[13px]" data-terms-history>
          <thead>
            <tr className="border-b border-[#dddddd] text-left text-[#616061]">
              <th className="py-1.5 font-bold">Version</th>
              <th className="py-1.5 font-bold">Published</th>
              <th className="py-1.5 font-bold">By</th>
              <th className="py-1.5 text-right font-bold">Accepted by</th>
            </tr>
          </thead>
          <tbody>
            {data.history.map((h) => (
              <tr key={h.version} className="border-b border-[#eeeeee]">
                <td className="py-1.5">
                  {h.version}
                  {!h.enabled && <span className="ml-1 text-[#616061]">(turned off)</span>}
                  {h.version === data.version && <span className="ml-1 font-bold text-[#007a5a]">live</span>}
                </td>
                <td className="py-1.5 text-[#616061]">{new Date(h.createdAt).toLocaleString()}</td>
                <td className="py-1.5 text-[#616061]">{h.createdBy ?? "—"}</td>
                <td className="py-1.5 text-right">
                  {h.enabled ? `${h.acceptedCount}${h.version === data.version ? ` of ${data.memberCount}` : ""}` : "—"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function Acceptances({ workspaceId }: { workspaceId: Id<"workspaces"> }) {
  const data = useQuery(termsApi.acceptances, { workspaceId });
  if (!data) return null;
  const exportCsv = () =>
    downloadCsv(`terms-acceptances-${new Date().toISOString().slice(0, 10)}.csv`, [
      ["Accepted at", "Name", "Email", "Version", "IP address"],
      ...data.items.map((a: TermsAcceptance) => [new Date(a.acceptedAt).toISOString(), a.name, a.email, a.version, a.ip]),
    ]);
  return (
    <section className="rounded-lg border border-[#dddddd] p-5" data-terms-acceptances>
      <div className="flex items-center gap-3">
        <h2 className="text-[17px] font-bold text-[#1d1c1d]">Acceptance record</h2>
        <button
          onClick={exportCsv}
          disabled={!data.items.length}
          className="ml-auto flex h-8 items-center gap-1.5 rounded-md border border-[#868686] px-3 text-[13px] font-bold text-[#1d1c1d] hover:bg-[#f8f8f8] disabled:opacity-50"
        >
          <Download className="size-4" /> Export CSV
        </button>
      </div>
      {data.pending.length > 0 && (
        <p className="mt-2 text-[13px] text-[#616061]" data-terms-pending>
          <b className="text-[#1d1c1d]">Still to accept the live version ({data.pending.length}):</b>{" "}
          {data.pending.map((p) => p.name ?? p.email).join(", ")}
        </p>
      )}
      {data.items.length === 0 ? (
        <p className="mt-2 text-[14px] text-[#616061]">Nobody has accepted terms yet.</p>
      ) : (
        <table className="mt-3 w-full text-[13px]">
          <thead>
            <tr className="border-b border-[#dddddd] text-left text-[#616061]">
              <th className="py-1.5 font-bold">When</th>
              <th className="py-1.5 font-bold">Person</th>
              <th className="py-1.5 font-bold">Version</th>
              <th className="py-1.5 font-bold">IP address</th>
            </tr>
          </thead>
          <tbody>
            {data.items.slice(0, 200).map((a) => (
              <tr key={`${a.userId}-${a.version}`} className="border-b border-[#eeeeee]" data-terms-acceptance={a.email}>
                <td className="py-1.5 text-[#616061]">{new Date(a.acceptedAt).toLocaleString()}</td>
                <td className="py-1.5">
                  <span className="font-bold text-[#1d1c1d]">{a.name}</span> <span className="text-[#616061]">· {a.email}</span>
                </td>
                <td className="py-1.5">{a.version}</td>
                <td className="py-1.5 font-mono text-[12px] text-[#616061]">{a.ip ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

// ---- announcement banner ------------------------------------------------------------

const SEVERITIES: [Severity, string][] = [
  ["info", "Information (blue)"],
  ["success", "Good news (green)"],
  ["warning", "Warning (yellow)"],
  ["critical", "Critical (red)"],
];

/** <input type="datetime-local"> value <-> ms */
const toLocal = (ms: number | null) => {
  if (ms == null) return "";
  const d = new Date(ms - new Date(ms).getTimezoneOffset() * 60_000);
  return d.toISOString().slice(0, 16);
};
const fromLocal = (v: string) => (v ? new Date(v).getTime() : null);

export function BannerAdmin({ workspaceId }: { workspaceId: Id<"workspaces"> }) {
  const current = useQuery(bannerApi.admin, { workspaceId });
  if (current === undefined) return null;
  // remount the form when the saved banner changes (another admin, or our own save)
  return <BannerForm key={current ? `${current.revision}` : "none"} workspaceId={workspaceId} current={current} />;
}

function BannerForm({ workspaceId, current }: { workspaceId: Id<"workspaces">; current: Banner | null }) {
  const save = useMutation(bannerApi.set);
  const clear = useMutation(bannerApi.clear);
  const [body, setBody] = useState(current?.body ?? "");
  const [severity, setSeverity] = useState<Severity>(current?.severity ?? "info");
  const [linkUrl, setLinkUrl] = useState(current?.linkUrl ?? "");
  const [linkText, setLinkText] = useState(current?.linkText ?? "");
  const [startsAt, setStartsAt] = useState(toLocal(current?.startsAt ?? null));
  const [endsAt, setEndsAt] = useState(toLocal(current?.endsAt ?? null));
  const [dismissible, setDismissible] = useState(current?.dismissible ?? true);
  const [now] = useState(() => Date.now());

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await save({
        workspaceId,
        body: body.trim(),
        severity,
        linkUrl: linkUrl.trim() || null,
        linkText: linkText.trim() || null,
        startsAt: fromLocal(startsAt),
        endsAt: fromLocal(endsAt),
        dismissible,
      });
      toast.success("Announcement saved");
    } catch (e2) {
      err(e2, "Couldn't save the announcement");
    }
  };
  const status = !current
    ? "No announcement"
    : current.endsAt && current.endsAt <= now
      ? "Ended"
      : current.startsAt && current.startsAt > now
        ? `Scheduled for ${new Date(current.startsAt).toLocaleString()}`
        : "Showing now";

  return (
    <div className="max-w-[760px] px-5 py-4" data-admin-banner>
      <form onSubmit={submit} className="space-y-3 rounded-lg border border-[#dddddd] p-5">
        <div className="flex items-start gap-3">
          <div className="flex-1">
            <h2 className="text-[17px] font-bold text-[#1d1c1d]">Announcement banner</h2>
            <p className="mt-1 text-[14px] text-[#616061]">A bar at the top of the app for everyone in the workspace — maintenance windows, incidents, policy reminders.</p>
          </div>
          <span className="rounded bg-[#f8f8f8] px-2 py-0.5 text-[12px] font-bold text-[#616061]">{status}</span>
        </div>
        <label className="block text-[14px] font-bold text-[#1d1c1d]">
          Message
          <input aria-label="Announcement text" value={body} maxLength={500} onChange={(e) => setBody(e.target.value)} placeholder="Scheduled maintenance Saturday 22:00–02:00" className={cn(field, "mt-1 block h-9 w-full font-normal")} />
        </label>
        <div className="grid grid-cols-2 gap-3">
          <label className="text-[14px] font-bold text-[#1d1c1d]">
            Type
            <select aria-label="Announcement type" value={severity} onChange={(e) => setSeverity(e.target.value as Severity)} className={cn(field, "mt-1 block h-9 w-full font-normal")}>
              {SEVERITIES.map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </select>
          </label>
          <label className="flex items-end gap-2 pb-2 text-[14px] text-[#1d1c1d]">
            <input type="checkbox" aria-label="People can dismiss it" checked={dismissible} onChange={(e) => setDismissible(e.target.checked)} className="size-4 accent-[#007a5a]" />
            People can dismiss it
          </label>
          <label className="text-[14px] font-bold text-[#1d1c1d]">
            Link (optional)
            <input aria-label="Announcement link" value={linkUrl} onChange={(e) => setLinkUrl(e.target.value)} placeholder="https://intranet/…" className={cn(field, "mt-1 block h-9 w-full font-normal")} />
          </label>
          <label className="text-[14px] font-bold text-[#1d1c1d]">
            Link text
            <input aria-label="Announcement link text" value={linkText} maxLength={60} onChange={(e) => setLinkText(e.target.value)} placeholder="Learn more" className={cn(field, "mt-1 block h-9 w-full font-normal")} />
          </label>
          <label className="text-[14px] font-bold text-[#1d1c1d]">
            Starts (optional)
            <input type="datetime-local" aria-label="Announcement start" value={startsAt} onChange={(e) => setStartsAt(e.target.value)} className={cn(field, "mt-1 block h-9 w-full font-normal")} />
          </label>
          <label className="text-[14px] font-bold text-[#1d1c1d]">
            Ends (optional)
            <input type="datetime-local" aria-label="Announcement end" value={endsAt} onChange={(e) => setEndsAt(e.target.value)} className={cn(field, "mt-1 block h-9 w-full font-normal")} />
          </label>
        </div>
        {body.trim() && (
          <div className={cn("flex items-center justify-center gap-3 rounded px-4 py-1.5 text-[13px]", SEVERITY_STYLE[severity])}>
            <span className="truncate font-bold">{body}</span>
            {linkUrl && <span className="underline">{linkText || "Learn more"}</span>}
          </div>
        )}
        <div className="flex gap-2">
          <button disabled={!body.trim()} className="h-9 rounded-md bg-[#007a5a] px-4 text-[14px] font-bold text-white hover:bg-[#148567] disabled:opacity-50">
            Save announcement
          </button>
          {current && (
            <button
              type="button"
              onClick={() => clear({ workspaceId }).then(() => toast.success("Announcement removed"), (e) => err(e, "Couldn't remove it"))}
              className="h-9 rounded-md border border-[#868686] px-3 text-[14px] font-bold text-[#1d1c1d] hover:bg-[#f8f8f8]"
            >
              Remove
            </button>
          )}
        </div>
      </form>
    </div>
  );
}
