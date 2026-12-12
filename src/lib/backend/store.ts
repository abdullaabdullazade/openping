// In-browser mock database used until the Go backend exists.
// Persists to localStorage so data survives reloads. NOT for production:
// passwords are stored in plain text and there is no server-side security.

import type { Doc, Id, TableName } from "./types";
import { seed } from "./seed";

const DB_KEY = "openping-mock-db-v2";
const SESSION_KEY = "openping-session-v1";

type Tables = { [T in TableName]: Doc<T>[] };

export interface DB extends Tables {
  passwords: Record<string, string>; // email -> password (mock only)
}

const emptyDb = (): DB => ({
  users: [],
  workspaces: [],
  members: [],
  channels: [],
  conversations: [],
  messages: [],
  reactions: [],
  saved: [],
  huddles: [],
  _storage: [],
  passwords: {},
});

let db: DB | null = null;
let version = 0;
const listeners = new Set<() => void>();

const isBrowser = () => typeof window !== "undefined";

export function getDb(): DB {
  if (db) return db;
  if (!isBrowser()) return emptyDb();
  const raw = window.localStorage.getItem(DB_KEY);
  if (raw) {
    try {
      db = { ...emptyDb(), ...(JSON.parse(raw) as DB) };
      return db;
    } catch {
      // fall through to reseed
    }
  }
  db = seed(emptyDb());
  persist();
  return db;
}

function persist() {
  if (!isBrowser() || !db) return;
  try {
    window.localStorage.setItem(DB_KEY, JSON.stringify(db));
  } catch {
    // quota exceeded (large images) - keep working in memory
  }
}

export function commit() {
  persist();
  version += 1;
  listeners.forEach((l) => l());
}

export function subscribe(listener: () => void) {
  listeners.add(listener);
  const onStorage = (e: StorageEvent) => {
    // keep multiple tabs in sync (simulates realtime between users)
    if (e.key === DB_KEY || e.key === SESSION_KEY) {
      db = null;
      version += 1;
      listener();
    }
  };
  if (isBrowser()) window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    if (isBrowser()) window.removeEventListener("storage", onStorage);
  };
}

export const getVersion = () => version;
/** Server render: report "not loaded" so queries return undefined (loading). */
export const getServerVersion = () => -1;

export function newId<T extends TableName>(): Id<T> {
  const rnd =
    isBrowser() && "randomUUID" in crypto
      ? crypto.randomUUID()
      : Math.random().toString(36).slice(2) + Date.now().toString(36);
  return rnd.replace(/-/g, "") as Id<T>;
}

export function insert<T extends TableName>(
  table: T,
  value: Omit<Doc<T>, "_id" | "_creationTime">
): Id<T> {
  const doc = { ...value, _id: newId<T>(), _creationTime: Date.now() } as unknown as Doc<T>;
  (getDb()[table] as Doc<T>[]).push(doc);
  return doc._id as Id<T>;
}

export function get<T extends TableName>(
  table: T,
  id: Id<T> | undefined | null
): Doc<T> | null {
  if (!id) return null;
  return ((getDb()[table] as Doc<T>[]).find((d) => d._id === id) ??
    null) as Doc<T> | null;
}

export function patch<T extends TableName>(
  table: T,
  id: Id<T>,
  value: Partial<Doc<T>>
) {
  const doc = get(table, id);
  if (doc) Object.assign(doc, value);
}

export function remove<T extends TableName>(table: T, id: Id<T>) {
  const d = getDb();
  (d[table] as Doc<T>[]) = (d[table] as Doc<T>[]).filter((x) => x._id !== id);
}

// ---- session ---------------------------------------------------------------

export function getSessionUserId(): Id<"users"> | null {
  if (!isBrowser()) return null;
  return (window.localStorage.getItem(SESSION_KEY) as Id<"users">) || null;
}

export function setSessionUserId(id: Id<"users"> | null) {
  if (!isBrowser()) return;
  if (id) window.localStorage.setItem(SESSION_KEY, id);
  else window.localStorage.removeItem(SESSION_KEY);
  commit();
}

export function resetMockDb() {
  if (!isBrowser()) return;
  window.localStorage.removeItem(DB_KEY);
  window.localStorage.removeItem(SESSION_KEY);
  db = null;
  commit();
}
