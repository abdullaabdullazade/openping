// Pages of a newest-first list that changes while you read it (messages.get).
// No imports: also loaded by node (e2e/pages.test.mjs).
//
// The newest page grows until PAGE_FREEZE items. Then it is frozen: it keeps
// its older edge (`endCursor`), so new messages make it longer instead of
// pushing old ones out, and older history loads in pages of its own.

export type PageOpts = { numItems: number; cursor: string | null; endCursor?: string };
type Item = { _id: string; _creationTime: number };
type Result<T> = { page: T[]; isDone: boolean; continueCursor: string };

/** Most items the server returns for one request (server/src/rpc.rs PAGE_MAX). */
export const PAGE_MAX = 200;
/** Frozen at half of that: room for new messages before it must be split. */
export const PAGE_FREEZE = 100;

/** Position of an item in the list, as the server writes `continueCursor`. */
export const cursorOf = (m: Item) => `${m._creationTime}_${m._id}`;

/** The page list after "load `n` more". `last`: what the oldest page answered. */
export function growPages(pages: PageOpts[], last: Result<unknown>, n: number): PageOpts[] {
  const p = pages[pages.length - 1];
  if (last.isDone) return pages;
  if (p.numItems + n <= PAGE_FREEZE) return [...pages.slice(0, -1), { ...p, numItems: p.numItems + n }];
  return [
    ...pages.slice(0, -1),
    { ...p, numItems: PAGE_MAX, endCursor: last.continueCursor },
    { numItems: n, cursor: last.continueCursor },
  ];
}

/**
 * A frozen page that no longer fits in one answer (many new messages) becomes
 * two, so nothing between it and the next page is lost. Same array if all fit.
 */
export function splitFullPages<T extends Item>(pages: PageOpts[], results: Result<T>[]): PageOpts[] {
  const i = pages.findIndex((p, k) => p.endCursor && !results[k].isDone && results[k].page.length > 1);
  if (i < 0) return pages;
  const items = results[i].page;
  const cut = cursorOf(items[Math.floor(items.length / 2) - 1]);
  return [
    ...pages.slice(0, i),
    { ...pages[i], endCursor: cut },
    { ...pages[i], cursor: cut },
    ...pages.slice(i + 1),
  ];
}

/** All items, newest first, each once. */
export function joinPages<T extends Item>(results: Result<T>[]): T[] {
  if (results.length === 1) return results[0].page;
  const seen = new Set<string>();
  return results.flatMap((r) => r.page).filter((m) => !seen.has(m._id) && !!seen.add(m._id));
}
