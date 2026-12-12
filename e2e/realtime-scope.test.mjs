// Unit test for the client side of scoped realtime events (src/lib/backend/scope.ts).
// Run: node --test e2e/realtime-scope.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { covers, matchesScope } from "../src/lib/backend/scope.ts";

const ch = { channelId: "c1", paginationOpts: { numItems: 20, cursor: null } };

test("no names = refetch everything (also unknown / legacy events)", () => {
  assert.equal(covers("members.get", { workspaceId: "w" }), true);
  assert.equal(covers("messages.get", ch, undefined, { channelId: "other" }), true);
});

test("names without scope behave as before (only the named queries)", () => {
  assert.equal(covers("presence.get", { workspaceId: "w" }, ["presence.get"]), true);
  assert.equal(covers("members.get", { workspaceId: "w" }, ["presence.get"]), false);
});

test("scoped: a named query refetches only for the place that changed", () => {
  const only = ["messages.get", "unread.get", "pins.list"];
  assert.equal(covers("messages.get", ch, only, { channelId: "c1" }), true);
  assert.equal(covers("messages.get", { ...ch, channelId: "c2" }, only, { channelId: "c1" }), false);
  assert.equal(covers("pins.list", { conversationId: "d1" }, only, { channelId: "c1" }), false);
  // not tied to a place: refetches whenever named
  assert.equal(covers("unread.get", { workspaceId: "w" }, only, { channelId: "c1" }), true);
  // not named: never
  assert.equal(covers("channels.get", { workspaceId: "w" }, only, { channelId: "c1" }), false);
});

test("threads and messages match by root / message id", () => {
  const s = { channelId: "c1", threadId: "root", messageId: "reply" };
  assert.equal(matchesScope({ parentMessageId: "root", paginationOpts: {} }, s), true);
  assert.equal(matchesScope({ parentMessageId: "other" }, s), false);
  assert.equal(matchesScope({ id: "root" }, s), true); // messages.getById of the thread's root
  assert.equal(matchesScope({ messageId: "root" }, s), true); // threads.following
  assert.equal(matchesScope({ id: "unrelated" }, s), false);
  assert.equal(matchesScope({ conversationId: "d1" }, { conversationId: "d1", messageId: "m" }), true);
});
