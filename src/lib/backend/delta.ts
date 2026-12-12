// Realtime deltas (server/src/realtime.rs `Delta`): small facts the server
// pushes so clients update their cached unread.get / channels.get in place
// instead of refetching them on every message. No imports: also loaded by
// node (e2e/realtime-delta.test.mjs, e2e/load/realtime-load.mjs).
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
  | { kind: "activity"; channelId: string; at: number };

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

export const isDelta = (d: unknown): d is Delta => {
  if (!d || typeof d !== "object") return false;
  const x = d as Record<string, unknown>;
  if (typeof x.at !== "number") return false;
  if (x.kind === "message") return typeof x.target === "string" && typeof x.id === "string" && typeof x.mention === "boolean";
  if (x.kind === "read") return typeof x.target === "string";
  if (x.kind === "activity") return typeof x.channelId === "string";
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
  if (d.kind === "activity") return "ok";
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

/** Which cached queries each kind of delta updates. */
export const DELTA_QUERIES: Record<Delta["kind"], string> = { message: "unread.get", read: "unread.get", activity: "channels.get" };

/** A cached query as remote.ts keeps it (the parts deltas need). */
export type DeltaQuery = { name: string; loaded: boolean; inflight: boolean; data: unknown; track?: UnreadTrack | null };

/**
 * Apply the deltas meant for one cached query (mutates `q.track`). Returns
 * its data afterwards (`q.data` itself when unchanged) and whether to fetch
 * it (again): an answer on its way may or may not include a new message, so
 * it is fetched once more after it lands; reads hold for any answer and
 * always apply.
 */
export function applyToQuery(q: DeltaQuery, deltas: Delta[]): { data: unknown; refetch: boolean } {
  const mine = deltas.filter((d) => DELTA_QUERIES[d.kind] === q.name);
  if (!mine.length) return { data: q.data, refetch: false };
  const waiting = !q.loaded || q.inflight;
  let refetch = !q.loaded && !q.inflight;
  if (q.name === "unread.get") {
    const track = (q.track ??= trackUnread({}) as UnreadTrack);
    for (const d of mine) {
      if (d.kind === "message" && waiting) refetch = true;
      else if (applyUnread(track, d) === "refetch") refetch = true;
    }
    return { data: q.loaded ? unreadView(track) : q.data, refetch };
  }
  if (waiting) return { data: q.data, refetch: true };
  let data = q.data;
  for (const d of mine) {
    const next = d.kind === "activity" ? applyActivity(data, d) : "refetch";
    if (next === "refetch") return { data: q.data, refetch: true };
    data = next;
  }
  return { data, refetch };
}
