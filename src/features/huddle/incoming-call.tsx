"use client";

// Huddles ring (DMs, and channels up to 25 people), like phone calls: the person called sees an incoming-call
// card with a ringtone (plus a desktop notification and a flashing taskbar
// when the app is in the background), and the caller hears a ringback tone
// while waiting alone. Ringing stops on answer, decline, hang-up or after 30 s.

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Headphones, PhoneOff } from "lucide-react";

import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { nativeNotify } from "@/components/notifications";
import { useCurrentHuddle, useHuddle, useJoinHuddle } from "@/features/extra/api";
import { setRingHandler, type RingEvent } from "@/lib/backend/remote";
import type { Id } from "@/lib/backend/types";
import { preloadHuddle, startMic } from "./mic";

const RING_MS = 30_000;

/**
 * Ringtones synthesised with WebAudio (no audio files to ship).
 * Incoming: a bright marimba-style melody that repeats every 3 s, the way
 * phone apps ring. Outgoing (caller waiting): the classic "tuuu … tuuu"
 * ringback, 425 Hz for 1 s every 4 s.
 */
function startTone(incoming: boolean): () => void {
  if (typeof window === "undefined" || !("AudioContext" in window)) return () => {};
  const ctx = new AudioContext();
  // the app may not have had a click yet (desktop starts in the tray)
  void ctx.resume().catch(() => {});
  const out = ctx.createGain();
  out.gain.value = incoming ? 0.5 : 0.12;
  // a touch of echo makes the marimba sound less synthetic
  const delay = ctx.createDelay();
  delay.delayTime.value = 0.13;
  const fb = ctx.createGain();
  fb.gain.value = 0.18;
  delay.connect(fb).connect(delay);
  delay.connect(out);
  out.connect(ctx.destination);

  /** one mallet hit: sine + quiet octave, fast attack, exponential decay */
  const note = (freq: number, at: number, len = 0.45) => {
    for (const [mult, level] of [[1, 0.6], [4, 0.08], [2, 0.12]] as const) {
      const o = ctx.createOscillator();
      const env = ctx.createGain();
      o.type = "sine";
      o.frequency.value = freq * mult;
      env.gain.setValueAtTime(0.0001, at);
      env.gain.exponentialRampToValueAtTime(level, at + 0.008);
      env.gain.exponentialRampToValueAtTime(0.0001, at + len / mult ** 0.3);
      o.connect(env);
      env.connect(out);
      env.connect(delay);
      o.start(at);
      o.stop(at + len + 0.05);
    }
  };
  const ringback = (at: number) => {
    const o = ctx.createOscillator();
    const env = ctx.createGain();
    o.type = "sine";
    o.frequency.value = 425;
    env.gain.setValueAtTime(0, at);
    env.gain.linearRampToValueAtTime(1, at + 0.03);
    env.gain.setValueAtTime(1, at + 0.97);
    env.gain.linearRampToValueAtTime(0, at + 1);
    o.connect(env).connect(out);
    o.start(at);
    o.stop(at + 1.05);
  };

  // E6 G6 C7 G6 | E6 G6 C7 E7 - a cheerful rising phrase, then a pause
  const MELODY: [number, number][] = [
    [1318.5, 0], [1568, 0.15], [2093, 0.3], [1568, 0.45],
    [1318.5, 0.75], [1568, 0.9], [2093, 1.05], [2637, 1.2],
  ];
  const cycle = () => {
    const t = ctx.currentTime + 0.05;
    if (incoming) for (const [f, dt] of MELODY) note(f, t + dt);
    else ringback(t);
  };
  cycle();
  const timer = setInterval(cycle, incoming ? 3000 : 4000);
  return () => {
    clearInterval(timer);
    void ctx.close();
  };
}

/** Mounted once per workspace (layout). */
export function IncomingCall({ workspaceId }: { workspaceId: Id<"workspaces"> }) {
  const router = useRouter();
  const [call, setCall] = useState<RingEvent | null>(null);
  const { mutate: join, isPending } = useJoinHuddle();

  // have the call code ready before anyone calls, without slowing the page down
  useEffect(() => {
    const t = setTimeout(preloadHuddle, 3000);
    return () => clearTimeout(t);
  }, []);

  // the call's huddle, live: the caller hanging up stops the ringing
  const { data: huddle } = useHuddle({
    conversationId: (call?.conversationId ?? undefined) as Id<"conversations"> | undefined,
    channelId: (call?.channelId ?? undefined) as Id<"channels"> | undefined,
  });
  const { data: current } = useCurrentHuddle({ workspaceId });

  useEffect(() => {
    setRingHandler((r) => {
      if (r.workspaceId !== workspaceId) return;
      setCall(r);
      preloadHuddle();
      if (!document.hasFocus()) {
        void nativeNotify(
          {
            title: r.channelName ? `${r.name || "Someone"} is calling #${r.channelName}` : `${r.name || "Someone"} is calling you`,
            body: "Huddle — open OpenPing to answer",
            url: `/workspace/${r.workspaceId}`,
          },
          () => window.focus()
        );
      }
    });
    return () => setRingHandler(null);
  }, [workspaceId]);

  // stop: timeout, huddle ended (caller hung up), or already in it elsewhere
  useEffect(() => {
    if (!call) return;
    const t = setTimeout(() => setCall(null), RING_MS);
    return () => clearTimeout(t);
  }, [call]);
  const gone = !!call && huddle !== undefined && (!huddle || huddle._id !== call.huddleId || huddle.participants.length === 0);
  const answered = !!call && current?._id === call.huddleId;
  const ringing = !!call && !gone && !answered;

  useEffect(() => {
    if (!ringing) return;
    return startTone(true);
  }, [ringing]);

  // caller side: ringback while alone in the huddle they started (max 30 s)
  const waiting = !!current && current.memberCount === 1;
  const waitingId = waiting ? current!._id : null;
  const [timedOut, setTimedOut] = useState<string | null>(null);
  useEffect(() => {
    if (!waitingId) return;
    const t = setTimeout(() => setTimedOut(waitingId), RING_MS);
    return () => clearTimeout(t);
  }, [waitingId]);
  const ringback = !!waitingId && timedOut !== waitingId;
  useEffect(() => {
    if (!ringback) return;
    return startTone(false);
  }, [ringback]);

  if (!ringing || !call) return null;

  const answer = async () => {
    const huddleId = await join({
      workspaceId,
      conversationId: (call.conversationId ?? undefined) as Id<"conversations"> | undefined,
      channelId: (call.channelId ?? undefined) as Id<"channels"> | undefined,
    });
    setCall(null);
    if (huddleId) {
      router.push(`/workspace/${workspaceId}/huddle`);
      await startMic(workspaceId, huddleId);
    }
  };

  return (
    <div
      role="alertdialog"
      aria-label={call.channelName ? `${call.name} is calling #${call.channelName}` : `${call.name} is calling you`}
      className="fixed right-5 top-5 z-[90] w-80 rounded-xl border bg-white p-4 shadow-2xl dark:border-white/10 dark:bg-[#1a1d21]"
    >
      <div className="flex items-center gap-3">
        <span className="relative">
          <span className="absolute inset-0 animate-ping rounded-lg bg-[#2bac76]/40" />
          <Avatar className="relative size-12 rounded-lg">
            <AvatarImage src={call.image ?? undefined} />
            <AvatarFallback className="rounded-lg bg-sky-500 text-lg text-white">
              {(call.name || "?").charAt(0).toUpperCase()}
            </AvatarFallback>
          </Avatar>
        </span>
        <div className="min-w-0">
          <p className="truncate font-bold text-[#1d1c1d] dark:text-white">{call.name || "Someone"}</p>
          <p className="text-[13px] text-[#616061] dark:text-white/70">
            {call.channelName ? `is calling #${call.channelName}…` : "is calling you…"}
          </p>
        </div>
      </div>
      <div className="mt-4 flex gap-2">
        <button
          onClick={() => setCall(null)}
          className="flex flex-1 items-center justify-center gap-1.5 rounded-md border px-3 py-1.5 text-sm font-bold text-[#e01e5a] hover:bg-[#e01e5a]/10 dark:border-white/20"
        >
          <PhoneOff className="size-4" /> Decline
        </button>
        <button
          onClick={() => void answer()}
          disabled={isPending}
          className="flex flex-1 items-center justify-center gap-1.5 rounded-md bg-[#2bac76] px-3 py-1.5 text-sm font-bold text-white hover:bg-[#25996a] disabled:opacity-60"
        >
          <Headphones className="size-4" /> Join
        </button>
      </div>
    </div>
  );
}
