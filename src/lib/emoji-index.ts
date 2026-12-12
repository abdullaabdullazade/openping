"use client";

// ":smi" → 😄 search for the composer. The emoji table (~400 KB) is loaded
// the first time someone types ":" and then kept.

export type EmojiHit = { id: string; native: string };

type Entry = { id: string; native: string; skins: string[]; words: string[] };
let index: Entry[] | null = null;
let byId: Map<string, string> | null = null; // shortcode/alias → id
let entries: Map<string, Entry> | null = null;

/** The skin tone picked in the emoji picker (emoji-mart keeps it in localStorage), 1-6. */
const skinTone = () => {
  try {
    const v = Number(JSON.parse(localStorage.getItem("emoji-mart.skin") ?? "1"));
    return v >= 1 && v <= 6 ? v : 1;
  } catch {
    return 1;
  }
};
const withSkin = (e: Entry) => e.skins[skinTone() - 1] ?? e.native;
let loading: Promise<void> | null = null;

export function loadEmojiIndex(): Promise<void> {
  if (index) return Promise.resolve();
  loading ??= import("@emoji-mart/data").then((mod) => {
    const data = (mod.default ?? mod) as {
      emojis: Record<string, { id: string; name: string; keywords?: string[]; skins: { native: string }[] }>;
      aliases?: Record<string, string>;
    };
    index = Object.values(data.emojis).map((e) => ({
      id: e.id,
      native: e.skins[0].native,
      skins: e.skins.map((k) => k.native),
      words: [e.id, ...e.name.toLowerCase().split(/\s+/), ...(e.keywords ?? [])],
    }));
    byId = new Map(index.map((e) => [e.id, e.id]));
    for (const [alias, id] of Object.entries(data.aliases ?? {})) if (byId.has(id)) byId.set(alias, id);
    entries = new Map(index.map((e) => [e.id, e]));
  });
  return loading;
}

export const emojiReady = () => index !== null;

/** Exact shortcode (":thumbsup:" → 👍), once loaded. */
export const emojiFor = (id: string) => {
  const e = entries?.get(byId?.get(id.toLowerCase()) ?? "");
  return e ? withSkin(e) : null;
};

/** Best matches for a partial shortcode: id prefix first, then word prefix. */
export function searchEmoji(q: string, limit = 8): EmojiHit[] {
  if (!index) return [];
  const s = q.toLowerCase();
  const first: Entry[] = [];
  const second: Entry[] = [];
  for (const e of index) {
    if (e.id.startsWith(s)) first.push(e);
    else if (second.length < limit && e.words.some((w) => w.startsWith(s))) second.push(e);
    if (first.length >= limit) break;
  }
  return [...first, ...second].slice(0, limit).map((e) => ({ id: e.id, native: withSkin(e as Entry) }));
}
