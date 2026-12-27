"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { Headphones, Maximize2, Mic, MicOff, MonitorUp, PhoneOff } from "lucide-react";
import Link from "next/link";
import { toast } from "sonner";
import { Hint } from "@/components/hint";

import { cn } from "@/lib/utils";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { useCurrentHuddle, useHuddle, useHuddlePolicy, useLeaveHuddle } from "@/features/extra/api";
import { useWorkspaceId } from "@/hooks/use-workspace-id";
import { applyHuddlePolicy, joinedHere, micStore, startMic, stopMic, toggleMute } from "./mic";
import { RecordingBadge } from "./recording";
import { useCurrentMember } from "@/features/members/api/use-current-member";

const elapsed = (from: number, now: number) => {
  const s = Math.max(0, Math.floor((now - from) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/** Slack-style huddle card pinned to the bottom of the channel sidebar. */
export const HuddleBar = () => {
  const workspaceId = useWorkspaceId();
  const { data: current } = useCurrentHuddle({ workspaceId });
  const { data: huddle } = useHuddle({ channelId: current?.channelId, conversationId: current?.conversationId });
  const { mutate: leave } = useLeaveHuddle();
  const mic = useSyncExternalStore(micStore.subscribe, micStore.get, micStore.server);
  const [now, setNow] = useState(() => Date.now());

  const { data: me } = useCurrentMember({ workspaceId });
  const policy = useHuddlePolicy({ workspaceId });
  const audioOff = policy?.audio === false;
  // (also right after connecting, in case it changed meanwhile)
  useEffect(() => {
    if (policy && !mic.connecting) void applyHuddlePolicy(policy);
  }, [policy, mic.connecting]);

  // huddle we just left: ignore it until the server confirms (avoids reconnecting)
  const [leftId, setLeftId] = useState<string | null>(null);
  // server confirmed we're out -> forget it, so re-joining the same huddle works
  if (current === null && leftId !== null) setLeftId(null);

  // (re)connect audio after a reload or when the huddle changes
  useEffect(() => {
    // only the tab/device you joined from plays the huddle
    if (current?._id && current._id !== leftId && mic.huddleId !== current._id && joinedHere(current._id))
      void startMic(workspaceId, current._id);
    // ended for everyone, or left from another tab
    if (current === null && mic.huddleId && !mic.connecting) {
      stopMic();
      toast("The huddle has ended");
    }
  }, [current, mic.huddleId, mic.connecting, workspaceId, leftId]);

  useEffect(() => {
    if (!current) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [current]);

  if (!current || !huddle || current._id === leftId) return null;

  const onLeave = async () => {
    setLeftId(current._id);
    stopMic();
    await leave({ workspaceId });
  };

  const n = huddle.participants.length;
  const here = mic.huddleId === current._id;
  return (
    <div className="m-2 rounded-xl border border-white/10 bg-[#1a1d21] p-3 text-white shadow-lg" data-huddle-bar>
      <div className="flex items-center gap-x-1.5 text-[13px]">
        <Headphones className="size-4 shrink-0 text-[#2bac76]" />
        <span className="truncate font-bold">{current.label}</span>
        <RecordingBadge workspaceId={workspaceId} />
        <span className="ml-auto shrink-0 text-xs tabular-nums text-white/60">{elapsed(huddle._creationTime, now)}</span>
      </div>
      <div className="mt-2.5 flex items-center gap-x-2">
        <div className="flex -space-x-1.5">
          {huddle.participants.slice(0, 5).map((p) => (
            <Avatar
              key={p.memberId}
              className={cn(
                "size-7 rounded-md ring-2 ring-[#1a1d21] transition-shadow",
                (mic.speaking.includes(p.memberId) || (p.memberId === me?._id && !mic.muted && mic.level > 0.06)) &&
                  "ring-[#2bac76]"
              )}
              title={p.user.name}
            >
              <AvatarImage src={p.user.image} />
              <AvatarFallback className="rounded-md bg-[#1d9bd1] text-xs font-bold text-white">
                {p.user.name?.charAt(0).toUpperCase()}
              </AvatarFallback>
            </Avatar>
          ))}
        </div>
        <span className="truncate text-xs text-white/60">{n === 1 ? "Just you" : `${n} people`}</span>
        {mic.videos.some((v) => v.source === "screen") && (
          <Link
            href={`/workspace/${workspaceId}/huddle`}
            className="ml-auto flex shrink-0 items-center gap-1 rounded-full bg-[#2bac76] px-2 py-0.5 text-[11px] font-bold text-white"
          >
            <MonitorUp className="size-3" /> Watch
          </Link>
        )}
      </div>
      {!here && !mic.connecting && (
        <div className="mt-2.5 flex items-center gap-2 text-[11px] text-white/70">
          <span>In this huddle on another device.</span>
          <button
            onClick={() => void startMic(workspaceId, current._id)}
            className="ml-auto shrink-0 rounded-full bg-white/15 px-2.5 py-0.5 font-bold text-white hover:bg-white/25"
          >
            Join here
          </button>
        </div>
      )}
      {mic.connecting && <p className="mt-2.5 text-[11px] text-white/60">Connecting audio…</p>}
      {mic.error && <p className="mt-2.5 text-[11px] text-amber-300">Audio: {mic.error}</p>}
      <div className="mt-3 flex items-center gap-x-1.5">
        <button
          onClick={toggleMute}
          disabled={!!mic.error || !here || audioOff}
          aria-label={mic.muted ? "Unmute mic" : "Mute mic"}
          title={audioOff ? "An admin turned microphones off" : mic.muted ? "Unmute mic" : "Mute mic"}
          className={cn(
            "flex size-8 items-center justify-center rounded-full transition disabled:opacity-40",
            mic.muted ? "bg-[#fff] text-[#1a1d21] hover:bg-[#fff]/90" : "bg-white/10 text-white hover:bg-white/20"
          )}
        >
          {mic.muted ? <MicOff className="size-4" /> : <Mic className="size-4" />}
        </button>
        <Hint label="Open huddle" side="top">
          <Link
            href={`/workspace/${workspaceId}/huddle`}
            aria-label="Open huddle"
            className="flex size-8 items-center justify-center rounded-full bg-white/10 text-white transition hover:bg-white/20"
          >
            <Maximize2 className="size-4" />
          </Link>
        </Hint>
        <button
          onClick={onLeave}
          className="ml-auto flex h-8 items-center gap-x-1.5 rounded-full bg-[#e01e5a] px-3 text-xs font-bold hover:bg-[#c41a4f]"
        >
          <PhoneOff className="size-3.5" /> Leave
        </button>
      </div>
    </div>
  );
};
