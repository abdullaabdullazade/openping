"use client";

// HTTP + WebSocket client for the Rust server.
// Queries are cached by (function, args); the server pushes "invalidate"
// over the WebSocket after a change. A plain one refetches every live query;
// a scoped one (`only` + `scope`, see server/src/realtime.rs) refetches only
// the named queries whose args point at the place that changed. Deltas
// (`delta`, see delta.ts) update cached unread.get / channels.get in place.

import { WS_URL } from "./mode";
import { covers, type Scope } from "./scope";
import { concerns, applyToQuery, forgetRead, isDelta, trackUnread, unreadView, type UnreadTrack } from "./delta";

export type { Scope };

export class ApiError extends Error {
  constructor(message: string, readonly status = 0) {
    super(message);
  }
}

/**
 * The server is down or restarting (network error, or a 5xx from the proxy),
 * as opposed to a real answer like "not found" or "signed out". Callers retry
 * these instead of treating them as an empty result.
 */
export const isTransient = (err: unknown) =>
  err instanceof TypeError || (err instanceof ApiError && err.status >= 500);

// ---- connection state --------------------------------------------------------

let online = true;
const onlineListeners = new Set<() => void>();
function setOnline(v: boolean) {
  if (online === v) return;
  online = v;
  onlineListeners.forEach((l) => l());
  // back: refresh everything that may have failed meanwhile
  if (v) invalidateAll();
}
export const isOnline = () => online;
export function subscribeOnline(l: () => void) {
  onlineListeners.add(l);
  return () => void onlineListeners.delete(l);
}

/** fetch that records whether the server answered at all */
async function call(url: string, body: unknown, headers?: Record<string, string>): Promise<Response> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      credentials: "same-origin",
      body: JSON.stringify(body ?? {}),
      keepalive: url.endsWith("/unread.markRead"), // sent while the page closes
    });
    // the web proxy answers 500/502/503/504 while the API server is down
    setOnline(res.status < 500);
    return res;
  } catch (e) {
    setOnline(false);
    throw e;
  }
}

export type NotifyEvent = { title: string; body: string; url: string };
let onNotify: ((n: NotifyEvent) => void) | null = null;
export const setNotifyHandler = (fn: ((n: NotifyEvent) => void) | null) => {
  onNotify = fn;
};

/** Called when the server says the session is gone (set by auth.ts). */
let onUnauthorized: (() => void) | null = null;
export const setUnauthorizedHandler = (fn: () => void) => {
  onUnauthorized = fn;
};

export async function rpc<R>(name: string, args: unknown): Promise<R> {
  return (await rpcWithHint<R>(name, args)).data;
}

/**
 * What a mutation touched (server header), to refetch only that. `covered`:
 * queries the server keeps up to date for the author with deltas.
 */
export type InvalidateHint = { only?: string[]; scope?: Scope; covered?: string[] };

const ETAG = "x-openping-etag";

/** `etag`: the answer we hold ("" for none); `same` comes back when it still is the answer. */
async function rpcWithHint<R>(
  name: string,
  args: unknown,
  etag?: string
): Promise<{ data: R; hint: InvalidateHint | null; etag?: string; same?: boolean }> {
  const res = await call(`/api/rpc/${name}`, args, etag === undefined ? undefined : { [ETAG]: etag });
  if (etag && res.status === 204) return { data: undefined as R, hint: null, etag, same: true };
  const text = await res.text();
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    console.warn(`[backend] ${name}: unreadable response`, res.status, JSON.stringify(text.slice(0, 200)));
    throw new ApiError(`Bad response from server (${res.status})`, res.status);
  }
  if (res.status === 401) onUnauthorized?.();
  if (!res.ok) throw new ApiError((data as { error?: string }).error ?? `Request failed (${res.status})`, res.status);
  let hint: InvalidateHint | null = null;
  try {
    const h = res.headers.get("x-openping-invalidate");
    if (h) hint = JSON.parse(h) as InvalidateHint;
  } catch {
    hint = null; // unreadable: refetch everything
  }
  return { data: data as R, hint, etag: res.headers.get(ETAG) ?? undefined };
}

/**
 * Run a mutation, then refetch what it changed right away (without waiting
 * for the WebSocket): only the queries the server named, or everything.
 */
export async function mutate<R>(name: string, args: unknown): Promise<R> {
  const { data, hint } = await rpcWithHint<R>(name, args);
  if (hint && Array.isArray(hint.only)) {
    const covered = deltaActive() && Array.isArray(hint.covered) ? hint.covered : [];
    invalidateAll(hint.only.filter((n) => !covered.includes(n)), hint.scope);
  } else invalidateAll();
  return data;
}

// ---- query cache -----------------------------------------------------------

type Entry = {
  name: string;
  args: unknown;
  data: unknown;
  loaded: boolean;
  inflight: boolean;
  dirty: boolean;
  listeners: Set<() => void>;
  /** consecutive failed first loads while the server was unreachable */
  retries?: number;
  /** tag of the answer `data` holds; none once a delta changed it */
  etag?: string;
  /** when the last answer arrived (Date.now()) */
  fetchedAt?: number;
  /** unread.get: the answer + deltas since (delta.ts) */
  track?: UnreadTrack | null;
};

const cache = new Map<string, Entry>();

export const queryKey = (name: string, args: unknown) => `${name}|${JSON.stringify(args ?? {})}`;

/**
 * Structural sharing: reuse the old objects wherever the new data is equal, so
 * a refetch that changed nothing (or one message) doesn't re-render everything.
 */
export function share(prev: unknown, next: unknown): unknown {
  if (prev === next) return prev;
  if (Array.isArray(prev) && Array.isArray(next)) {
    let same = prev.length === next.length;
    const out = next.map((n, i) => {
      const v = share(prev[i], n);
      if (v !== prev[i]) same = false;
      return v;
    });
    return same ? prev : out;
  }
  if (prev && next && typeof prev === "object" && typeof next === "object" && !Array.isArray(prev) && !Array.isArray(next)) {
    const p = prev as Record<string, unknown>;
    const n = next as Record<string, unknown>;
    const nk = Object.keys(n);
    let same = nk.length === Object.keys(p).length;
    const out: Record<string, unknown> = {};
    for (const k of nk) {
      out[k] = share(p[k], n[k]);
      if (out[k] !== p[k]) same = false;
    }
    return same ? prev : out;
  }
  return next;
}

async function load(key: string) {
  const e = cache.get(key);
  if (!e) return;
  if (e.inflight) {
    e.dirty = true; // refetch again once the current request finishes
    return;
  }
  e.inflight = true;
  e.dirty = false;
  const before = e.data;
  const wasLoaded = e.loaded;
  try {
    const { data: fresh, etag, same } = await rpcWithHint(e.name, e.args, e.etag ?? "");
    // (a delta that came in meanwhile dropped e.etag: ask again in full)
    if (same && e.etag !== etag) e.dirty = true;
    e.etag = same ? e.etag : etag;
    if (same) {
      // still what we show
    } else if (e.name === "unread.get") {
      // read times heard over the socket still apply to this answer, so what
      // we show may differ from it
      e.etag = undefined;
      e.track = trackUnread(fresh, e.track);
      e.data = share(e.data, e.track ? unreadView(e.track) : fresh);
    } else e.data = share(e.data, fresh);
    e.fetchedAt = Date.now();
  } catch (err) {
    if (isTransient(err)) {
      // server down / restarting: keep what we had. A first load stays
      // "loading" (not null = "doesn't exist") and tries again shortly.
      e.inflight = false;
      if (!e.loaded) {
        const n = (e.retries = (e.retries ?? 0) + 1);
        setTimeout(() => cache.get(key) === e && e.listeners.size > 0 && void load(key), Math.min(1000 * 2 ** n, 15_000));
        return;
      }
      if (e.dirty) void load(key);
      return;
    }
    console.warn(`[backend] ${e.name} failed:`, err);
    if (!e.loaded) e.data = null;
  }
  e.retries = 0;
  e.loaded = true;
  e.inflight = false;
  // nothing changed: don't wake React at all
  if (!wasLoaded || e.data !== before) e.listeners.forEach((l) => l());
  if (e.dirty) void load(key);
}

export function subscribeQuery(name: string, args: unknown, listener: () => void) {
  const key = queryKey(name, args);
  let e = cache.get(key);
  if (!e) {
    e = { name, args, data: undefined, loaded: false, inflight: false, dirty: false, listeners: new Set() };
    cache.set(key, e);
  }
  e.listeners.add(listener);
  if (!e.loaded && !e.inflight) void load(key);
  ensureSocket();
  return () => {
    e.listeners.delete(listener);
    // keep data for quick back-navigation, drop entries nobody watches later
    if (e.listeners.size === 0) setTimeout(() => e.listeners.size === 0 && cache.delete(key), 60_000);
  };
}

/** Start loading a query nobody shows yet (e.g. a channel under the pointer). */
export function prefetchQuery(name: string, args: unknown) {
  const key = queryKey(name, args);
  const e = cache.get(key);
  if (e?.loaded || e?.inflight) return;
  subscribeQuery(name, args, () => {})(); // load, then let it expire unless the page subscribes
}

export function readQuery(name: string, args: unknown): { loaded: boolean; data: unknown } | undefined {
  return cache.get(queryKey(name, args));
}

/** Refetch every query someone is watching (or only the matching ones). */
export function invalidateAll(only?: string[], scope?: Scope) {
  // a full refresh (reconnect, "mark unread" elsewhere, lost events) also
  // drops the read times deltas rely on
  if (!Array.isArray(only)) for (const e of cache.values()) if (e.track) forgetRead(e.track);
  for (const [key, e] of cache) {
    if (!covers(e.name, e.args, only, scope)) continue;
    if (e.listeners.size > 0) void load(key);
    else cache.delete(key);
  }
}

/**
 * Server events are coalesced: a burst (say five messages in 30 ms) refetches
 * each matching query once, at most this long after the first event.
 */
export const INVALIDATE_DEBOUNCE_MS = 50;
const pending = new Set<string>();
/** entries changed by deltas: listeners are told at the next flush */
const touched = new Set<string>();
let pendingAll = false;
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function invalidateSoon(only?: string[], scope?: Scope) {
  if (!Array.isArray(only)) pendingAll = true;
  else for (const [key, e] of cache) if (covers(e.name, e.args, only, scope)) pending.add(key);
  flushTimer ??= setTimeout(flushPending, INVALIDATE_DEBOUNCE_MS);
}

function flushPending() {
  flushTimer = null;
  const all = pendingAll;
  const keys = [...pending];
  pendingAll = false;
  pending.clear();
  for (const key of touched) cache.get(key)?.listeners.forEach((l) => l());
  touched.clear();
  if (all) return invalidateAll();
  for (const key of keys) {
    const e = cache.get(key);
    if (!e) continue;
    if (e.listeners.size > 0) void load(key);
    else cache.delete(key);
  }
}

export type TypingEvent = {
  channelId?: string | null;
  conversationId?: string | null;
  parentMessageId?: string | null;
  memberId: string;
  name?: string | null;
};
let onTyping: ((t: TypingEvent) => void) | null = null;
/** Someone started a huddle in a DM / channel with you: ring (see incoming-call.tsx). */
export type RingEvent = {
  huddleId: string;
  workspaceId: string;
  conversationId?: string | null;
  channelId?: string | null;
  channelName?: string | null;
  memberId: string;
  name: string;
  image?: string | null;
};
let onRing: ((r: RingEvent) => void) | null = null;
export const setRingHandler = (fn: ((r: RingEvent) => void) | null) => {
  onRing = fn;
};

export const setTypingHandler = (fn: ((t: TypingEvent) => void) | null) => {
  onTyping = fn;
};

/** Fire-and-forget message to the server over the WebSocket. */
export function sendSocket(data: unknown) {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(data));
}

export function clearCache() {
  cache.clear();
  pending.clear();
  touched.clear();
  pendingAll = false;
}

// ---- deltas ----------------------------------------------------------------

/** The node we're connected to said it sends deltas (socket "hello"). */
let deltaCaps = false;

/**
 * Deltas keep the cache current (delta.ts): the socket is open to a node
 * that sends them. Otherwise callers refetch as before.
 */
export const deltaActive = () => deltaCaps && socket?.readyState === WebSocket.OPEN;

/** Apply server deltas to the cached queries they update (or refetch them). */
function applyDeltas(ws: unknown, list: unknown[]) {
  const deltas = list.filter(isDelta);
  if (deltas.length < list.length) console.warn("[backend] unknown realtime delta ignored");
  for (const [key, e] of cache) {
    const mine = deltas.filter((d) => concerns(e, d));
    if (!mine.length) continue;
    // (a query without a workspace names its channel, DM or person instead)
    const of = (e.args as { workspaceId?: unknown } | null)?.workspaceId;
    if (typeof ws === "string" && typeof of === "string" && of !== ws) continue;
    if (e.listeners.size === 0) {
      cache.delete(key); // nobody shows it: load fresh when someone does
      continue;
    }
    const { data: next, refetch } = applyToQuery(e, mine);
    if (refetch) void load(key);
    const data = share(e.data, next);
    if (data !== e.data) {
      e.data = data;
      e.etag = undefined;
      touched.add(key);
    }
  }
  if (touched.size) flushTimer ??= setTimeout(flushPending, INVALIDATE_DEBOUNCE_MS);
}

/** I read this channel / DM up to `at`: clear its badge before the server confirms. */
export function readHere(workspaceId: string, target: string, at: number) {
  if (deltaActive()) applyDeltas(workspaceId, [{ kind: "read", target, at }]);
}

/** "Mark unread": the read time went back, earlier reads no longer hold. */
export function forgetUnreadRead(target: string) {
  for (const e of cache.values()) if (e.track) forgetRead(e.track, target);
}

const KEPT_BY_DELTAS = ["unread.get", "channels.get", "messages.get", "presence.get"];

/** Refetch delta-kept queries whose last answer is older than `maxAgeMs` (self-healing). */
function reconcile(maxAgeMs: number) {
  if (!deltaActive()) return;
  const now = Date.now();
  for (const [key, e] of cache) {
    if (KEPT_BY_DELTAS.includes(e.name) && e.listeners.size > 0 && now - (e.fetchedAt ?? 0) > maxAgeMs) void load(key);
  }
}
/** every few minutes, and when the window comes back after a minute */
export const RECONCILE_MS = 5 * 60_000;
const RECONCILE_ON_FOCUS_MS = 60_000;

// ---- realtime --------------------------------------------------------------

let socket: WebSocket | null = null;
/** set by closeSocket (sign out): don't reconnect until the app asks again */
let closedOnPurpose = false;
let connecting = false;
let retry = 0;

export function ensureSocket() {
  if (typeof window === "undefined" || socket || connecting) return;
  closedOnPurpose = false;
  connecting = true;
  void (async () => {
    try {
      const { ticket } = await rpcAuth<{ ticket: string }>("ws-ticket");
      // what this client applies: "delta" is all that older nodes know
      const ws = new WebSocket(`${WS_URL}?ticket=${encodeURIComponent(ticket)}&caps=delta,facts`);
      socket = ws;
      deltaCaps = false;
      ws.onopen = () => {
        setOnline(true);
        // catch up on anything that changed before the socket was listening
        // (a reconnect, or a message sent between the first fetch and this open)
        if (retry > 0 || cache.size > 0) invalidateAll();
        retry = 0;
      };
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === "invalidate") {
            invalidateSoon(Array.isArray(msg.only) ? msg.only : undefined, msg.scope);
            if (Array.isArray(msg.delta)) {
              try {
                applyDeltas(msg.workspaceId, msg.delta);
              } catch (err) {
                // never leave them stale: refetch what the deltas were for
                console.warn("[backend] realtime delta failed:", err);
                invalidateSoon();
              }
            }
          } else if (msg.type === "hello") deltaCaps = Array.isArray(msg.caps) && msg.caps.includes("delta");
          else if (msg.type === "notify") onNotify?.(msg as NotifyEvent);
          else if (msg.type === "typing") onTyping?.(msg as TypingEvent);
          else if (msg.type === "ring") onRing?.(msg as RingEvent);
        } catch {
          /* ignore */
        }
      };
      ws.onclose = () => {
        if (socket === ws) {
          socket = null;
          deltaCaps = false;
        }
        if (!closedOnPurpose) scheduleReconnect();
      };
    } catch (e) {
      // signed out: wait until the app opens the socket again after sign-in
      if (e instanceof ApiError && /401|unauthor|sign in|session/i.test(e.message)) return;
      scheduleReconnect(); // server down
    } finally {
      connecting = false;
    }
  })();
}

let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleReconnect() {
  if (reconnectTimer) return;
  retry = Math.min(retry + 1, 4);
  // 1s, 2s, 4s, 8s max (+ jitter so a server restart isn't hit by everyone at once)
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    ensureSocket();
  }, 500 * 2 ** retry + Math.random() * 500);
}

if (typeof window !== "undefined") {
  // reconnect right away when the network or the window comes back
  const now = () => {
    if (!socket && reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
      ensureSocket();
    }
  };
  window.addEventListener("online", now);
  window.addEventListener("focus", now);
  window.addEventListener("focus", () => reconcile(RECONCILE_ON_FOCUS_MS));
  setInterval(() => reconcile(RECONCILE_MS - 30_000), RECONCILE_MS + Math.random() * 30_000);
}

export function closeSocket() {
  closedOnPurpose = true;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  socket?.close();
  socket = null;
}

// ---- auth ------------------------------------------------------------------

export async function rpcAuth<R>(path: string, body?: unknown): Promise<R> {
  const res = await call(`/api/auth/${path}`, body);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError((data as { error?: string }).error ?? `Request failed (${res.status})`, res.status);
  return data as R;
}
