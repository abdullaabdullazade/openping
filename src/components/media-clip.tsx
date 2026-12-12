"use client";

// Slack-style audio + video clips in messages.
// Audio: round play button, waveform (real peaks, decoded once the card is on
// screen and cached per URL), elapsed/total time, 1x/1.5x/2x speed.
// Video: rounded inline player.

import { memo, useEffect, useRef, useState } from "react";
import { Download, Pause, Play } from "lucide-react";

import { cn } from "@/lib/utils";
import type { FileInfo } from "@/lib/backend/types";

const BARS = 48;
const peaksCache = new Map<string, number[]>();

const fmt = (s: number) => {
  if (!Number.isFinite(s) || s < 0) s = 0;
  const t = Math.round(s);
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`;
};

async function loadPeaks(url: string): Promise<{ peaks: number[]; duration: number }> {
  const buf = await (await fetch(url, { credentials: "include" })).arrayBuffer();
  const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new Ctx();
  try {
    const audio = await ctx.decodeAudioData(buf);
    const data = audio.getChannelData(0);
    const step = Math.max(1, Math.floor(data.length / BARS));
    const peaks: number[] = [];
    for (let i = 0; i < BARS; i++) {
      let max = 0;
      for (let j = i * step; j < Math.min(data.length, (i + 1) * step); j += 16) max = Math.max(max, Math.abs(data[j]));
      peaks.push(max);
    }
    const top = Math.max(...peaks, 0.01);
    return { peaks: peaks.map((p) => Math.max(0.08, p / top)), duration: audio.duration };
  } finally {
    void ctx.close();
  }
}

const durCache = new Map<string, number>();

export const AudioClip = memo(({ file }: { file: FileInfo }) => {
  const ref = useRef<HTMLAudioElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const [peaks, setPeaks] = useState<number[] | null>(() => peaksCache.get(file.url) ?? null);
  const [duration, setDuration] = useState(() => durCache.get(file.url) ?? 0);
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [rate, setRate] = useState(1);

  // decode the waveform only once the clip scrolls into view
  useEffect(() => {
    if (peaks || !box.current) return;
    let live = true;
    const io = new IntersectionObserver(([e]) => {
      if (!e.isIntersecting) return;
      io.disconnect();
      loadPeaks(file.url)
        .then(({ peaks, duration }) => {
          peaksCache.set(file.url, peaks);
          durCache.set(file.url, duration);
          if (live) {
            setPeaks(peaks);
            setDuration(duration);
          }
        })
        .catch(() => live && setPeaks(Array.from({ length: BARS }, (_, i) => 0.3 + 0.25 * Math.abs(Math.sin(i * 1.7)))));
    });
    io.observe(box.current);
    return () => {
      live = false;
      io.disconnect();
    };
  }, [file.url, peaks]);

  const toggle = () => {
    const a = ref.current;
    if (!a) return;
    if (a.paused) {
      // only one clip plays at a time, like Slack
      document.querySelectorAll<HTMLAudioElement>("audio[data-clip]").forEach((x) => x !== a && x.pause());
      void a.play();
    } else a.pause();
  };
  const seek = (e: React.MouseEvent<HTMLDivElement>) => {
    const a = ref.current;
    if (!a || !duration) return;
    const r = e.currentTarget.getBoundingClientRect();
    a.currentTime = ((e.clientX - r.left) / r.width) * duration;
    setTime(a.currentTime);
  };
  const progress = duration ? time / duration : 0;

  return (
    <div
      ref={box}
      data-audio-clip
      className="group/clip mt-1 flex w-full max-w-[400px] items-center gap-3 rounded-xl border border-[#dddddd] bg-white px-3 py-2.5"
    >
      <audio
        ref={ref}
        data-clip
        src={file.url}
        preload="none"
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => {
          setPlaying(false);
          setTime(0);
        }}
        onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
        onLoadedMetadata={(e) => Number.isFinite(e.currentTarget.duration) && setDuration(e.currentTarget.duration)}
      />
      <button
        type="button"
        onClick={toggle}
        aria-label={playing ? "Pause clip" : "Play clip"}
        className="flex size-9 shrink-0 items-center justify-center rounded-full bg-[#1d1c1d] text-white hover:bg-black"
      >
        {playing ? <Pause className="size-4 fill-current" /> : <Play className="ml-0.5 size-4 fill-current" />}
      </button>
      <div className="flex h-8 min-w-0 flex-1 cursor-pointer items-center gap-[2px] overflow-hidden" onClick={seek} role="slider" aria-label="Seek" aria-valuenow={Math.round(time)}>
        {(peaks ?? Array.from({ length: BARS }, () => 0.15)).map((p, i) => (
          <span
            key={i}
            className={cn("min-w-[2px] max-w-[3px] flex-1 rounded-full", i / BARS < progress ? "bg-[#1264a3]" : "bg-[#1d1c1d]/25")}
            style={{ height: `${Math.round(p * 100)}%` }}
          />
        ))}
      </div>
      <span className="w-9 shrink-0 text-right text-xs tabular-nums text-[#616061]">
        {fmt(playing || time ? time : duration)}
      </span>
      <button
        type="button"
        onClick={() => {
          const next = rate === 1 ? 1.5 : rate === 1.5 ? 2 : 1;
          setRate(next);
          if (ref.current) ref.current.playbackRate = next;
        }}
        className="h-6 shrink-0 rounded-full border border-[#dddddd] px-1.5 text-[11px] font-bold text-[#616061] hover:bg-[#f8f8f8]"
        aria-label="Playback speed"
      >
        {rate}x
      </button>
      <a
        href={file.url}
        download={file.name}
        aria-label="Download clip"
        className="hidden size-6 shrink-0 items-center justify-center rounded text-[#616061] hover:bg-[#f8f8f8] group-hover/clip:flex"
      >
        <Download className="size-4" />
      </a>
    </div>
  );
});
AudioClip.displayName = "AudioClip";

export const VideoClip = memo(({ file }: { file: FileInfo }) => (
  <div className="mt-1 w-full max-w-[400px] overflow-hidden rounded-xl border border-[#dddddd] bg-black" data-video-clip>
    {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
    <video
      src={file.url}
      controls
      preload="metadata"
      playsInline
      className="block max-h-[300px] w-full"
      onLoadedMetadata={(e) => {
        // recorded webm has no duration in its header: seek to the end once so the player learns it
        const el = e.currentTarget;
        if (el.duration !== Infinity) return;
        el.ontimeupdate = () => {
          el.ontimeupdate = null;
          el.currentTime = 0;
        };
        el.currentTime = 1e9;
      }}
    />
  </div>
));
VideoClip.displayName = "VideoClip";
