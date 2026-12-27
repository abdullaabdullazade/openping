"use client";

// The huddle call view (full main area, Discord-style): a tile per person —
// their camera when it's on, otherwise their avatar; a green ring while they
// talk and a muted icon when their mic is off. A shared screen takes the stage
// with everyone in a strip underneath. Controls sit centred at the bottom.

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import { ArrowLeft, Headphones, MessageSquare, Mic, MicOff, MonitorUp, PhoneOff, Pin, PinOff, SendHorizontal, Smile, Video, VideoOff, X } from "lucide-react";

import { smallPicture } from "@/lib/picture";
import { cn } from "@/lib/utils";
import { Hint } from "@/components/hint";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useCurrentHuddle, useHuddle, useHuddlePolicy, useLeaveHuddle } from "@/features/extra/api";
import { EndHuddleButton } from "./end-huddle";
import { useCurrentMember } from "@/features/members/api/use-current-member";
import { useWorkspaceId } from "@/hooks/use-workspace-id";
import {
  micStore,
  pinHuddleChat,
  sendHuddleChat,
  sendReaction,
  startMic,
  stopMic,
  toggleCamera,
  toggleMute,
  toggleScreenShare,
  type HuddleChat,
  type HuddleReaction,
  type VideoTile,
} from "./mic";
import { RecordButton, RecordingBadge } from "./recording";

const QUICK_REACTIONS = ["👋", "👍", "🎉", "😂", "❤️", "👏", "🙌", "🔥", "😮", "✅"];

type Person = { memberId: string; user: { name?: string; image?: string } };

const COLORS = ["#1d9bd1", "#e8912d", "#2bac76", "#e01e5a", "#4a154b", "#36c5f0"];
const colorOf = (id: string) => COLORS[[...id].reduce((a, c) => a + c.charCodeAt(0), 0) % COLORS.length];

function VideoEl({ v, cover }: { v: VideoTile; cover: boolean }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    v.track.attach(el);
    return () => {
      v.track.detach(el);
    };
  }, [v.track]);
  return (
    <video
      ref={ref}
      autoPlay
      playsInline
      muted
      data-video-tile={v.source}
      className={cn("absolute inset-0 size-full", cover ? "object-cover" : "object-contain", v.local && v.source === "camera" && "-scale-x-100")}
    />
  );
}

function PersonTile({
  p,
  camera,
  speaking,
  muted,
  isMe,
  small,
  reactions,
}: {
  p: Person;
  camera?: VideoTile;
  speaking: boolean;
  muted: boolean;
  isMe: boolean;
  small?: boolean;
  reactions: HuddleReaction[];
}) {
  const name = p.user.name ?? "Someone";
  return (
    <div
      className={cn(
        "relative flex aspect-video items-center justify-center overflow-hidden rounded-xl bg-[#2c2d30] transition-shadow",
        speaking ? "shadow-[0_0_0_3px_#2bac76]" : "shadow-[0_0_0_1px_rgba(255,255,255,0.06)]"
      )}
      data-huddle-person={p.memberId}
      data-speaking={speaking || undefined}
    >
      {camera ? (
        <VideoEl v={camera} cover />
      ) : p.user.image ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={smallPicture(p.user.image, 720)} alt="" className={cn("rounded-full object-cover", small ? "size-12" : "size-24")} />
      ) : (
        <span
          className={cn("flex items-center justify-center rounded-full font-bold text-white", small ? "size-12 text-xl" : "size-24 text-4xl")}
          style={{ backgroundColor: colorOf(p.memberId) }}
        >
          {name.charAt(0).toUpperCase()}
        </span>
      )}
      <span className="absolute bottom-2 left-2 flex max-w-[80%] items-center gap-1 rounded-md bg-black/60 px-2 py-0.5 text-[12px] font-bold text-white">
        {muted && <MicOff className="size-3.5 shrink-0 text-[#e01e5a]" aria-label="Muted" />}
        <span className="truncate">{isMe ? `${name} (you)` : name}</span>
      </span>
      {reactions.map((r, i) => (
        <span
          key={r.key}
          data-huddle-reaction={r.emoji}
          className={cn("pointer-events-none absolute bottom-6 os-huddle-react", small ? "text-3xl" : "text-5xl")}
          style={{ left: `${45 + ((i * 17) % 30) - 15}%` }}
        >
          {r.emoji}
        </span>
      ))}
    </div>
  );
}

function ChatPanel({
  chat,
  pinned,
  people,
  onClose,
}: {
  chat: HuddleChat[];
  pinned: string[];
  people: Person[];
  onClose: () => void;
}) {
  const [text, setText] = useState("");
  const end = useRef<HTMLDivElement>(null);
  // braces matter: newer browsers return a Promise from scrollIntoView, and an
  // effect must return nothing or a clean-up function
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [chat.length]);
  const nameOf = (id: string) => people.find((p) => p.memberId === id)?.user.name ?? "Someone";
  const isPinned = (id: string) => pinned.includes(id);
  // newest pin first; pins of messages sent before you joined aren't on this device
  const pins = [...pinned].reverse().flatMap((id) => chat.filter((m) => m.id === id));
  const jump = (id: string) =>
    document.querySelector(`[data-huddle-chat-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" });
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!text.trim()) return;
    void sendHuddleChat(text);
    setText("");
  };
  return (
    <aside className="flex w-[320px] shrink-0 flex-col border-l border-white/10 bg-[#222529]" data-huddle-chat>
      <div className="flex h-[49px] shrink-0 items-center justify-between border-b border-white/10 px-4">
        <span className="font-bold">Huddle chat</span>
        <button onClick={onClose} aria-label="Close chat" className="flex size-7 items-center justify-center rounded hover:bg-white/10">
          <X className="size-4" />
        </button>
      </div>
      {pins.length > 0 && (
        <div className="max-h-[35%] shrink-0 overflow-y-auto border-b border-white/10 bg-[#2c2f33] px-3 py-2" data-huddle-pins>
          <p className="mb-1 flex items-center gap-1 text-[11px] font-bold uppercase tracking-wide text-white/60" lang="en">
            <Pin className="size-3" /> Pinned ({pins.length})
          </p>
          {pins.map((m) => (
            <div key={m.id} className="group flex items-start gap-2 rounded px-1 py-1 hover:bg-white/5" data-huddle-pin={m.id}>
              <button onClick={() => jump(m.id)} className="min-w-0 flex-1 text-left text-[13px]">
                <span className="font-bold text-white/90">{nameOf(m.identity)}: </span>
                <span className="line-clamp-2 break-words text-white/80">{m.text}</span>
              </button>
              <button
                onClick={() => void pinHuddleChat(m.id, false)}
                aria-label="Unpin"
                title="Unpin"
                className="shrink-0 rounded p-1 text-white/50 opacity-0 hover:bg-white/10 hover:text-white group-hover:opacity-100"
              >
                <PinOff className="size-3.5" />
              </button>
            </div>
          ))}
        </div>
      )}
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3 text-[15px]">
        {chat.length === 0 && (
          <p className="pt-8 text-center text-sm text-white/50">Messages here are seen by everyone in the huddle.</p>
        )}
        {chat.map((m, i) => {
          const grouped = i > 0 && chat[i - 1].identity === m.identity && m.at - chat[i - 1].at < 5 * 60_000;
          return (
            <div
              key={m.key}
              data-huddle-chat-message
              data-huddle-chat-id={m.id}
              className={cn("group relative -mx-2 rounded px-2", isPinned(m.id) && "bg-[#e8912d]/10")}
            >
              {!grouped && (
                <div className="flex items-baseline gap-2">
                  <span className="font-bold">{nameOf(m.identity)}</span>
                  <span className="text-xs text-white/50">
                    {new Date(m.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
                  </span>
                </div>
              )}
              {isPinned(m.id) && (
                <p className="flex items-center gap-1 text-[11px] font-bold text-[#e8912d]">
                  <Pin className="size-3" /> Pinned
                </p>
              )}
              <p className="whitespace-pre-wrap break-words pr-6 text-white/90">{m.text}</p>
              <button
                onClick={() => void pinHuddleChat(m.id, !isPinned(m.id))}
                aria-label={isPinned(m.id) ? "Unpin message" : "Pin message"}
                title={isPinned(m.id) ? "Unpin for everyone" : "Pin for everyone"}
                className="absolute right-1 top-0.5 rounded p-1 text-white/50 opacity-0 hover:bg-white/10 hover:text-white focus:opacity-100 group-hover:opacity-100"
              >
                {isPinned(m.id) ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}
              </button>
            </div>
          );
        })}
        <div ref={end} />
      </div>
      <form onSubmit={submit} className="m-3 flex items-center gap-2 rounded-lg border border-white/20 bg-[#1a1d21] px-3 py-2 focus-within:border-white/50">
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Message the huddle"
          aria-label="Message the huddle"
          className="min-w-0 flex-1 bg-transparent text-[15px] text-white outline-none placeholder:text-white/40"
        />
        <button type="submit" aria-label="Send" disabled={!text.trim()} className="text-white/70 hover:text-white disabled:opacity-30">
          <SendHorizontal className="size-4" />
        </button>
      </form>
    </aside>
  );
}

const elapsed = (from: number, now: number) => {
  const s = Math.max(0, Math.floor((now - from) / 1000));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(h ? 2 : 1, "0");
  return `${h ? `${h}:` : ""}${mm}:${String(s % 60).padStart(2, "0")}`;
};

function Control({
  label,
  onClick,
  active,
  danger,
  disabled,
  children,
}: {
  label: string;
  onClick: () => void;
  active?: boolean;
  danger?: boolean;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <Hint label={label} side="top">
      <button
        type="button"
        onClick={onClick}
        disabled={disabled}
        aria-label={label}
        className={cn(
          "flex h-12 items-center justify-center rounded-full transition disabled:opacity-40",
          danger ? "gap-2 bg-[#e01e5a] px-5 font-bold text-white hover:bg-[#c41a4f]" : "w-12",
          !danger && (active ? "bg-[#fff] text-[#1a1d21] hover:bg-[#fff]/90" : "bg-white/10 text-white hover:bg-white/20")
        )}
      >
        {children}
      </button>
    </Hint>
  );
}

export function HuddleView() {
  const router = useRouter();
  const workspaceId = useWorkspaceId();
  const { data: current } = useCurrentHuddle({ workspaceId });
  const { data: huddle } = useHuddle({ channelId: current?.channelId, conversationId: current?.conversationId });
  const { data: me } = useCurrentMember({ workspaceId });
  const { mutate: leave } = useLeaveHuddle();
  const policy = useHuddlePolicy({ workspaceId });
  const audioOff = policy?.audio === false;
  const videoOff = policy?.video === false;
  const mic = useSyncExternalStore(micStore.subscribe, micStore.get, micStore.server);
  const [now, setNow] = useState(() => Date.now());
  const [chatOpen, setChatOpen] = useState(false);
  const [seenChat, setSeenChat] = useState(0);
  // closing the chat marks everything in it as read
  const toggleChat = () => {
    if (chatOpen) setSeenChat(mic.chat.length);
    setChatOpen(!chatOpen);
  };
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  const back = () => (window.history.length > 1 ? router.back() : router.push(`/workspace/${workspaceId}`));

  // the huddle ended for me while this view was open (left from the sidebar,
  // another device, or everyone left): go back to where I was
  const wasIn = useRef(false);
  useEffect(() => {
    if (current) wasIn.current = true;
    else if (current === null && wasIn.current) {
      wasIn.current = false;
      back();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current]);

  if (current === undefined) return <div className="h-full bg-[#1a1d21]" />;
  if (!current || !huddle) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 bg-[#1a1d21] text-white" data-huddle-view>
        <Headphones className="size-10 text-white/50" />
        <p className="text-lg font-bold">You&apos;re not in a huddle</p>
        <button onClick={back} className="rounded-md bg-white/10 px-4 py-2 text-sm font-bold hover:bg-white/20">
          Go back
        </button>
      </div>
    );
  }

  const here = mic.huddleId === current._id;
  const people = huddle.participants as Person[];
  const cam = (id: string) => mic.videos.find((v) => v.source === "camera" && v.identity === id);
  const screen = mic.videos.find((v) => v.source === "screen");
  const sharer = screen && people.find((p) => p.memberId === screen.identity);
  const tile = (p: Person, small?: boolean) => (
    <PersonTile
      key={p.memberId}
      p={p}
      camera={cam(p.memberId)}
      speaking={mic.speaking.includes(p.memberId)}
      muted={mic.mutedIds.includes(p.memberId) || (p.memberId === me?._id && mic.muted)}
      isMe={p.memberId === me?._id}
      small={small}
      reactions={mic.reactions.filter((r) => r.identity === p.memberId)}
    />
  );
  const cols = people.length <= 1 ? 1 : people.length <= 4 ? 2 : people.length <= 9 ? 3 : 4;

  const onLeave = async () => {
    stopMic();
    await leave({ workspaceId });
  };

  const unreadChat = chatOpen ? 0 : Math.max(0, mic.chat.length - seenChat);

  return (
    <div className="flex h-full min-h-0 bg-[#1a1d21] text-white" data-huddle-view>
    <div className="flex min-w-0 flex-1 flex-col">
      <header className="flex h-[49px] shrink-0 items-center gap-2 border-b border-white/10 px-4">
        <button onClick={back} aria-label="Back" className="flex size-7 items-center justify-center rounded hover:bg-white/10">
          <ArrowLeft className="size-4" />
        </button>
        <Headphones className="size-4 text-[#2bac76]" />
        <span className="font-bold">{current.label}</span>
        <span className="text-sm text-white/60">huddle · {elapsed(huddle._creationTime, now)}</span>
        <RecordingBadge workspaceId={workspaceId} />
        <span className="ml-auto text-sm text-white/60">
          {people.length} {people.length === 1 ? "person" : "people"}
        </span>
      </header>

      {!here && !mic.connecting && (
        <div className="flex items-center justify-center gap-3 bg-white/5 px-4 py-2 text-sm text-white/80">
          You&apos;re in this huddle on another device.
          <button
            onClick={() => void startMic(workspaceId, current._id)}
            className="rounded-full bg-white/15 px-3 py-1 font-bold text-white hover:bg-white/25"
          >
            Join here
          </button>
        </div>
      )}
      {mic.error && <p className="bg-amber-500/10 px-4 py-2 text-center text-sm text-amber-300">Audio: {mic.error}</p>}

      {(audioOff || videoOff) && (
        <p className="bg-white/5 px-4 py-2 text-center text-sm text-white/80" data-huddle-policy>
          An admin turned {audioOff ? "microphones" : "cameras"} off for huddles.
        </p>
      )}

      <div className="flex min-h-0 flex-1 flex-col gap-3 p-4">
        {screen ? (
          <>
            <div className="relative min-h-0 flex-1 overflow-hidden rounded-xl bg-black" data-huddle-screen>
              <VideoEl v={screen} cover={false} />
              <span className="absolute left-3 top-3 flex items-center gap-1.5 rounded-md bg-black/60 px-2 py-1 text-[12px] font-bold">
                <MonitorUp className="size-3.5" />
                {screen.local ? "You are sharing your screen" : `${sharer?.user.name ?? "Someone"}'s screen`}
              </span>
            </div>
            <div className="flex h-[120px] shrink-0 justify-center gap-3">
              {people.map((p) => (
                <div key={p.memberId} className="h-full">
                  <div className="h-full aspect-video">{tile(p, true)}</div>
                </div>
              ))}
            </div>
          </>
        ) : (
          <div className="flex min-h-0 flex-1 items-center justify-center">
            <div
              className="grid w-full max-h-full gap-3"
              style={{
                gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`,
                maxWidth: cols === 1 ? 900 : cols === 2 ? 1100 : 1400,
              }}
            >
              {people.map((p) => tile(p))}
            </div>
          </div>
        )}
      </div>

      <footer className="flex shrink-0 items-center justify-center gap-3 pb-5 pt-1" data-huddle-controls>
        <Control label={mic.muted ? "Unmute mic" : "Mute mic"} onClick={() => void toggleMute()} active={mic.muted} disabled={!!mic.error || !here || audioOff}>
          {mic.muted ? <MicOff className="size-5" /> : <Mic className="size-5" />}
        </Control>
        <Control label={mic.camera ? "Turn off video" : "Turn on video"} onClick={() => void toggleCamera()} active={mic.camera} disabled={!here || videoOff}>
          {mic.camera ? <Video className="size-5" /> : <VideoOff className="size-5" />}
        </Control>
        <Control label={mic.sharing ? "Stop sharing" : "Share screen"} onClick={() => void toggleScreenShare()} active={mic.sharing} disabled={!here}>
          <MonitorUp className="size-5" />
        </Control>
        <Popover>
          <Hint label="Reactions" side="top">
            <PopoverTrigger asChild>
              <button
                type="button"
                aria-label="Reactions"
                disabled={!here}
                className="flex size-12 items-center justify-center rounded-full bg-white/10 text-white transition hover:bg-white/20 disabled:opacity-40"
              >
                <Smile className="size-5" />
              </button>
            </PopoverTrigger>
          </Hint>
          <PopoverContent side="top" className="w-auto border-white/10 bg-[#2c2d30] p-1.5" data-huddle-reaction-picker>
            <div className="flex gap-0.5">
              {QUICK_REACTIONS.map((e) => (
                <button
                  key={e}
                  type="button"
                  aria-label={`React ${e}`}
                  onClick={() => void sendReaction(e)}
                  className="flex size-10 items-center justify-center rounded-lg text-2xl transition hover:scale-110 hover:bg-white/10"
                >
                  {e}
                </button>
              ))}
            </div>
          </PopoverContent>
        </Popover>
        <Hint label={chatOpen ? "Hide chat" : "Chat"} side="top">
          <button
            type="button"
            aria-label={chatOpen ? "Hide chat" : "Chat"}
            onClick={toggleChat}
            className={cn(
              "relative flex size-12 items-center justify-center rounded-full transition",
              chatOpen ? "bg-[#fff] text-[#1a1d21] hover:bg-[#fff]/90" : "bg-white/10 text-white hover:bg-white/20"
            )}
          >
            <MessageSquare className="size-5" />
            {unreadChat > 0 && (
              <span className="absolute -right-0.5 -top-0.5 flex h-5 min-w-5 items-center justify-center rounded-full bg-[#e01e5a] px-1 text-[11px] font-bold text-white">
                {unreadChat}
              </span>
            )}
          </button>
        </Hint>
        <RecordButton workspaceId={workspaceId} disabled={!here} />
        <Control label="Leave" onClick={() => void onLeave()} danger>
          <PhoneOff className="size-5" /> Leave
        </Control>
        {current.canEnd && people.length > 1 && <EndHuddleButton workspaceId={workspaceId} huddleId={current._id} />}
      </footer>
    </div>
    {chatOpen && <ChatPanel chat={mic.chat} pinned={mic.pinned} people={people} onClose={toggleChat} />}
    </div>
  );
}
