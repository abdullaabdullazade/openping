"use client";

import { MutableRefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import Image from "next/image";
import { useRouter } from "next/navigation";
import Quill, { QuillOptions } from "quill";
import { Delta, Op } from "quill/core";
import "quill/dist/quill.snow.css";
import { MdSend } from "react-icons/md";
import { PiTextAa } from "react-icons/pi";
import { AtSign, ChevronDown, Code2, FileUp, Mic, Plus as PlusIcon, Smile, Video, XIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { SCHEDULE_PRESETS } from "@/lib/when";
import { emojiFor, emojiReady, loadEmojiIndex, searchEmoji } from "@/lib/emoji-index";
import { useWorkspaceId } from "@/hooks/use-workspace-id";
import { useGetMembers } from "@/features/members/api/use-get-members";
import { useGetChannels } from "@/features/channels/api/use-get-channels";
import { useCustomEmojiList } from "@/features/emoji/custom-emoji";
import { useGroups } from "@/features/groups/groups";
import { ClipRecorder } from "@/features/messages/clip-recorder";
import { SnippetDialog } from "@/features/messages/snippet-dialog";
import { clearDraft, getDraft, saveDraft, type DraftTarget } from "@/features/messages/drafts";
import { commandsFor, runSlash, type SlashContext } from "@/features/messages/slash";
import { Avatar, AvatarFallback, AvatarImage } from "./ui/avatar";
import { Button } from "./ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./ui/dropdown-menu";
import { EmojiPopover } from "./emoji-popover";
import { fileKind, formatSize } from "./file-card";
import { Hint } from "./hint";
import { TimePickerDialog } from "./time-picker-dialog";

type MentionItem = { key: string; label: string; insert: string; image?: string; hint?: string; usage?: string };
type MentionState = {
  kind: "mention" | "slash" | "emoji" | "channel";
  start: number;
  query: string;
  items: MentionItem[];
  index: number;
} | null;

/** what the composer hands to onSubmit: the Quill delta as JSON plus an optional attachment */
type EditorValue = { body: string; image: File | null };

// The message composer: new messages ("create") and in-place edits ("update").
interface EditorProps {
  onSubmit: (value: EditorValue) => void;
  onCancel?: () => void;
  placeholder?: string;
  defaultValue?: Delta | Op[];
  disabled?: boolean;
  innerRef?: MutableRefObject<Quill | null>;
  variant?: "create" | "update";
  /** Slack "Schedule message" (send button ⌄) */
  onSchedule?: (value: EditorValue, at: Date) => Promise<boolean> | boolean;
  /** autosaved draft for this channel / DM / thread */
  draftKey?: string;
  draftTarget?: DraftTarget;
  /** ↑ in an empty composer edits your last message */
  onEditLast?: () => void;
  /** enables "/" commands for this place */
  slash?: SlashContext;
}

// Slack-style formatting bar
const FORMATS = [
  ["bold", "italic", "strike"],
  ["link"],
  [{ list: "ordered" }, { list: "bullet" }],
  ["blockquote", "code", "code-block"],
];

const FORMATTING_PREF = "openping.formatting";

/** text with anything tag-like removed is blank (a lone "<b>" doesn't count as content) */
const isBlank = (text: string) => !text.replace(/<(?:.|\n)*?>/g, "").trim();

/** grey icon button of the composer's bottom row */
const ComposerButton = ({
  label,
  onClick,
  disabled,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  children: React.ReactNode;
}) => (
  <Hint label={label}>
    <Button variant="ghost" size="iconSm" aria-label={label} className="text-[#616061]" disabled={disabled} onClick={onClick}>
      {children}
    </Button>
  </Hint>
);

const Editor = (props: EditorProps) => {
  const { onSubmit, onCancel, placeholder = "Write Something", defaultValue = [], disabled = false } = props;
  const { variant = "create", innerRef, onSchedule, draftKey, draftTarget, onEditLast, slash } = props;
  const router = useRouter();
  const [customOpen, setCustomOpen] = useState(false);
  const draftRef = useRef({ key: draftKey, target: draftTarget });
  const editLastRef = useRef(onEditLast);
  const slashRef = useRef(slash);
  // plain text mirrored into state so the send button / hint re-render as you type
  const [text, setText] = useState("");
  const [image, setImage] = useState<File | null>(null);
  const [recording, setRecording] = useState<"audio" | "video" | null>(null);
  const [snippetOpen, setSnippetOpen] = useState(false);
  // Slack remembers whether you hid the formatting bar (Aa)
  const [showFormatting, setShowFormatting] = useState(
    () => typeof localStorage === "undefined" || localStorage.getItem(FORMATTING_PREF) !== "off"
  );
  const [dragging, setDragging] = useState(false);
  // Quill lives outside React: it reads the latest props through refs
  const hostRef = useRef<HTMLDivElement>(null);
  const quillRef = useRef<Quill | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const onSubmitRef = useRef(onSubmit);
  const mountWith = useRef({ placeholder, defaultValue });
  const imageRef = useRef<File | null>(null);
  const variantRef = useRef(variant);
  const pickFile = (f: File | null) => {
    imageRef.current = f;
    setImage(f);
    if (!f && fileInputRef.current) fileInputRef.current.value = "";
  };
  const clearComposer = () => {
    const quill = quillRef.current;
    if (!quill) return;
    quill.setContents([], "silent");
    setText("");
    pickFile(null);
    if (draftRef.current.key) clearDraft(draftRef.current.key);
    quill.focus();
  };
  /** Slack: Enter sends and the composer is empty again at once. */
  const submitNow = () => {
    const quill = quillRef.current;
    if (!quill) return;
    const file = imageRef.current;
    const plain = quill.getText().trim();
    if (!file && plain.length === 0) return;
    // "/command ..." runs the command instead of sending
    const sl = slashRef.current;
    if (variantRef.current === "create" && sl && !file && plain.startsWith("/")) {
      void runSlash(plain, sl, router).then((r) => {
        if (r.kind === "none") {
          onSubmitRef.current?.({ body: JSON.stringify(quill.getContents()), image: null });
          clearComposer();
        } else if (r.kind === "send") {
          onSubmitRef.current?.({ body: r.body, image: null });
          clearComposer();
        } else if (!r.keep) {
          clearComposer();
        }
      });
      return;
    }
    onSubmitRef.current?.({ body: JSON.stringify(quill.getContents()), image: file });
    if (variantRef.current === "create") clearComposer();
  };
  const scheduleAt = async (at: Date) => {
    const quill = quillRef.current;
    if (!quill || !onSchedule) return;
    const value = { body: JSON.stringify(quill.getContents()), image: imageRef.current };
    if (await onSchedule(value, at)) clearComposer();
  };
  const submitNowRef = useRef(submitNow);

  // ---- @mention autocomplete (Slack) ----
  const workspaceId = useWorkspaceId();
  const { data: members } = useGetMembers({ workspaceId });
  const membersRef = useRef(members);
  const { data: channels } = useGetChannels({ workspaceId });
  const channelsRef = useRef(channels);
  const customEmoji = useCustomEmojiList(workspaceId);
  const customEmojiRef = useRef(customEmoji);
  const groups = useGroups(workspaceId);
  const groupsRef = useRef(groups);
  const [mention, setMentionState] = useState<MentionState>(null);
  const mentionRef = useRef<MentionState>(null);
  const setMention = (m: MentionState) => {
    mentionRef.current = m;
    setMentionState(m);
  };
  const computeMention = (quill: Quill) => {
    const sel = quill.getSelection();
    if (!sel || sel.length) return setMention(null);
    const sl = slashRef.current;
    if (sl && variantRef.current === "create") {
      const head = quill.getText(0, sel.index);
      const sm = /^\/([a-z]*)$/i.exec(head);
      if (sm) {
        const q = sm[1].toLowerCase();
        const items: MentionItem[] = commandsFor(sl)
          .filter((c) => c.name.startsWith(q))
          .map((c) => ({ key: `/${c.name}`, label: `/${c.name}`, insert: c.name, usage: c.usage, hint: c.description }));
        if (!items.length) return setMention(null);
        const prev = mentionRef.current;
        return setMention({
          kind: "slash",
          start: 0,
          query: q,
          items,
          index: prev?.kind === "slash" && prev.query === q ? Math.min(prev.index, items.length - 1) : 0,
        });
      }
    }
    const before = quill.getText(Math.max(0, sel.index - 40), Math.min(40, sel.index));
    // ":smile:" typed in full becomes the emoji right away
    const done = /(?:^|\s):([a-z0-9_+-]{2,}):$/i.exec(before);
    if (done && emojiReady()) {
      const native = emojiFor(done[1]);
      if (native) {
        const at = sel.index - done[1].length - 2;
        quill.deleteText(at, done[1].length + 2, "user");
        quill.insertText(at, native, "user");
        quill.setSelection(at + native.length, 0, "user");
        return setMention(null);
      }
    }
    // ":smi" → emoji suggestions (Slack needs 2+ letters after the colon)
    const em = /(?:^|\s):([a-z0-9_+-]{2,})$/i.exec(before);
    if (em) {
      if (!emojiReady()) {
        void loadEmojiIndex().then(() => quillRef.current && computeRef.current(quillRef.current));
        return setMention(null);
      }
      const q = em[1].toLowerCase();
      // workspace custom emoji first (they insert ":name:", shown as the image)
      const custom: MentionItem[] = customEmojiRef.current
        .filter((e) => e.name.includes(q))
        .sort((a, b) => Number(!a.name.startsWith(q)) - Number(!b.name.startsWith(q)))
        .slice(0, 4)
        .map((e) => ({ key: `:${e.name}:`, label: `:${e.name}:`, insert: `:${e.name}: `, image: e.url }));
      const items: MentionItem[] = [
        ...custom,
        ...searchEmoji(q, 8 - custom.length).map((e) => ({ key: `:${e.id}:`, label: `:${e.id}:`, insert: e.native, hint: e.native })),
      ];
      if (!items.length) return setMention(null);
      const prev = mentionRef.current;
      return setMention({
        kind: "emoji",
        start: sel.index - q.length - 1,
        query: q,
        items,
        index: prev?.kind === "emoji" && prev.query === q ? Math.min(prev.index, items.length - 1) : 0,
      });
    }
    // "#gen" → channel suggestions (Slack)
    const cm = /(?:^|\s)#([\p{L}\p{N}_-]*)$/u.exec(before);
    if (cm) {
      const q = cm[1].toLowerCase();
      const items: MentionItem[] = (channelsRef.current ?? [])
        .filter((c) => !q || c.name.toLowerCase().includes(q))
        .sort((a, b) => Number(!a.name.toLowerCase().startsWith(q)) - Number(!b.name.toLowerCase().startsWith(q)))
        .slice(0, 8)
        .map((c) => ({ key: `#${c._id}`, label: c.name, insert: c.name, hint: c.isPrivate ? "private" : undefined }));
      // already typed a whole channel name: nothing to complete, Enter sends
      if (!items.length || items.some((it) => it.insert.toLowerCase() === q)) return setMention(null);
      const prev = mentionRef.current;
      return setMention({
        kind: "channel",
        start: sel.index - cm[1].length - 1,
        query: q,
        items,
        index: prev?.kind === "channel" && prev.query === q ? Math.min(prev.index, items.length - 1) : 0,
      });
    }
    const m = /(?:^|\s)@([\p{L}\p{N}._-]*)$/u.exec(before);
    if (!m) return setMention(null);
    const query = m[1].toLowerCase();
    const people: MentionItem[] = (membersRef.current ?? [])
      .filter((x) => {
        const n = (x.user.name ?? "").toLowerCase();
        return !query || n.startsWith(query) || n.split(/\s+/).some((w) => w.startsWith(query));
      })
      .slice(0, 8)
      .map((x) => ({
        key: x._id,
        label: x.user.name ?? "Member",
        insert: x.user.name ?? "Member",
        image: x.user.image,
        hint: x.statusEmoji,
      }));
    const special: MentionItem[] = [
      { key: "@channel", label: "@channel", insert: "channel", hint: "Notify everyone in this channel" },
      { key: "@here", label: "@here", insert: "here", hint: "Notify every online member" },
    ].filter((x) => x.label.slice(1).startsWith(query));
    const groupItems: MentionItem[] = groupsRef.current
      .filter((g) => !query || g.handle.startsWith(query) || g.name.toLowerCase().includes(query))
      .slice(0, 4)
      .map((g) => ({
        key: `@${g.handle}`,
        label: `@${g.handle}`,
        insert: g.handle,
        hint: `${g.name} · ${g.memberIds.length} ${g.memberIds.length === 1 ? "member" : "members"}`,
      }));
    const items = [...people, ...groupItems, ...special];
    if (!items.length) return setMention(null);
    const prev = mentionRef.current;
    setMention({
      kind: "mention",
      start: sel.index - m[1].length - 1,
      query,
      items,
      index: prev?.kind === "mention" && prev.query === query ? Math.min(prev.index, items.length - 1) : 0,
    });
  };
  const pickMention = (item: MentionItem) => {
    const quill = quillRef.current;
    const st = mentionRef.current;
    if (!quill || !st) return;
    const end = quill.getSelection()?.index ?? st.start + st.query.length + 1;
    quill.deleteText(st.start, end - st.start, "user");
    if (st.kind === "emoji") {
      quill.insertText(st.start, item.insert, "user");
      quill.setSelection(st.start + item.insert.length, 0, "user");
      return setMention(null);
    }
    // plain text; the renderer turns "@Full Name" into a mention pill
    const sigil = st.kind === "slash" ? "/" : st.kind === "channel" ? "#" : "@";
    quill.insertText(st.start, `${sigil}${item.insert} `, "user");
    quill.setSelection(st.start + item.insert.length + 2, 0, "user");
    setMention(null);
  };
  const pickRef = useRef(pickMention);
  const computeRef = useRef(computeMention);

  useLayoutEffect(() => {
    onSubmitRef.current = onSubmit;
    mountWith.current = { placeholder, defaultValue };
    membersRef.current = members;
    channelsRef.current = channels;
    customEmojiRef.current = customEmoji;
    groupsRef.current = groups;
    pickRef.current = pickMention;
    computeRef.current = computeMention;
    variantRef.current = variant;
    submitNowRef.current = submitNow;
    draftRef.current = { key: draftKey, target: draftTarget };
    editLastRef.current = onEditLast;
    slashRef.current = slash;
  });

  // mount Quill once into a fresh child of the host div; torn down on unmount
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    // a key binding returns true to let Quill handle the key as usual
    const bindings = {
      mention_down: {
        key: "ArrowDown",
        handler: () => {
          const st = mentionRef.current;
          if (!st) return true;
          setMention({ ...st, index: (st.index + 1) % st.items.length });
          return false;
        },
      },
      mention_up: {
        key: "ArrowUp",
        handler: () => {
          const st = mentionRef.current;
          if (!st) {
            // Slack: ↑ in an empty composer edits your last message
            if (editLastRef.current && quill.getText().trim() === "" && !imageRef.current) {
              editLastRef.current();
              return false;
            }
            return true;
          }
          setMention({ ...st, index: (st.index - 1 + st.items.length) % st.items.length });
          return false;
        },
      },
      mention_tab: {
        key: "Tab",
        handler: () => {
          const st = mentionRef.current;
          if (!st) return true;
          pickRef.current(st.items[st.index]);
          return false;
        },
      },
      mention_esc: {
        key: "Escape",
        handler: () => {
          if (!mentionRef.current) return true;
          setMention(null);
          return false;
        },
      },
      // Enter picks the highlighted suggestion, otherwise sends
      enter: {
        key: "Enter",
        handler: () => {
          const st = mentionRef.current;
          if (st) pickRef.current(st.items[st.index]);
          else submitNowRef.current();
        },
      },
      shift_enter: {
        key: "Enter",
        shiftKey: true,
        handler: () => {
          quill.insertText(quill.getSelection()?.index ?? 0, "\n");
        },
      },
    };
    const options: QuillOptions = {
      theme: "snow",
      placeholder: mountWith.current.placeholder,
      modules: { toolbar: FORMATS, keyboard: { bindings } },
    };
    const quill = new Quill(host.appendChild(document.createElement("div")), options);
    quillRef.current = quill;
    if (innerRef) innerRef.current = quill;
    if (localStorage.getItem(FORMATTING_PREF) === "off") host.querySelector(".ql-toolbar")?.classList.add("hidden");
    // like Slack, land in the composer, but never steal focus from something
    // the user already opened (a menu, the search box, a dialog)
    const active = document.activeElement;
    if (!active || active === document.body) quill.focus();

    quill.setContents(mountWith.current.defaultValue);
    const dk = draftRef.current.key;
    const saved = dk && variantRef.current === "create" ? getDraft(dk) : null;
    if (saved) {
      try {
        quill.setContents(JSON.parse(saved.body), "silent");
        quill.setSelection(quill.getLength(), 0, "silent");
      } catch {
        /* ignore */
      }
    }
    setText(quill.getText());
    let draftTimer: ReturnType<typeof setTimeout> | undefined;

    quill.on(Quill.events.TEXT_CHANGE, (_d, _o, source) => {
      setText(quill.getText());
      computeMention(quill);
      const { key, target } = draftRef.current;
      if (key && target && variantRef.current === "create" && source === "user") {
        clearTimeout(draftTimer);
        draftTimer = setTimeout(() => saveDraft(key, target, JSON.stringify(quill.getContents()), quill.getText()), 400);
      }
    });
    quill.on(Quill.events.SELECTION_CHANGE, (range) => {
      if (!range) setTimeout(() => setMention(null), 150);
    });

    return () => {
      clearTimeout(draftTimer);
      // keep what was typed when leaving the channel
      const { key, target } = draftRef.current;
      if (key && target && variantRef.current === "create" && quill.getText().trim())
        saveDraft(key, target, JSON.stringify(quill.getContents()), quill.getText());
      quill.off(Quill.events.TEXT_CHANGE);
      quill.off(Quill.events.SELECTION_CHANGE);
      host.innerHTML = "";
      quillRef.current = null;
      if (innerRef) innerRef.current = null;
    };
  }, [innerRef]);

  const isEmpty = !image && isBlank(text);

  const toggleFormatting = () => {
    const show = !showFormatting;
    setShowFormatting(show);
    localStorage.setItem(FORMATTING_PREF, show ? "on" : "off");
    hostRef.current?.querySelector(".ql-toolbar")?.classList.toggle("hidden", !show);
  };

  const isPicture = !!image?.type.startsWith("image/");

  const insertEmoji = ({ native }: { native: string }) => {
    const quill = quillRef.current;
    quill?.insertText(quill.getSelection()?.index ?? 0, native);
  };

  return (
    <div className="flex flex-col">
      <input
        ref={fileInputRef}
        type="file"
        className="hidden"
        accept="image/*,audio/*,video/*,.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.odt,.ods,.odp,.rtf,.csv,.txt,.log,.md,.json,.zip"
        onChange={(e) => pickFile(e.target.files?.[0] ?? null)}
      />

      {mention && (
        <div className="relative">
          <div
            role="listbox"
            aria-label="Mention suggestions"
            className="absolute bottom-1 left-0 z-50 w-[min(520px,100%)] overflow-hidden rounded-lg border bg-white py-2 shadow-lg"
          >
            <p className="px-4 pb-1 text-[13px] font-bold text-[#616061]">{mention.kind === "slash" ? "Commands" : mention.kind === "emoji" ? "Emoji" : mention.kind === "channel" ? "Channels" : "People"}</p>
            {mention.items.map((it, i) => (
              <button
                key={it.key}
                type="button"
                role="option"
                aria-selected={i === mention.index}
                onMouseDown={(e) => {
                  e.preventDefault();
                  pickMention(it);
                }}
                onMouseEnter={() => setMention({ ...mention, index: i })}
                className={cn(
                  "flex w-full items-center gap-2 px-4 py-1 text-left text-[15px]",
                  i === mention.index ? "bg-[#1264a3] text-white" : "text-[#1d1c1d]"
                )}
              >
                {mention.kind === "emoji" ? (
                  it.image ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={it.image} alt="" className="size-5 object-contain" />
                  ) : (
                    <span className="w-5 text-center text-lg leading-none">{it.insert}</span>
                  )
                ) : mention.kind === "channel" ? (
                  <span className="w-5 text-center text-[15px] opacity-70">{it.hint === "private" ? "🔒" : "#"}</span>
                ) : mention.kind === "slash" ? null : it.key.startsWith("@") ? (
                  <span className="flex size-5 items-center justify-center rounded bg-[#e8f5fa] text-xs font-bold text-[#1264a3]">@</span>
                ) : (
                  <Avatar className="size-5 rounded">
                    <AvatarImage src={it.image} />
                    <AvatarFallback className="rounded text-[10px]">{it.label.charAt(0).toUpperCase()}</AvatarFallback>
                  </Avatar>
                )}
                <span className="font-bold">{it.label}</span>
                {it.usage && <span className={cn("text-[13px]", i === mention.index ? "text-white/80" : "text-[#616061]")}>{it.usage}</span>}
                {it.hint && mention.kind !== "emoji" && (
                  <span className={cn("truncate text-[13px]", mention.kind === "slash" && "ml-auto", i === mention.index ? "text-white/80" : "text-[#616061]")}>
                    {it.hint}
                  </span>
                )}
              </button>
            ))}
          </div>
        </div>
      )}
      <div
        onDragOver={(e) => {
          if (variant !== "create" || !e.dataTransfer.types.includes("Files")) return;
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          setDragging(false);
          const f = e.dataTransfer.files?.[0];
          if (variant !== "create" || !f) return;
          e.preventDefault();
          pickFile(f);
        }}
        onPaste={(e) => {
          const f = e.clipboardData.files?.[0];
          if (variant !== "create" || !f) return;
          e.preventDefault();
          pickFile(f);
        }}
        data-composer
        className={cn(
          "flex flex-col overflow-hidden rounded-lg border border-[#1d1c1d]/30 bg-white transition-shadow focus-within:border-[#1d1c1d]/50 focus-within:shadow-[0_1px_4px_rgba(0,0,0,0.08)]",
          dragging && "border-[#1264a3] bg-[#e8f5fa] ring-2 ring-[#1264a3]/30",
          disabled && "opacity-50"
        )}
      >
        <div ref={hostRef} className="ql-custom h-full" />
        {image && (
          <div className="p-2">
            <div className={cn("group/image relative flex items-center justify-center", isPicture ? "size-[62px]" : "h-[62px] max-w-[280px]")}>
              <Hint label="Remove file">
                <button
                  onClick={() => pickFile(null)}
                  className="absolute -right-2.5 -top-2.5 z-[4] hidden size-6 items-center justify-center rounded-full border-2 border-white bg-black/70 text-white hover:bg-black group-hover/image:flex"
                >
                  <XIcon className="size-3" />
                </button>
              </Hint>
              {isPicture ? (
                <Image fill unoptimized src={URL.createObjectURL(image)} alt="uploaded" className="overflow-hidden rounded-xl border object-cover" />
              ) : (
                <div className="flex h-full items-center gap-2 rounded-xl border px-3">
                  {(() => {
                    const k = fileKind({ contentType: image.type, name: image.name });
                    return (
                      <span className="flex size-9 shrink-0 items-center justify-center rounded-md text-white" style={{ backgroundColor: k.color }}>
                        <k.Icon className="size-4" />
                      </span>
                    );
                  })()}
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-bold">{image.name}</span>
                    <span className="block text-xs text-[#616061]">{formatSize(image.size)}</span>
                  </span>
                </div>
              )}
            </div>
          </div>
        )}
        <div className="relative z-[5] flex items-center gap-0.5 px-1.5 pb-1.5">
          {recording && (
            <ClipRecorder
              kind={recording}
              onCancel={() => setRecording(null)}
              onDone={(f) => {
                setRecording(null);
                pickFile(f);
                quillRef.current?.focus();
              }}
            />
          )}
          {variant === "create" && (
            <>
            <DropdownMenu modal={false}>
              <Hint label="Attach">
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    aria-label="Attach file"
                    disabled={disabled}
                    className="mr-1 flex size-7 items-center justify-center rounded-full bg-[#1d1c1d]/[0.08] text-[#1d1c1d] hover:bg-[#1d1c1d]/[0.13] data-[state=open]:bg-[#1d1c1d]/[0.13]"
                  >
                    <PlusIcon className="size-4" />
                  </button>
                </DropdownMenuTrigger>
              </Hint>
              <DropdownMenuContent side="top" align="start" className="w-64">
                <DropdownMenuItem onSelect={() => fileInputRef.current?.click()}>
                  <FileUp className="mr-2 size-4" /> Upload from your computer
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setSnippetOpen(true)}>
                  <Code2 className="mr-2 size-4" /> Create a text snippet
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setRecording("audio")}>
                  <Mic className="mr-2 size-4" /> Record an audio clip
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setRecording("video")}>
                  <Video className="mr-2 size-4" /> Record a video clip
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <SnippetDialog
              open={snippetOpen}
              onOpenChange={setSnippetOpen}
              onCreate={(f) => {
                pickFile(f);
                setTimeout(() => quillRef.current?.focus(), 0);
              }}
            />
            </>
          )}
          <Hint label={showFormatting ? "Hide formatting" : "Show formatting"}>
            <Button
              variant="ghost"
              size="iconSm"
              aria-label="Formatting"
              className={cn("text-[#616061]", showFormatting && "bg-[#1d1c1d]/[0.06]")}
              disabled={disabled}
              onClick={toggleFormatting}
            >
              <PiTextAa className="size-4" />
            </Button>
          </Hint>
          <EmojiPopover onEmojiSelect={insertEmoji}>
            <Button variant="ghost" size="iconSm" aria-label="Emoji" className="text-[#616061]">
              <Smile className="size-4" />
            </Button>
          </EmojiPopover>
          <ComposerButton
            label="Mention someone"
            onClick={() => {
              const q = quillRef.current;
              if (!q) return;
              q.focus();
              const at = q.getSelection(true)?.index ?? q.getLength() - 1;
              const before = at > 0 ? q.getText(at - 1, 1) : " ";
              q.insertText(at, /\s/.test(before) ? "@" : " @", "user");
            }}
          >
            <AtSign className="size-4" />
          </ComposerButton>
          {variant === "create" && (
            <>
              <ComposerButton label="Record audio clip" disabled={disabled} onClick={() => setRecording("audio")}>
                <Mic className="size-4" />
              </ComposerButton>
              <ComposerButton label="Record video clip" disabled={disabled} onClick={() => setRecording("video")}>
                <Video className="size-4" />
              </ComposerButton>
            </>
          )}
          {variant === "create" ? (
            <>
            <div
              className={cn(
                "ml-auto flex h-7 items-center overflow-hidden rounded transition-colors",
                isEmpty ? "text-[#1d1c1d]/30" : "bg-[#007a5a] text-white"
              )}
            >
              <Hint label="Send now">
                <button
                  type="button"
                  aria-label="Send now"
                  onClick={submitNow}
                  disabled={disabled || isEmpty}
                  className={cn("flex h-7 w-8 items-center justify-center", !isEmpty && "hover:bg-[#148567]")}
                >
                  <MdSend className="size-4" />
                </button>
              </Hint>
              {onSchedule && (
                <>
                  <span className={cn("h-4 w-px", isEmpty ? "bg-[#1d1c1d]/15" : "bg-white/40")} />
                  <DropdownMenu modal={false}>
                    <DropdownMenuTrigger
                      aria-label="Schedule for later"
                      disabled={disabled || isEmpty}
                      className={cn("flex h-7 w-6 items-center justify-center outline-none", !isEmpty && "hover:bg-[#148567]")}
                    >
                      <ChevronDown className="size-3.5" />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" side="top" className="w-64 py-2">
                      <p className="px-3 pb-1 text-[13px] font-bold text-[#616061]">Schedule message</p>
                      {SCHEDULE_PRESETS.map((pr) => (
                        <DropdownMenuItem key={pr.label} onClick={() => void scheduleAt(pr.at())}>
                          {pr.label}
                          {pr.hint && <span className="ml-auto text-xs text-[#616061]">{pr.hint}</span>}
                        </DropdownMenuItem>
                      ))}
                      <DropdownMenuItem onClick={() => setCustomOpen(true)}>Custom time</DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </>
              )}
            </div>
            {onSchedule && (
              <TimePickerDialog
                open={customOpen}
                onOpenChange={setCustomOpen}
                title="Schedule message"
                confirmLabel="Schedule Message"
                onPick={(at) => void scheduleAt(at)}
              />
            )}
            </>
          ) : (
            // editing a message: Slack's Cancel / Save pair
            <div className="ml-auto flex items-center gap-x-2">
              <Button size="sm" variant="outline" disabled={disabled} onClick={onCancel}>
                Cancel
              </Button>
              <Button size="sm" className="bg-[#007a5a] text-white hover:bg-[#148567]" disabled={disabled || isEmpty} onClick={submitNow}>
                Save
              </Button>
            </div>
          )}
        </div>
      </div>
      {variant === "create" && (
        <div
          className={cn(
            "flex h-[22px] items-center justify-end px-1 text-[11px] text-[#616061] transition-opacity",
            isEmpty ? "opacity-0" : "opacity-100"
          )}
        >
          <p>
            <strong>Shift + Return</strong> to add a new line
          </p>
        </div>
      )}
    </div>
  );
};

export default Editor;
