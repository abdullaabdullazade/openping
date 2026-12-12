"use client";

// Slack-style clip recording in the composer: red dot, timer, live level
// bars (audio) or a camera preview (video); trash cancels, ✓ attaches the
// clip to the message. Clips stop on their own after 5 minutes, like Slack.

import { useEffect, useRef, useState } from "react";
import { Check, Trash2 } from "lucide-react";

const MAX_MS = 5 * 60 * 1000;
const LEVEL_BARS = 40;

const pickMime = (kind: "audio" | "video") => {
  const opts =
    kind === "audio"
      ? ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"]
      : ["video/webm;codecs=vp8,opus", "video/webm", "video/mp4"];
  return opts.find((m) => typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(m)) ?? "";
};

export function ClipRecorder({
  kind,
  onDone,
  onCancel,
}: {
  kind: "audio" | "video";
  onDone: (f: File) => void;
  onCancel: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [ms, setMs] = useState(0);
  const [levels, setLevels] = useState<number[]>(() => Array(LEVEL_BARS).fill(0.05));
  const video = useRef<HTMLVideoElement>(null);
  const root = useRef<HTMLDivElement>(null);
  // camera preview floats above the composer (fixed, so the composer's overflow can't clip it)
  const [pos, setPos] = useState<{ left: number; bottom: number } | null>(null);
  useEffect(() => {
    const place = () => {
      const r = root.current?.closest("[data-composer]")?.getBoundingClientRect() ?? root.current?.getBoundingClientRect();
      if (r) setPos({ left: r.left, bottom: window.innerHeight - r.top + 8 });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, []);
  const rec = useRef<MediaRecorder | null>(null);
  const keep = useRef(false);
  const done = useRef(onDone);
  const cancel = useRef(onCancel);
  useEffect(() => {
    done.current = onDone;
    cancel.current = onCancel;
  });

  useEffect(() => {
    let stream: MediaStream | null = null;
    let ctx: AudioContext | null = null;
    let raf = 0;
    let timer = 0;
    let stopped = false;
    const chunks: Blob[] = [];

    (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia(
          kind === "video" ? { audio: true, video: { width: 640, height: 480 } } : { audio: true }
        );
      } catch {
        setError(kind === "video" ? "Camera or microphone is blocked" : "Microphone is blocked");
        return;
      }
      if (stopped) return stream.getTracks().forEach((t) => t.stop());
      if (video.current && kind === "video") {
        video.current.srcObject = stream;
        void video.current.play().catch(() => {});
      }
      const mime = pickMime(kind);
      const r = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      rec.current = r;
      r.ondataavailable = (e) => e.data.size && chunks.push(e.data);
      r.onstop = () => {
        stream?.getTracks().forEach((t) => t.stop());
        if (!keep.current || !chunks.length) return;
        const type = r.mimeType || mime || (kind === "audio" ? "audio/webm" : "video/webm");
        const mp4 = type.includes("mp4");
        const name = kind === "audio" ? `Audio clip.${mp4 ? "m4a" : "weba"}` : `Video clip.${mp4 ? "mp4" : "webm"}`;
        done.current(new File(chunks, name, { type: type.split(";")[0] }));
      };
      r.start(250);
      const start = Date.now();
      timer = window.setInterval(() => {
        const t = Date.now() - start;
        setMs(t);
        if (t >= MAX_MS && r.state === "recording") {
          keep.current = true;
          r.stop();
        }
      }, 200);

      // live level bars from the microphone
      ctx = new AudioContext();
      const an = ctx.createAnalyser();
      an.fftSize = 512;
      ctx.createMediaStreamSource(stream).connect(an);
      const buf = new Uint8Array(an.fftSize);
      let last = 0;
      const tick = (now: number) => {
        raf = requestAnimationFrame(tick);
        if (now - last < 90) return;
        last = now;
        an.getByteTimeDomainData(buf);
        let peak = 0;
        for (const v of buf) peak = Math.max(peak, Math.abs(v - 128) / 128);
        setLevels((l) => [...l.slice(1), Math.max(0.05, Math.min(1, peak * 2.2))]);
      };
      raf = requestAnimationFrame(tick);
    })();

    return () => {
      stopped = true;
      cancelAnimationFrame(raf);
      clearInterval(timer);
      void ctx?.close().catch(() => {});
      if (rec.current?.state === "recording") rec.current.stop();
      else stream?.getTracks().forEach((t) => t.stop());
    };
  }, [kind]);

  const finish = () => {
    keep.current = true;
    if (rec.current?.state === "recording") rec.current.stop();
  };
  const sec = Math.floor(ms / 1000);

  return (
    <div ref={root} className="absolute inset-0 z-[10] flex flex-col justify-end rounded-md bg-white" data-clip-recorder>
      {kind === "video" && !error && (
        <video
          ref={video}
          muted
          playsInline
          style={pos ? { left: pos.left, bottom: pos.bottom } : { visibility: "hidden" }}
          className="fixed z-50 aspect-[4/3] w-[240px] -scale-x-100 rounded-xl border border-[#dddddd] bg-black object-cover shadow-lg"
        />
      )}
      <div className="flex h-full items-center gap-3 px-3">
        {error ? (
          <span className="flex-1 text-sm text-[#e01e5a]">{error}</span>
        ) : (
          <>
            <span className="size-2.5 shrink-0 animate-pulse rounded-full bg-[#e01e5a]" />
            <span className="w-10 shrink-0 text-sm font-bold tabular-nums text-[#1d1c1d]">
              {Math.floor(sec / 60)}:{String(sec % 60).padStart(2, "0")}
            </span>
            <div className="flex h-8 min-w-0 flex-1 items-center gap-[2px] overflow-hidden" aria-hidden>
              {levels.map((l, i) => (
                <span key={i} className="w-[3px] shrink-0 rounded-full bg-[#1d1c1d]/60" style={{ height: `${Math.round(l * 100)}%` }} />
              ))}
            </div>
          </>
        )}
        <button
          type="button"
          onClick={() => cancel.current()}
          aria-label="Cancel recording"
          title="Cancel"
          className="flex size-8 shrink-0 items-center justify-center rounded-full text-[#616061] hover:bg-[#f8f8f8]"
        >
          <Trash2 className="size-4" />
        </button>
        {!error && (
          <button
            type="button"
            onClick={finish}
            aria-label="Stop recording"
            title="Stop and attach"
            className="flex size-8 shrink-0 items-center justify-center rounded-full bg-[#007a5a] text-white hover:bg-[#148567]"
          >
            <Check className="size-4" />
          </button>
        )}
      </div>
    </div>
  );
}
