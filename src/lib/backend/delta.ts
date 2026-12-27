// Realtime deltas (server/src/realtime.rs `Delta`): small facts the server
// pushes so clients update their cached queries in place instead of
// refetching them. No imports: also loaded by node
// (e2e/realtime-delta.test.mjs, e2e/load/realtime-load.mjs).
//
// Two families. `message` / `read` / `activity` keep unread.get and
// channels.get; the rest ("facts") carry new values as the server's own
// answers would show them: a new message, who came online, a changed name or
// status, a new colleague.
//
// unread.get answers { [channel or DM id]: { unread, mentions, last } } for
// targets with unread top-level messages from others (`last`: the newest one
// counted). The server computes everything that depends on the recipient
// (their own messages don't count, thread replies don't count, @name /
// @channel / @here / @group and DMs count as mentions) and sends each
// recipient a `message` delta that already says so; muting is applied by the
// UI on top of unread.get, as before. Here we only add things up, and
// answer "refetch" whenever the outcome is not certain.

export type Delta =
  | { kind: "message"; target: string; id: string; at: number; mention: boolean }
  | { kind: "read"; target: string; at: number }
  | { kind: "activity"; channelId: string; at: number }
  | { kind: "posted"; target: string; id: string; at: number; message: Obj }
  | { kind: "presence"; on: string[]; off: string[] }
  | { kind: "person"; memberId: string; userId: string; member: Obj; user: Obj }
  | { kind: "joined"; member: Obj; channels: [id: string, memberCount: number][] };

type Obj = Record<string, unknown>;
type Fact = Extract<Delta, { kind: "posted" | "presence" | "person" | "joined" }>;

export type UnreadEntry = { unread: number; mentions: number; last?: number };
export type UnreadMap = Record<string, UnreadEntry>;

type Counted = { id: string; at: number; mention: boolean };

/** What a cached unread.get is made of: the last answer, plus deltas since. */
export type UnreadTrack = {
  /** the server's answer, as fetched */
  base: UnreadMap;
  /** messages counted since that answer, per target */
  added: Record<string, Counted[]>;
  /** newest read time heard of per target (kept across refetches) */
  readAt: Record<string, number>;
};

/** Messages counted between two refetches, per target (bounded memory). */
const MAX_ADDED = 5000;

const isObj = (x: unknown): x is Obj => !!x && typeof x === "object" && !Array.isArray(x);

export const isDelta = (d: unknown): d is Delta => {
  if (!isObj(d)) return false;
  const x = d;
  if (x.kind === "presence") return Array.isArray(x.on) && Array.isArray(x.off);
  if (x.kind === "person") return typeof x.memberId === "string" && typeof x.userId === "string" && isObj(x.member) && isObj(x.user);
  if (x.kind === "joined") return isObj(x.member) && isObj(x.member.user) && Array.isArray(x.channels);
  if (typeof x.at !== "number") return false;
  if (x.kind === "message") return typeof x.target === "string" && typeof x.id === "string" && typeof x.mention === "boolean";
  if (x.kind === "read") return typeof x.target === "string";
  if (x.kind === "activity") return typeof x.channelId === "string";
  if (x.kind === "posted") return typeof x.target === "string" && typeof x.id === "string" && isObj(x.message);
  return false;
};

/**
 * Start tracking from a fresh answer. Read times heard before stay (they
 * are facts about the server: reads only move forward, except "mark
 * unread", which drops them with `forgetRead`). null: not an unread map.
 */
export function trackUnread(data: unknown, prev?: UnreadTrack | null): UnreadTrack | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  return { base: data as UnreadMap, added: {}, readAt: { ...(prev?.readAt ?? {}) } };
}

/** "Mark unread" moved the read time back: earlier reads no longer hold. */
export function forgetRead(t: UnreadTrack, target?: string) {
  if (target === undefined) t.readAt = {};
  else delete t.readAt[target];
}

/**
 * Apply one delta (mutates `t`). "refetch": can't be sure, ask the server.
 *
 * Why the rules hold: an answer counts every unread message committed
 * before the query ran, so a message at or before an entry's `last` is in
 * it; a read at R removes everything up to R (and if R >= `last`, the whole
 * entry: had the answer come after the read, nothing in it would be that
 * old). A target missing from the answer had nothing unread; a message for
 * it that is older than the answer must have been read already, and that
 * read's own delta then removes it again.
 */
export function applyUnread(t: UnreadTrack, d: Delta): "ok" | "refetch" {
  if (d.kind !== "message" && d.kind !== "read") return "ok";
  const b = t.base[d.target];
  // an answer from a server without `last` (rolling upgrade): can't dedupe
  if (b && typeof b.last !== "number") return "refetch";
  if (d.kind === "read") {
    if (d.at > (t.readAt[d.target] ?? -Infinity)) t.readAt[d.target] = d.at;
    const list = t.added[d.target];
    if (list) t.added[d.target] = list.filter((x) => x.at > d.at);
    return "ok";
  }
  if (d.at <= (t.readAt[d.target] ?? -Infinity)) return "ok"; // already read
  if (b && d.at <= (b.last as number)) return "ok"; // in the answer
  const list = (t.added[d.target] ??= []);
  if (list.some((x) => x.id === d.id)) return "ok"; // heard twice
  if (list.length >= MAX_ADDED) return "refetch";
  list.push({ id: d.id, at: d.at, mention: d.mention });
  return "ok";
}

/** The unread.get data the UI sees (same shape as the server's answer). */
export function unreadView(t: UnreadTrack): UnreadMap {
  const out: UnreadMap = {};
  const targets = new Set([...Object.keys(t.base), ...Object.keys(t.added)]);
  for (const id of targets) {
    const r = t.readAt[id] ?? -Infinity;
    const b = t.base[id];
    const alive = b && !(typeof b.last === "number" && b.last <= r);
    let unread = alive ? b.unread : 0;
    let mentions = alive ? b.mentions : 0;
    let last = alive ? b.last : undefined;
    for (const x of t.added[id] ?? []) {
      if (x.at <= r) continue;
      unread++;
      if (x.mention) mentions++;
      if (last === undefined || x.at > last) last = x.at;
    }
    if (unread > 0) out[id] = last === undefined ? { unread, mentions } : { unread, mentions, last };
  }
  return out;
}

type ChannelLike = { _id?: unknown; lastActivity?: unknown };

/**
 * channels.get: raise one channel's lastActivity. Returns the new list, the
 * same list when nothing changes, or "refetch" (channel not in the list).
 */
export function applyActivity(list: unknown, d: Delta & { kind: "activity" }): unknown[] | "refetch" {
  if (!Array.isArray(list)) return "refetch";
  const i = list.findIndex((c: ChannelLike) => c?._id === d.channelId);
  if (i < 0) return "refetch";
  const c = list[i] as ChannelLike;
  if (typeof c.lastActivity === "number" && c.lastActivity >= d.at) return list;
  const out = list.slice();
  out[i] = { ...c, lastActivity: d.at };
  return out;
}

// ---- facts -------------------------------------------------------------------

type Page = { page: Obj[]; isDone: boolean; continueCursor: string };
type PageArgs = { channelId?: string; conversationId?: string; parentMessageId?: string; paginationOpts?: { numItems: number; cursor: string | null; endCursor?: string } };

/** messages.get, the newest page: put the message on top, as a refetch would. */
function applyPosted(data: unknown, args: PageArgs, d: Fact & { kind: "posted" }): unknown {
  const { page, isDone } = (data ?? {}) as Page;
  const opts = args.paginationOpts;
  if (!Array.isArray(page) || !opts) return "refetch";
  if (page.some((m) => m._id === d.id)) return data;
  // two at once can arrive in either order: let the server sort them
  if (page.length && (page[0]._creationTime as number) >= d.at) return "refetch";
  const next = [d.message, ...page];
  if (next.length <= opts.numItems) {
    return { page: next, isDone, continueCursor: page.length ? (data as Page).continueCursor : `${d.at}_${d.id}` };
  }
  if (opts.endCursor) return "refetch"; // full: the page gets split (pages.ts)
  next.pop();
  const last = next[next.length - 1];
  return { page: next, isDone: false, continueCursor: `${last._creationTime}_${last._id}` };
}

function applyPresence(data: unknown, d: Fact & { kind: "presence" }): unknown {
  if (!Array.isArray(data)) return "refetch";
  const now = new Set<string>(data);
  const before = now.size;
  const on = d.on.filter((id) => !now.has(id));
  d.on.forEach((id) => now.add(id));
  const gone = d.off.filter((id) => now.delete(id));
  return !on.length && !gone.length && now.size === before ? data : [...now];
}

/** Change a person wherever the answer shows them; same objects elsewhere. */
function applyPerson(x: unknown, d: Fact & { kind: "person" }): unknown {
  if (Array.isArray(x)) {
    let same = true;
    const out = x.map((v) => {
      const n = applyPerson(v, d);
      if (n !== v) same = false;
      return n;
    });
    return same ? x : out;
  }
  if (!isObj(x)) return x;
  let out = x;
  for (const [k, v] of Object.entries(x)) {
    if (!v || typeof v !== "object") continue;
    // posted by an app: `user` shows the app's name, not the person's
    if (k === "user" && x.appName) continue;
    const n = applyPerson(v, d);
    if (n !== v) {
      if (out === x) out = { ...x };
      out[k] = n;
    }
  }
  if (x._id === d.memberId && x.userId === d.userId) return { ...out, ...d.member };
  if (x._id === d.userId) {
    // the server leaves out a name or photo that isn't set
    return Object.fromEntries(Object.entries({ ...out, ...d.user }).filter(([k, v]) => v !== null || !(k in d.user)));
  }
  return out;
}

/** Add a new colleague to the list the query answers. */
function applyJoined(name: string, args: Obj, data: unknown, d: Fact & { kind: "joined" }): unknown {
  const id = d.member._id as string;
  const counts = new Map(d.channels);
  if (name === "channels.getById") {
    return isObj(data) && counts.has(args.id as string) ? { ...data, memberCount: counts.get(args.id as string) } : data;
  }
  if (!Array.isArray(data)) return "refetch";
  switch (name) {
    case "members.get":
      return data.some((m) => m._id === id) ? data : [...data, d.member];
    case "channels.members":
      return !counts.has(args.id as string) || data.includes(id) ? data : [...data, id];
    case "channels.get":
      return data.map((c) => (counts.has(c._id) ? { ...c, memberCount: counts.get(c._id) } : c));
    default: {
      // dms.list: people you haven't talked to come last, by name
      if (data.some((x) => x.memberId === id)) return data;
      const user = d.member.user as Obj;
      const row = { memberId: id, conversationId: null, user, lastMessage: null, lastTime: 0, lastFromMe: false };
      const nameOf = (u: Obj) => String(u?.name ?? "");
      const at = data.findIndex((x) => !x.lastTime && nameOf(x.user).localeCompare(nameOf(user)) > 0);
      return at < 0 ? [...data, row] : [...data.slice(0, at), row, ...data.slice(at)];
    }
  }
}

function applyFact(q: DeltaQuery, data: unknown, d: Delta): unknown {
  switch (d.kind) {
    case "activity":
      return applyActivity(data, d);
    case "posted":
      return applyPosted(data, (q.args ?? {}) as PageArgs, d);
    case "presence":
      return applyPresence(data, d);
    case "person":
      return applyPerson(data, d);
    case "joined":
      return applyJoined(q.name, (q.args ?? {}) as Obj, data, d);
    default:
      return "refetch";
  }
}

const JOINED_QUERIES = ["members.get", "dms.list", "channels.get", "channels.getById", "channels.members"];

/** Does this delta change what a cached query shows? */
export function concerns(q: { name: string; args?: unknown }, d: Delta): boolean {
  switch (d.kind) {
    case "message":
    case "read":
      return q.name === "unread.get";
    case "activity":
      return q.name === "channels.get";
    case "presence":
      return q.name === "presence.get";
    case "joined":
      return JOINED_QUERIES.includes(q.name);
    case "person":
      return true;
    case "posted": {
      const a = (q.args ?? {}) as PageArgs;
      if (q.name !== "messages.get" || a.parentMessageId || a.paginationOpts?.cursor) return false;
      return a.channelId === d.target || a.conversationId === d.target;
    }
  }
}

/** A cached query as remote.ts keeps it (the parts deltas need). */
export type DeltaQuery = { name: string; args?: unknown; loaded: boolean; inflight: boolean; data: unknown; track?: UnreadTrack | null };

/**
 * Apply the deltas meant for one cached query (mutates `q.track`). Returns
 * its data afterwards (`q.data` itself when unchanged) and whether to fetch
 * it (again): an answer on its way may or may not include a new message, so
 * it is fetched once more after it lands; reads hold for any answer and
 * always apply.
 */
export function applyToQuery(q: DeltaQuery, deltas: Delta[]): { data: unknown; refetch: boolean } {
  const mine = deltas.filter((d) => concerns(q, d));
  if (!mine.length) return { data: q.data, refetch: false };
  const waiting = !q.loaded || q.inflight;
  let refetch = !q.loaded && !q.inflight;
  if (q.name === "unread.get") {
    const track = (q.track ??= trackUnread({}) as UnreadTrack);
    for (const d of mine) {
      if (d.kind === "message" && waiting) refetch = true;
      else if (applyUnread(track, d) === "refetch") refetch = true;
    }
    if (mine.every((d) => d.kind === "person")) return { data: q.data, refetch: false };
    return { data: q.loaded ? unreadView(track) : q.data, refetch };
  }
  if (waiting) return { data: q.data, refetch: true };
  let data = q.data;
  for (const d of mine) {
    const next = applyFact(q, data, d);
    if (next === "refetch") return { data: q.data, refetch: true };
    data = next;
  }
  return { data, refetch };
}
