"use client";

// Huddle recording (LiveKit Egress on the server): a record button for
// participants and a "Recording" badge everyone in the huddle sees. The state
// is a live query, so it updates for everyone when someone starts or stops.

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Circle, Square } from "lucide-react";

import { cn } from "@/lib/utils";
import { Hint } from "@/components/hint";
import type { FunctionRef } from "@/lib/backend/api";
import { useMutation, useQuery } from "@/lib/backend/react";
import type { Id } from "@/lib/backend/types";

type RecordingState = {
  available: boolean;
  allowed: boolean;
  active: {
    id: string;
    status: "recording" | "stopping";
    startedAt: number;
    startedByName?: string | null;
    /** the file is being written (video takes ~10-20 s to start) */
    live?: boolean;
    liveAt?: number | null;
  } | null;
};
type WS = { workspaceId: Id<"workspaces"> };

// server-only functions (recording needs LiveKit Egress; no in-browser mock)
const serverFn = <A, R>(name: string, kind: "query" | "mutation") =>
  ({
    kind,
    name,
    handler: () => {
      throw new Error("Recording needs the OpenPing server");
    },
  }) as unknown as FunctionRef<A, R>;
const recordingState = serverFn<WS, RecordingState>("huddles.recording", "query");
const recordStart = serverFn<WS, { id: string }>("huddles.record_start", "mutation");
const recordStop = serverFn<WS, { id: string }>("huddles.record_stop", "mutation");

export const useRecording = (workspaceId: Id<"workspaces">) => useQuery(recordingState, { workspaceId }) ?? null;

const clock = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(h ? 2 : 1, "0");
  return `${h ? `${h}:` : ""}${mm}:${String(s % 60).padStart(2, "0")}`;
};

/** Ticks once a second while `on` (for the recording timer). */
function useNow(on: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [on]);
  return now;
}

/** Red "REC 1:23" badge with who started it; shown in the huddle header. */
export function RecordingBadge({ workspaceId }: WS) {
  const rec = useRecording(workspaceId);
  const live = rec?.active?.status === "recording" && !!rec.active.live;
  const now = useNow(live);
  if (!rec?.active) return null;
  const saving = rec.active.status === "stopping";
  const starting = !saving && !rec.active.live;
  return (
    <span
      data-huddle-recording={rec.active.status}
      title={rec.active.startedByName ? `Started by ${rec.active.startedByName}` : undefined}
      className="flex items-center gap-1.5 rounded-full bg-[#e01e5a]/15 px-2.5 py-0.5 text-[12px] font-bold text-[#ff5c8a]"
    >
      <span className={cn("size-2 rounded-full bg-[#e01e5a]", live && "animate-pulse", starting && "opacity-50")} />
      {saving
        ? "Saving recording…"
        : starting
          ? "Starting recording…"
          : `REC ${clock(now - (rec.active.liveAt ?? rec.active.startedAt))}`}
    </span>
  );
}

/** Start / stop button for the huddle controls. Hidden when recording isn't available. */
export function RecordButton({ workspaceId, disabled }: WS & { disabled?: boolean }) {
  const rec = useRecording(workspaceId);
  const start = useMutation(recordStart);
  const stop = useMutation(recordStop);
  const [busy, setBusy] = useState(false);
  // always shown, so people know recording exists; greyed out with the reason
  // when this server or workspace doesn't allow it
  const unavailable = !rec || (!rec.available && !rec.active);
  if (unavailable) {
    const why = !rec
      ? "Recording isn't available"
      : !rec.allowed
        ? "Recording is turned off by a workspace admin"
        : "Recording isn't set up on this server (ask IT to enable huddle recording)";
    return (
      <Hint label={why} side="top">
        <span tabIndex={0} aria-label={why} data-huddle-record="unavailable">
          <span className="pointer-events-none flex size-12 items-center justify-center rounded-full bg-white/10 opacity-40">
            <Circle className="size-5 fill-[#e01e5a] text-[#e01e5a]" />
          </span>
        </span>
      </Hint>
    );
  }
  const recording = rec.active?.status === "recording";
  // stopping before the file is being written would leave an empty recording
  const starting = recording && !rec.active?.live;
  const label = starting
    ? "Recording is starting…"
    : recording
      ? "Stop recording"
      : rec.active
        ? "Saving recording"
        : "Record huddle (video + audio)";
  const onClick = async () => {
    setBusy(true);
    try {
      if (recording) {
        await stop({ workspaceId });
        toast.success("Recording stopped - it will be posted in the conversation");
      } else {
        await start({ workspaceId });
        toast.success("Recording is starting — everyone in the huddle will see it. It's posted here when you stop.");
      }
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Hint label={label} side="top">
      <button
        type="button"
        aria-label={label}
        data-huddle-record={recording ? "stop" : "start"}
        onClick={() => void onClick()}
        disabled={disabled || busy || starting || rec.active?.status === "stopping"}
        className={cn(
          "flex size-12 items-center justify-center rounded-full transition disabled:opacity-40",
          recording ? "bg-[#e01e5a] text-white hover:bg-[#c41a4f]" : "bg-white/10 text-white hover:bg-white/20"
        )}
      >
        {recording ? <Square className="size-4 fill-current" /> : <Circle className="size-5 fill-[#e01e5a] text-[#e01e5a]" />}
      </button>
    </Hint>
  );
}
