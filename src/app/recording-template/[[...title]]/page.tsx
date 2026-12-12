"use client";

// The page LiveKit Egress opens and films when a huddle is recorded
// (RECORDING_TEMPLATE_URL). Egress adds ?url=&token= for a hidden recorder
// participant (replacing any query), so the server puts the title in the path:
// /recording-template/%23general. Unlike LiveKit's stock template it
// also shows people without a camera: a coloured avatar with their name and a
// green ring while they talk, so an audio-only huddle isn't a black video.
// Screen shares get the big area with everyone in a strip beside it.
// Protocol: console.log("START_RECORDING") once ready, "END_RECORDING" when
// the huddle is over.

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Room, RoomEvent, Track, type Participant, type RemoteTrack } from "livekit-client";

type Tile = {
  id: string;
  name: string;
  speaking: boolean;
  muted: boolean;
  camera: Track | null;
  screen: Track | null;
};

const COLORS = ["#e01e5a", "#2bac76", "#36c5f0", "#ecb22e", "#4a154b", "#1264a3", "#e8912d", "#7c3085"];
const colorOf = (id: string) => COLORS[[...id].reduce((a, c) => a + c.charCodeAt(0), 0) % COLORS.length];

function tilesOf(room: Room): Tile[] {
  // the recorder itself is a hidden participant, so remote = the people in the huddle
  return [...room.remoteParticipants.values()].map((p: Participant) => {
    const pub = (s: Track.Source) => p.getTrackPublication(s);
    const cam = pub(Track.Source.Camera);
    const scr = pub(Track.Source.ScreenShare);
    return {
      id: p.identity,
      name: p.name || p.identity,
      speaking: p.isSpeaking,
      muted: !p.isMicrophoneEnabled,
      camera: cam?.track && !cam.isMuted ? cam.track : null,
      screen: scr?.track && !scr.isMuted ? scr.track : null,
    };
  });
}

function Video({ track, contain }: { track: Track; contain?: boolean }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    track.attach(el);
    return () => {
      track.detach(el);
    };
  }, [track]);
  return <video ref={ref} autoPlay muted playsInline style={{ width: "100%", height: "100%", objectFit: contain ? "contain" : "cover" }} />;
}

function Person({ t, small }: { t: Tile; small?: boolean }) {
  return (
    <div
      style={{
        position: "relative",
        background: "#222529",
        borderRadius: 14,
        overflow: "hidden",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        boxShadow: t.speaking ? "inset 0 0 0 4px #2bac76" : "inset 0 0 0 1px rgba(255,255,255,0.08)",
        transition: "box-shadow 150ms",
        minHeight: 0,
      }}
    >
      {t.camera ? (
        <Video track={t.camera} />
      ) : (
        <div
          style={{
            width: small ? 64 : 140,
            height: small ? 64 : 140,
            borderRadius: "50%",
            background: colorOf(t.id),
            color: "#fff",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            fontSize: small ? 28 : 60,
            fontWeight: 800,
            boxShadow: t.speaking ? "0 0 0 6px rgba(43,172,118,0.55)" : "none",
            transition: "box-shadow 150ms",
          }}
        >
          {t.name.charAt(0).toUpperCase()}
        </div>
      )}
      <span
        style={{
          position: "absolute",
          left: 12,
          bottom: 10,
          maxWidth: "85%",
          padding: "3px 10px",
          borderRadius: 8,
          background: "rgba(0,0,0,0.6)",
          color: "#fff",
          fontSize: small ? 13 : 16,
          fontWeight: 700,
          whiteSpace: "nowrap",
          overflow: "hidden",
          textOverflow: "ellipsis",
        }}
      >
        {t.muted ? "🔇 " : ""}
        {t.name}
      </span>
    </div>
  );
}

const noSubscribe = () => () => {};
function titleFromUrl() {
  const seg = location.pathname.split("/")[2];
  try {
    return (seg && decodeURIComponent(seg)) || new URLSearchParams(location.search).get("title") || "Huddle";
  } catch {
    return "Huddle";
  }
}

/** columns for n tiles on a 16:9 canvas */
const cols = (n: number) => (n <= 1 ? 1 : n <= 4 ? 2 : n <= 9 ? 3 : 4);

export default function RecordingTemplate() {
  const [tiles, setTiles] = useState<Tile[]>([]);
  // from the path, on the client (the server render shows the default)
  const title = useSyncExternalStore(noSubscribe, titleFromUrl, () => "Huddle");
  const [now, setNow] = useState(() => new Date());
  const audio = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const q = new URLSearchParams(location.search);
    const url = q.get("url");
    const token = q.get("token");
    if (!url || !token) return;
    const room = new Room({ adaptiveStream: false, dynacast: false });
    const sync = () => setTiles(tilesOf(room));
    // remote audio must play in the page: egress records what the page plays
    const onTrack = (track: RemoteTrack) => {
      if (track.kind === Track.Kind.Audio && audio.current) audio.current.appendChild(track.attach());
      sync();
    };
    const onGone = (track: RemoteTrack) => {
      track.detach().forEach((el) => el.remove());
      sync();
    };
    room
      .on(RoomEvent.TrackSubscribed, onTrack)
      .on(RoomEvent.TrackUnsubscribed, onGone)
      .on(RoomEvent.TrackMuted, sync)
      .on(RoomEvent.TrackUnmuted, sync)
      .on(RoomEvent.ParticipantConnected, sync)
      .on(RoomEvent.ParticipantDisconnected, sync)
      .on(RoomEvent.ActiveSpeakersChanged, sync)
      .on(RoomEvent.Disconnected, () => console.log("END_RECORDING"));
    let started = false;
    room
      .connect(url, token, { autoSubscribe: true })
      .then(() => {
        sync();
        // give the first frames a moment to paint, then tell egress to roll
        setTimeout(() => {
          if (!started) {
            started = true;
            console.log("START_RECORDING");
          }
        }, 500);
      })
      .catch((e) => console.error("recording template: connect failed", e));
    const clock = setInterval(() => setNow(new Date()), 1000);
    return () => {
      clearInterval(clock);
      void room.disconnect();
    };
  }, []);

  const sharer = tiles.find((t) => t.screen);
  const n = Math.max(tiles.length, 1);
  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        background: "#1a1d21",
        color: "#fff",
        fontFamily: "Lato, 'Segoe UI', system-ui, sans-serif",
        display: "flex",
        flexDirection: "column",
        padding: 18,
        gap: 14,
        boxSizing: "border-box",
      }}
    >
      <header style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 18, fontWeight: 700 }}>
        <span style={{ width: 10, height: 10, borderRadius: "50%", background: "#e01e5a" }} />
        <span>OpenPing</span>
        <span style={{ opacity: 0.5 }}>·</span>
        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {title}
        </span>
        <span suppressHydrationWarning style={{ marginLeft: "auto", opacity: 0.6, fontWeight: 400, fontVariantNumeric: "tabular-nums" }}>
          {now.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "medium" })}
        </span>
      </header>
      {sharer ? (
        <div style={{ flex: 1, minHeight: 0, display: "flex", gap: 14 }}>
          <div style={{ flex: 1, minWidth: 0, background: "#000", borderRadius: 14, overflow: "hidden" }}>
            <Video track={sharer.screen!} contain />
          </div>
          <div style={{ width: 240, display: "grid", gridAutoRows: 150, gap: 10, alignContent: "start", overflow: "hidden" }}>
            {tiles.map((t) => (
              <Person key={t.id} t={t} small />
            ))}
          </div>
        </div>
      ) : (
        <div
          style={{
            flex: 1,
            minHeight: 0,
            display: "grid",
            gap: 14,
            gridTemplateColumns: `repeat(${cols(n)}, 1fr)`,
            gridAutoRows: "1fr",
          }}
        >
          {tiles.length === 0 ? (
            <div style={{ display: "flex", alignItems: "center", justifyContent: "center", opacity: 0.6, fontSize: 20 }}>
              Waiting for people to join…
            </div>
          ) : (
            tiles.map((t) => <Person key={t.id} t={t} />)
          )}
        </div>
      )}
      <div ref={audio} style={{ display: "none" }} />
    </div>
  );
}
