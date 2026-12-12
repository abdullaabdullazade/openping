"use client";

// Notification sound, synthesised with WebAudio so no audio file has to be
// shipped: a soft two-note wooden "knock" in the spirit of Slack's default
// ("Knock Brush"). Can be switched off from the account menu.

import { useSyncExternalStore } from "react";

const KEY = "openping.sound";
const listeners = new Set<() => void>();

export const isSoundOn = () => typeof localStorage === "undefined" || localStorage.getItem(KEY) !== "off";

export function setSoundOn(on: boolean) {
  localStorage.setItem(KEY, on ? "on" : "off");
  listeners.forEach((l) => l());
}

export const useSoundOn = () =>
  useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    isSoundOn,
    () => true
  );

let ctx: AudioContext | null = null;
const audio = () => {
  if (typeof window === "undefined") return null;
  if (!ctx) {
    const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) return null;
    ctx = new AC();
  }
  return ctx;
};

// Browsers start audio suspended until the user interacts with the page.
if (typeof window !== "undefined") {
  const unlock = () => {
    void audio()?.resume();
    window.removeEventListener("pointerdown", unlock);
    window.removeEventListener("keydown", unlock);
  };
  window.addEventListener("pointerdown", unlock);
  window.addEventListener("keydown", unlock);
}

function knock(c: AudioContext, at: number, freq: number, gain: number) {
  // body of the knock: a quickly decaying sine with a slight downward bend
  const osc = c.createOscillator();
  const g = c.createGain();
  osc.type = "sine";
  osc.frequency.setValueAtTime(freq, at);
  osc.frequency.exponentialRampToValueAtTime(freq * 0.82, at + 0.12);
  g.gain.setValueAtTime(0.0001, at);
  g.gain.exponentialRampToValueAtTime(gain, at + 0.006);
  g.gain.exponentialRampToValueAtTime(0.0001, at + 0.22);
  osc.connect(g).connect(c.destination);
  osc.start(at);
  osc.stop(at + 0.25);

  // the "brush": a very short filtered noise tick on the attack
  const len = Math.floor(c.sampleRate * 0.03);
  const buf = c.createBuffer(1, len, c.sampleRate);
  const data = buf.getChannelData(0);
  for (let i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / len);
  const noise = c.createBufferSource();
  noise.buffer = buf;
  const bp = c.createBiquadFilter();
  bp.type = "bandpass";
  bp.frequency.value = freq * 3;
  bp.Q.value = 1.2;
  const ng = c.createGain();
  ng.gain.value = gain * 0.35;
  noise.connect(bp).connect(ng).connect(c.destination);
  noise.start(at);
}

let lastPlayed = 0;

/** Plays the notification sound (at most once per 600ms; respects the setting). */
export function playNotificationSound(force = false) {
  if (!force && !isSoundOn()) return;
  const now = Date.now();
  if (now - lastPlayed < 600) return;
  lastPlayed = now;
  const c = audio();
  if (!c) return;
  void c.resume().then(() => {
    const t = c.currentTime + 0.01;
    knock(c, t, 740, 0.35);
    knock(c, t + 0.11, 988, 0.28);
  });
}
