// Which cached queries a scoped "invalidate" covers. No imports: also loaded
// by node (e2e/realtime-scope.test.mjs, e2e/load/realtime-load.mjs).

/** Where a change happened (server/src/realtime.rs `Scope`). */
export type Scope = { channelId?: string; conversationId?: string; threadId?: string; messageId?: string };

const PLACE_KEYS = ["channelId", "conversationId", "parentMessageId", "messageId", "id"] as const;

/**
 * Does a query with these args show the place that changed? Queries not tied
 * to one place (no channel / DM / thread / message id in their args, e.g.
 * unread.get) always match; the server only names those it means.
 */
export function matchesScope(args: unknown, scope?: Scope): boolean {
  if (!scope || !args || typeof args !== "object") return true;
  const a = args as Record<string, unknown>;
  const placed = PLACE_KEYS.filter((k) => typeof a[k] === "string");
  if (placed.length === 0) return true;
  const ids = [scope.channelId, scope.conversationId, scope.threadId, scope.messageId].filter(Boolean);
  return placed.some((k) => ids.includes(a[k] as string));
}

/** Does an "invalidate" (only + scope) cover this cached query? */
export function covers(name: string, args: unknown, only?: string[], scope?: Scope): boolean {
  // a scope only narrows a list of names; without names, everything refetches
  if (!Array.isArray(only)) return true;
  return only.includes(name) && matchesScope(args, scope);
}
