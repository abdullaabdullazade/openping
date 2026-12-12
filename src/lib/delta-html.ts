// Quill delta → HTML, without creating a Quill instance per message.
// Produces the same markup Quill 2 renders (so .ql-editor styles apply),
// wraps @mentions in spans and appends Slack's inline "(edited)".

type Attrs = Record<string, unknown>;
type Op = { insert?: unknown; attributes?: Attrs };

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const safeHref = (h: unknown) => {
  const s = String(h ?? "").trim();
  if (/^(https?:|mailto:)/i.test(s)) return s;
  if (/^[\w.-]+\.[a-z]{2,}(\/|$)/i.test(s)) return `https://${s}`;
  return null;
};

const escRe = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const WORD = String.raw`channel|here|[\p{L}\p{N}_.-]+`;
const reCache = new Map<string, RegExp>();
const mentionRe = (names: string[]) => {
  const key = names.join("\n");
  let re = reCache.get(key);
  if (!re) {
    re = new RegExp(`@(${[...[...names].sort((a, b) => b.length - a.length).map(escRe), WORD].join("|")})`, "gu");
    reCache.set(key, re);
  }
  re.lastIndex = 0;
  return re;
};

// "#general" → link to the channel (only channels the reader can see).
// Set by deltaToHtml for the duration of one synchronous render.
let CHANNELS: { re: RegExp; ids: Map<string, string>; base: string } | null = null;
// ":name:" → workspace custom emoji image (set per render, like CHANNELS)
let EMOJI: Record<string, string> | null = null;
let MY_GROUPS: string[] | null = null;
const EMOJI_RE = /:([a-z0-9_-]{1,40}):/g;
function customEmoji(text: string, next: (t: string) => string) {
  if (!EMOJI || !text.includes(":")) return next(text);
  let out = "";
  let last = 0;
  for (const m of text.matchAll(EMOJI_RE)) {
    const url = EMOJI[m[1]];
    if (!url) continue;
    const at = m.index ?? 0;
    out += next(text.slice(last, at));
    out += `<img class="os-emoji" src="${esc(url)}" alt=":${esc(m[1])}:" title=":${esc(m[1])}:" draggable="false">`;
    last = at + m[0].length;
  }
  return out + next(text.slice(last));
}
const chanReCache = new Map<string, RegExp>();
function channelRe(names: string[]) {
  const key = names.join("\n");
  let re = chanReCache.get(key);
  if (!re) {
    const alts = [...names].sort((a, b) => b.length - a.length).map(escRe).join("|");
    re = new RegExp(`(^|[\\s(])#(${alts})(?![\\p{L}\\p{N}_-])`, "giu");
    chanReCache.set(key, re);
  }
  re.lastIndex = 0;
  return re;
}
function plain(text: string): string {
  return customEmoji(text, channels);
}
function channels(text: string) {
  if (!CHANNELS || !text.includes("#")) return esc(text);
  let out = "";
  let last = 0;
  for (const m of text.matchAll(CHANNELS.re)) {
    const id = CHANNELS.ids.get(m[2].toLowerCase());
    if (!id) continue;
    const at = (m.index ?? 0) + m[1].length;
    out += esc(text.slice(last, at));
    out += `<a class="os-channel" data-internal href="${esc(CHANNELS.base + id)}">#${esc(m[2])}</a>`;
    last = at + m[2].length + 1;
  }
  return out + esc(text.slice(last));
}

function mentions(text: string, me: string, re: RegExp) {
  if (!text.includes("@")) return plain(text);
  let out = "";
  let last = 0;
  for (const m of text.matchAll(re)) {
    out += plain(text.slice(last, m.index));
    const who = m[1].toLowerCase().split(/\s+/)[0];
    const group = who === "channel" || who === "here" || who === "everyone" || !!MY_GROUPS?.includes(who);
    const mine = who === me || group;
    // a person (not @channel / a group): clickable, opens their profile
    const person = group ? "" : ` os-mention-user" role="button" tabindex="0" data-mention="${esc(m[1])}`;
    out += `<span class="os-mention${mine ? " os-mention-me" : ""}${person}">${esc(m[0])}</span>`;
    last = (m.index ?? 0) + m[0].length;
  }
  return out + plain(text.slice(last));
}

// Slack turns bare links into links: https://…, http://…, www.…
const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>"]+/gi;
function linkify(text: string, me: string, re: RegExp) {
  if (!/https?:\/\/|www\./i.test(text)) return mentions(text, me, re);
  let out = "";
  let last = 0;
  for (const m of text.matchAll(URL_RE)) {
    let url = m[0];
    // keep sentence punctuation out of the link: "see https://x.az/a."
    const trail = /[.,!?;:)\]'»]+$/.exec(url);
    if (trail) url = url.slice(0, -trail[0].length);
    const start = m.index ?? 0;
    const href = safeHref(url);
    out += mentions(text.slice(last, start), me, re);
    out += href ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(url)}</a>` : esc(url);
    last = start + url.length;
  }
  return out + mentions(text.slice(last), me, re);
}

function inline(text: string, a: Attrs | undefined, me: string, re: RegExp) {
  if (!a) return linkify(text, me, re);
  let h = a.code ? esc(text) : a.link ? mentions(text, me, re) : linkify(text, me, re);
  if (a.code) h = `<code>${h}</code>`;
  if (a.strike) h = `<s>${h}</s>`;
  if (a.underline) h = `<u>${h}</u>`;
  if (a.italic) h = `<em>${h}</em>`;
  if (a.bold) h = `<strong>${h}</strong>`;
  const href = a.link ? safeHref(a.link) : null;
  if (href) h = `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${a.code ? h : esc(text)}</a>`;
  return h;
}

type Line = { html: string; text: string; attrs?: Attrs };

const BLOCK = ["list", "code-block", "blockquote", "header"];
const blockAttrs = (a?: Attrs) => {
  if (!a) return undefined;
  const b = Object.fromEntries(Object.entries(a).filter(([k]) => BLOCK.includes(k)));
  return Object.keys(b).length ? b : undefined;
};

function lines(ops: Op[], me: string, re: RegExp): Line[] {
  const out: Line[] = [];
  let cur = { html: "", text: "" };
  for (const op of ops) {
    if (typeof op.insert !== "string") continue; // embeds (images) are shown separately
    const parts = op.insert.split("\n");
    parts.forEach((part, i) => {
      if (part) {
        cur.html += inline(part, op.attributes, me, re);
        cur.text += part;
      }
      if (i < parts.length - 1) {
        out.push({ ...cur, attrs: blockAttrs(op.attributes) });
        cur = { html: "", text: "" };
      }
    });
  }
  if (cur.html) out.push(cur);
  return out;
}

const EDITED = '<span class="os-edited">(edited)</span>';

export type RenderOpts = {
  me: string;
  names: string[];
  edited?: boolean;
  /** channels the reader can see, for #name links */
  channels?: { id: string; name: string }[];
  /** e.g. /workspace/ws_main/channel/ */
  channelBase?: string;
  /** workspace custom emoji, name → image url */
  emoji?: Record<string, string>;
  /** handles of user groups I'm in: "@backend" is highlighted like my name */
  myGroups?: string[];
};

export function deltaToHtml(value: string, opts: RenderOpts) {
  CHANNELS =
    opts.channels?.length && opts.channelBase
      ? {
          re: channelRe(opts.channels.map((c) => c.name)),
          ids: new Map(opts.channels.map((c) => [c.name.toLowerCase(), c.id])),
          base: opts.channelBase,
        }
      : null;
  EMOJI = opts.emoji && Object.keys(opts.emoji).length ? opts.emoji : null;
  MY_GROUPS = opts.myGroups?.length ? opts.myGroups : null;
  try {
    return render(value, opts);
  } finally {
    CHANNELS = null;
    EMOJI = null;
    MY_GROUPS = null;
  }
}

function render(value: string, opts: RenderOpts) {
  let ops: Op[];
  try {
    const parsed = JSON.parse(value);
    ops = Array.isArray(parsed?.ops) ? parsed.ops : [{ insert: String(value) }];
  } catch {
    ops = [{ insert: value }];
  }
  const ls = lines(ops, opts.me, mentionRe(opts.names));
  // drop trailing empty lines (Quill always ends with "\n")
  while (ls.length && !ls[ls.length - 1].text.trim() && !ls[ls.length - 1].attrs) ls.pop();
  if (!ls.some((l) => l.text.trim())) return "";
  // only custom emoji (≤ 23, like Slack's jumbomoji): show them large
  const jumbo =
    !!EMOJI &&
    ls.every((l) => !l.attrs) &&
    (() => {
      const all = ls.map((l) => l.text).join(" ");
      const names = [...all.matchAll(EMOJI_RE)].filter((m) => EMOJI![m[1]]);
      return names.length > 0 && names.length <= 23 && all.replace(EMOJI_RE, (m, n) => (EMOJI![n] ? "" : m)).trim() === "";
    })();

  let html = "";
  let i = 0;
  while (i < ls.length) {
    const l = ls[i];
    const a = l.attrs ?? {};
    const isLast = (j: number) => j === ls.length - 1;
    if (a.list) {
      html += "<ol>";
      while (i < ls.length && ls[i].attrs?.list) {
        const kind = ls[i].attrs!.list === "ordered" ? "ordered" : ls[i].attrs!.list === "checked" || ls[i].attrs!.list === "unchecked" ? String(ls[i].attrs!.list) : "bullet";
        html += `<li data-list="${kind}"><span class="ql-ui" contenteditable="false"></span>${ls[i].html || "<br>"}${opts.edited && isLast(i) ? EDITED : ""}</li>`;
        i++;
      }
      html += "</ol>";
      continue;
    }
    if (a["code-block"]) {
      html += '<div class="ql-code-block-container" spellcheck="false">';
      while (i < ls.length && ls[i].attrs?.["code-block"]) {
        html += `<div class="ql-code-block">${esc(ls[i].text) || "<br>"}</div>`;
        i++;
      }
      html += "</div>";
      if (opts.edited && i === ls.length) html += `<p>${EDITED}</p>`;
      continue;
    }
    const body = (l.html || "<br>") + (opts.edited && isLast(i) ? EDITED : "");
    if (a.blockquote) html += `<blockquote>${body}</blockquote>`;
    else if (a.header === 1 || a.header === 2 || a.header === 3) html += `<h${a.header}>${body}</h${a.header}>`;
    else html += `<p>${body}</p>`;
    i++;
  }
  return jumbo ? html.replaceAll('class="os-emoji"', 'class="os-emoji os-emoji-jumbo"') : html;
}

// many messages share a body ("ok", "👍"): memoize the last few thousand renders
const memo = new Map<string, string>();
export function deltaToHtmlCached(value: string, opts: RenderOpts) {
  const chans = (opts.channels ?? []).map((c) => `${c.id}=${c.name}`).join(",");
  const emo = (opts.emoji ? Object.keys(opts.emoji).join(",") : "") + "|" + (opts.myGroups ?? []).join(",");
  const key = `${emo}${opts.me}\u0000${opts.edited ? 1 : 0}\u0000${opts.names.join("\n")}\u0000${chans}\u0000${opts.channelBase ?? ""}\u0000${value}`;
  let h = memo.get(key);
  if (h === undefined) {
    h = deltaToHtml(value, opts);
    if (memo.size > 3000) memo.delete(memo.keys().next().value!);
    memo.set(key, h);
  }
  return h;
}
