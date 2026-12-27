"use client";

// Huddle audio.
// Server mode: joins the huddle's room on the self-hosted LiveKit SFU, so
// participants hear each other. Mock mode: local microphone only.

import type { LocalTrack, Room, Track } from "livekit-client";
import { BACKEND_MODE } from "@/lib/backend/mode";
import { rpc } from "@/lib/backend/remote";

type State = {
  huddleId: string | null;
  connecting: boolean;
  muted: boolean;
  level: number; // mock mode: local mic level 0..1
  speaking: string[]; // server mode: member ids currently talking
  error: string | null;
  /** you joined this huddle from another device/tab, so audio isn't here */
  elsewhere: boolean;
  /** I'm sharing my screen / my camera is on */
  sharing: boolean;
  camera: boolean;
  /** video tiles (screens + cameras, mine included); bumps when they change */
  videos: VideoTile[];
  /** member ids (LiveKit identities) whose microphone is off */
  mutedIds: string[];
  /** emoji reactions flying over someone's tile (gone after a few seconds) */
  reactions: HuddleReaction[];
  /** the huddle's chat (sent over the call, so it lasts as long as the call) */
  chat: HuddleChat[];
  /** ids of chat messages pinned to the top of the huddle chat (newest last) */
  pinned: string[];
};

export type HuddleReaction = { key: string; identity: string; emoji: string };
/** `id` is the same on every participant's device (sender + send time), so pins match up */
export type HuddleChat = { key: string; id: string; identity: string; text: string; at: number };

export type VideoTile = {
  key: string;
  identity: string;
  source: "screen" | "camera";
  local: boolean;
  track: Track;
};

const initial: State = {
  huddleId: null,
  connecting: false,
  muted: false,
  level: 0,
  speaking: [],
  error: null,
  elsewhere: false,
  sharing: false,
  camera: false,
  videos: [],
  mutedIds: [],
  reactions: [],
  chat: [],
  pinned: [],
};
let state: State = initial;
const listeners = new Set<() => void>();
const set = (patch: Partial<State>) => {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
};

export const micStore = {
  subscribe(l: () => void) {
    listeners.add(l);
    return () => void listeners.delete(l);
  },
  get: () => state,
  server: (): State => initial,
};

// LiveKit is a third of the page's JavaScript, so it loads apart from the page:
// in the background once the page is idle (preloadHuddle), so that joining a
// call finds it ready.
let livekit: Promise<typeof import("livekit-client")> | null = null;
const loadLiveKit = () =>
  (livekit ??= import("livekit-client").catch((e) => {
    livekit = null; // offline just then: the next call tries again
    throw e;
  }));
export const preloadHuddle = () => {
  if (BACKEND_MODE === "server") loadLiveKit().catch(() => {});
};

let room: Room | null = null;
let stream: MediaStream | null = null;
let ctx: AudioContext | null = null;
let raf = 0;
let gen = 0; // bumps on every start/stop so stale async results are ignored

const errMsg = (e: unknown) => (e instanceof Error ? e.message : "Microphone unavailable");

// Like Slack, a huddle plays on the device you joined it from. Remember that
// per tab, so other tabs/devices of the same person don't grab the audio.
const HERE = "openping.huddleHere";
export const joinedHere = (huddleId: string) => {
  try {
    return sessionStorage.getItem(HERE) === huddleId;
  } catch {
    return false;
  }
};
const markHere = (huddleId: string | null) => {
  try {
    if (huddleId) sessionStorage.setItem(HERE, huddleId);
    else sessionStorage.removeItem(HERE);
  } catch {
    /* private mode */
  }
};

/** Connect audio for a huddle (no-op if already connected to it). */
export async function startMic(workspaceId: string, huddleId: string) {
  if (state.huddleId === huddleId || state.connecting) return;
  stopMic();
  markHere(huddleId);
  const my = ++gen;
  set({ huddleId, connecting: true, error: null, muted: false, elsewhere: false });
  try {
    if (BACKEND_MODE === "server") await connectLiveKit(workspaceId, my);
    else await startLocal();
  } catch (e) {
    if (my === gen) set({ error: errMsg(e), muted: true });
  }
  if (my === gen) set({ connecting: false });
}

async function connectLiveKit(workspaceId: string, my: number) {
  const [{ DisconnectReason, Room, RoomEvent, Track }, { url, token, audio }] = await Promise.all([
    loadLiveKit(),
    rpc<{ url: string; token: string; audio: boolean }>("huddles.token", { workspaceId }),
  ]);
  if (my !== gen) return; // left while it was connecting: don't open the microphone
  // receive video at the size it is shown (none while hidden), and send only
  // the sizes someone watches
  const r = new Room({ adaptiveStream: { pixelDensity: "screen" }, dynacast: true });
  room = r;
  r.on(RoomEvent.TrackSubscribed, (track, _pub, participant) => {
    if (track.kind === Track.Kind.Video) {
      addVideo(track, participant.identity, false);
      return;
    }
    if (track.kind !== Track.Kind.Audio) return;
    const el = track.attach();
    el.dataset.huddle = "1";
    document.body.appendChild(el);
  });
  r.on(RoomEvent.TrackUnsubscribed, (track) => {
    if (track.kind === Track.Kind.Video) removeVideo(track);
    track.detach().forEach((el) => el.remove());
  });
  // my own screen / camera show up in the huddle window too
  r.on(RoomEvent.LocalTrackPublished, (pub) => {
    if (pub.track && pub.track.kind === Track.Kind.Video) addVideo(pub.track, r.localParticipant.identity, true);
  });
  r.on(RoomEvent.LocalTrackUnpublished, (pub) => {
    if (pub.track) removeVideo(pub.track);
    if (pub.source === Track.Source.ScreenShare) set({ sharing: false });
    if (pub.source === Track.Source.Camera) set({ camera: false });
  });
  // who has their mic off (for the muted icon on their tile)
  const syncMuted = () => {
    const ids: string[] = [];
    r.remoteParticipants.forEach((p) => {
      if (!p.isMicrophoneEnabled) ids.push(p.identity);
    });
    if (!r.localParticipant.isMicrophoneEnabled) ids.push(r.localParticipant.identity);
    set({ mutedIds: ids });
  };
  r.on(RoomEvent.TrackMuted, syncMuted);
  r.on(RoomEvent.TrackUnmuted, syncMuted);
  r.on(RoomEvent.TrackPublished, syncMuted);
  r.on(RoomEvent.TrackUnpublished, syncMuted);
  r.on(RoomEvent.ParticipantConnected, syncMuted);
  r.on(RoomEvent.ParticipantDisconnected, syncMuted);
  r.on(RoomEvent.LocalTrackPublished, syncMuted);
  r.on(RoomEvent.DataReceived, (payload, participant) => {
    if (!participant) return;
    try {
      onData(JSON.parse(new TextDecoder().decode(payload)), participant.identity);
    } catch {
      /* not ours */
    }
  });
  r.on(RoomEvent.ActiveSpeakersChanged, (speakers) => set({ speaking: speakers.map((s) => s.identity) }));
  r.on(RoomEvent.Disconnected, (reason) => {
    if (room !== r) return;
    if (reason === DisconnectReason.DUPLICATE_IDENTITY) {
      // you joined from another device: hand the huddle over to it
      markHere(null);
      stopMic();
      set({ elsewhere: true });
      return;
    }
    set({ speaking: [] });
  });
  await r.connect(url, token);
  if (my !== gen) return void r.disconnect();
  if (!audio) {
    set({ muted: true }); // an admin turned microphones off
  } else {
    try {
      await r.localParticipant.setMicrophoneEnabled(true);
    } catch (e) {
      set({ error: errMsg(e), muted: true });
    }
  }
  syncMuted();
}

async function startLocal() {
  stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  ctx = new AudioContext();
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 256;
  ctx.createMediaStreamSource(stream).connect(analyser);
  const buf = new Uint8Array(analyser.frequencyBinCount);
  const tick = () => {
    analyser.getByteFrequencyData(buf);
    const level = state.muted ? 0 : buf.reduce((a, b) => a + b, 0) / buf.length / 255;
    if (Math.abs(level - state.level) > 0.01) set({ level });
    raf = requestAnimationFrame(tick);
  };
  tick();
}

export async function toggleMute() {
  const muted = !state.muted;
  set({ muted, level: muted ? 0 : state.level });
  if (room) {
    try {
      await room.localParticipant.setMicrophoneEnabled(!muted);
      const me = room.localParticipant.identity;
      set({ mutedIds: muted ? [...state.mutedIds.filter((x) => x !== me), me] : state.mutedIds.filter((x) => x !== me) });
    } catch (e) {
      set({ error: errMsg(e), muted: true });
    }
  }
  stream?.getAudioTracks().forEach((t) => (t.enabled = !muted));
}

function addVideo(track: Track, identity: string, local: boolean) {
  const source = (track.source as string) === "screen_share" ? "screen" : "camera";
  const key = track.sid ?? `${identity}:${source}:${local}`;
  set({ videos: [...state.videos.filter((v) => v.key !== key), { key, identity, source, local, track }] });
}
function removeVideo(track: Track) {
  set({ videos: state.videos.filter((v) => v.track !== track) });
}

/** Slack's "Share screen" in a huddle */
export async function toggleScreenShare() {
  if (!room) return;
  const next = !state.sharing;
  try {
    await room.localParticipant.setScreenShareEnabled(next, { audio: false });
    set({ sharing: next });
  } catch (e) {
    // the person cancelled the browser's "choose what to share" dialog
    if (!(e instanceof Error && /NotAllowed|Permission|cancel/i.test(e.name + e.message))) set({ error: errMsg(e) });
    set({ sharing: false });
  }
}

/** An admin turned microphones / cameras off: let go of the device, too. */
export async function applyHuddlePolicy(policy: { audio: boolean; video: boolean }) {
  const r = room;
  if (!r) return;
  const { Track } = await loadLiveKit();
  const release = async (source: Track.Source) => {
    const track = r.localParticipant.getTrackPublication(source)?.track;
    if (track) await r.localParticipant.unpublishTrack(track as LocalTrack, true).catch(() => track.stop());
  };
  if (!policy.audio && !state.muted) {
    set({ muted: true });
    await release(Track.Source.Microphone);
  }
  if (!policy.video && state.camera) {
    set({ camera: false });
    await release(Track.Source.Camera);
  }
}

/** Slack's huddle "Turn on video" */
export async function toggleCamera() {
  if (!room) return;
  const next = !state.camera;
  try {
    await room.localParticipant.setCameraEnabled(next);
    set({ camera: next });
  } catch (e) {
    set({ camera: false, error: errMsg(e) });
  }
}

type Data = { t: "r"; e: string } | { t: "c"; text: string; at: number } | { t: "p"; id: string; on: boolean };
let seq = 0;
function onData(d: Data, identity: string) {
  const key = `${identity}:${++seq}`;
  if (d.t === "r" && typeof d.e === "string" && d.e.length <= 16) {
    set({ reactions: [...state.reactions.slice(-30), { key, identity, emoji: d.e }] });
    setTimeout(() => set({ reactions: state.reactions.filter((r) => r.key !== key) }), 3500);
  } else if (d.t === "c" && typeof d.text === "string" && d.text.trim()) {
    const at = d.at || Date.now();
    set({ chat: [...state.chat, { key, id: `${identity}:${at}`, identity, text: d.text.slice(0, 4000), at }] });
  } else if (d.t === "p" && typeof d.id === "string" && d.id.length <= 200) {
    const rest = state.pinned.filter((x) => x !== d.id);
    set({ pinned: d.on ? [...rest, d.id].slice(-20) : rest });
  }
}
async function send(d: Data) {
  if (!room) return;
  onData(d, room.localParticipant.identity);
  await room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify(d)), { reliable: true });
}
/** Slack's huddle emoji reactions */
export const sendReaction = (emoji: string) => send({ t: "r", e: emoji });
/** Slack's huddle chat */
export const sendHuddleChat = (text: string) => send({ t: "c", text: text.trim(), at: Date.now() });
/** pin / unpin a huddle chat message for everyone in the call */
export const pinHuddleChat = (id: string, on: boolean) => send({ t: "p", id, on });

export function stopMic() {
  gen++;
  cancelAnimationFrame(raf);
  void room?.disconnect();
  room = null;
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  void ctx?.close();
  ctx = null;
  document.querySelectorAll("audio[data-huddle]").forEach((el) => el.remove());
  state = { ...initial };
  listeners.forEach((l) => l());
}
