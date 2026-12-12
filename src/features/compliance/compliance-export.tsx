"use client";

// Admin console: compliance exports for archiving systems (Actiance / Smarsh,
// Global Relay, CSV) — run one now for a date range, see past runs (including
// the daily scheduled ones) and download them — plus the huddle recording policy.

import { useState } from "react";
import { toast } from "sonner";
import { Download, Loader2 } from "lucide-react";

import type { FunctionRef } from "@/lib/backend/api";
import { useMutation, useQuery } from "@/lib/backend/react";
import type { Id } from "@/lib/backend/types";

type WS = { workspaceId: Id<"workspaces"> };
type ExportFormat = "actiance" | "globalrelay" | "csv";
type ExportRun = {
  id: string;
  format: ExportFormat;
  trigger: "scheduled" | "manual";
  from: number;
  to: number;
  status: "running" | "done" | "failed";
  createdByName?: string | null;
  createdAt: number;
  finishedAt?: number | null;
  sizeBytes?: number | null;
  messageCount?: number | null;
  fileCount?: number | null;
  sha256?: string | null;
  error?: string | null;
};
type ExportList = { items: ExportRun[]; schedule: { format: ExportFormat; timeUtc: string } | null; destination: "folder" | "storage" };
type RecordingPolicy = { configured: boolean; enabled: boolean };

// server-only functions (no in-browser mock for compliance jobs)
const serverFn = <A, R>(name: string, kind: "query" | "mutation") =>
  ({
    kind,
    name,
    handler: () => {
      throw new Error("Needs the OpenPing server");
    },
  }) as unknown as FunctionRef<A, R>;
const listExports = serverFn<WS, ExportList>("compliance.list", "query");
const runExport = serverFn<WS & { format: ExportFormat; from: number; to: number }, string>("compliance.run", "mutation");
const getRecording = serverFn<WS, RecordingPolicy>("admin.huddleRecording", "query");
const setRecording = serverFn<WS & { enabled: boolean }, RecordingPolicy>("admin.setHuddleRecording", "mutation");

const FORMATS: Record<ExportFormat, string> = {
  actiance: "Actiance XML (Smarsh)",
  globalrelay: "Global Relay (EML)",
  csv: "CSV",
};

/** "2026-12-04" for a UTC day */
const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const dayMs = (s: string) => Date.parse(`${s}T00:00:00Z`);
const size = (b?: number | null) =>
  b == null ? "" : b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1048576).toFixed(1)} MB`;

export function ComplianceExport({ workspaceId }: WS) {
  const data = useQuery(listExports, { workspaceId });
  const run = useMutation(runExport);
  const [from, setFrom] = useState(() => utcDay(Date.now() - 7 * 86400000));
  const [to, setTo] = useState(() => utcDay(Date.now()));
  const [format, setFormat] = useState<ExportFormat>("actiance");
  const [busy, setBusy] = useState(false);
  const field = "mt-1 block h-9 w-full rounded-md border border-[#868686] bg-white px-2 font-normal text-[#1d1c1d]";

  const start = async () => {
    setBusy(true);
    try {
      // whole UTC days; "to" is inclusive in the form
      await run({ workspaceId, format, from: dayMs(from), to: dayMs(to) + 86400000 });
      toast.success("Export started - it appears below when it's ready");
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="max-w-[760px] px-5 pb-4" data-admin-compliance>
      <section className="rounded-lg border border-[#dddddd] p-5">
        <h2 className="text-[17px] font-bold text-[#1d1c1d]">Compliance export</h2>
        <p className="mt-1 text-[14px] text-[#616061]">
          A ZIP for your archiving system: every message, edit and deletion in the range with its attachments. Days are in
          UTC. Each run and download is recorded in the audit log.
        </p>
        <p className="mt-2 text-[13px] text-[#616061]" data-compliance-schedule>
          {data?.schedule
            ? `Daily export: ${FORMATS[data.schedule.format]} at ${data.schedule.timeUtc} UTC, saved to the ${
                data.destination === "folder" ? "export folder" : "file storage"
              }.`
            : "No daily export is scheduled (set COMPLIANCE_EXPORT_FORMAT on the server)."}
        </p>
        <div className="mt-4 grid grid-cols-3 gap-4 text-[14px] font-bold text-[#1d1c1d]">
          <label>
            From (UTC)
            <input type="date" aria-label="Compliance export from" value={from} max={to} onChange={(e) => setFrom(e.target.value)} className={field} />
          </label>
          <label>
            To (UTC)
            <input type="date" aria-label="Compliance export to" value={to} min={from} onChange={(e) => setTo(e.target.value)} className={field} />
          </label>
          <label>
            Format
            <select aria-label="Compliance export format" value={format} onChange={(e) => setFormat(e.target.value as ExportFormat)} className={field}>
              {Object.entries(FORMATS).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
        </div>
        <button
          type="button"
          onClick={() => void start()}
          disabled={busy || !from || !to}
          className="mt-4 inline-flex h-9 items-center gap-1.5 rounded-md bg-[#007a5a] px-4 text-[14px] font-bold text-white hover:bg-[#148567] disabled:opacity-50"
        >
          {busy && <Loader2 className="size-4 animate-spin" />} Run export now
        </button>
      </section>

      <section className="mt-4 overflow-hidden rounded-lg border border-[#dddddd]">
        <table className="w-full text-left text-[13px]" data-compliance-list>
          <thead className="bg-[#f8f8f8] text-[#616061]">
            <tr>
              <th className="px-3 py-2 font-bold">Started</th>
              <th className="px-3 py-2 font-bold">Range (UTC)</th>
              <th className="px-3 py-2 font-bold">Format</th>
              <th className="px-3 py-2 font-bold">Status</th>
              <th className="px-3 py-2" />
            </tr>
          </thead>
          <tbody>
            {data?.items.length === 0 && (
              <tr>
                <td colSpan={5} className="px-3 py-6 text-center text-[#616061]">
                  No exports yet
                </td>
              </tr>
            )}
            {data?.items.map((r) => (
              <tr key={r.id} className="border-t border-[#eeeeee] align-top" data-compliance-export={r.status}>
                <td className="px-3 py-2">
                  {new Date(r.createdAt).toLocaleString()}
                  <div className="text-[12px] text-[#616061]">{r.trigger === "scheduled" ? "Scheduled" : r.createdByName ?? "Admin"}</div>
                </td>
                <td className="px-3 py-2">
                  {utcDay(r.from)} – {utcDay(r.to - 1)}
                </td>
                <td className="px-3 py-2">{FORMATS[r.format] ?? r.format}</td>
                <td className="px-3 py-2">
                  {r.status === "running" ? (
                    <span className="inline-flex items-center gap-1 text-[#616061]">
                      <Loader2 className="size-3.5 animate-spin" /> Running
                    </span>
                  ) : r.status === "failed" ? (
                    <span className="text-[#e01e5a]" title={r.error ?? undefined}>
                      Failed{r.error ? `: ${r.error}` : ""}
                    </span>
                  ) : (
                    <span title={r.sha256 ? `SHA-256 ${r.sha256}` : undefined}>
                      {r.messageCount ?? 0} messages · {r.fileCount ?? 0} files · {size(r.sizeBytes)}
                    </span>
                  )}
                </td>
                <td className="px-3 py-2 text-right">
                  {r.status === "done" && (
                    <a
                      href={`/api/admin/compliance/${r.id}`}
                      download
                      aria-label="Download export"
                      className="inline-flex items-center gap-1 font-bold text-[#1264a3] hover:underline"
                    >
                      <Download className="size-3.5" /> Download
                    </a>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      <HuddleRecordingPolicy workspaceId={workspaceId} />
    </div>
  );
}

/** Workspace switch for huddle recording (LiveKit Egress). */
function HuddleRecordingPolicy({ workspaceId }: WS) {
  const policy = useQuery(getRecording, { workspaceId });
  const save = useMutation(setRecording);
  if (!policy) return null;
  return (
    <section className="mt-4 rounded-lg border border-[#dddddd] p-5" data-admin-recording>
      <h2 className="text-[17px] font-bold text-[#1d1c1d]">Huddle recording</h2>
      <p className="mt-1 text-[14px] text-[#616061]">
        People in a huddle can record it; everyone in the huddle sees that it&apos;s being recorded, and the recording is
        posted in the conversation.
        {!policy.configured && " Recording isn't set up on this server (HUDDLE_RECORDING)."}
      </p>
      <label className="mt-3 flex items-center gap-2 text-[14px] font-bold text-[#1d1c1d]">
        <input
          type="checkbox"
          aria-label="Allow huddle recording"
          checked={policy.enabled}
          onChange={(e) =>
            save({ workspaceId, enabled: e.target.checked }).then(
              () => toast.success(e.target.checked ? "Huddle recording allowed" : "Huddle recording turned off"),
              (err: Error) => toast.error(err.message)
            )
          }
        />
        Allow huddle recording in this workspace
      </label>
    </section>
  );
}
