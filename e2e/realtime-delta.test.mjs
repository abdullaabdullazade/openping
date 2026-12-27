// Unit tests for realtime deltas (src/lib/backend/delta.ts): the client keeps
// unread.get / channels.get current from server facts instead of refetching.
// Run: node --test e2e/realtime-delta.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyActivity, applyToQuery, concerns, applyUnread, forgetRead, isDelta, trackUnread, unreadView } from "../src/lib/backend/delta.ts";

const msg = (target, id, at, mention = false) => ({ kind: "message", target, id, at, mention });
const read = (target, at) => ({ kind: "read", target, at });

test("messages add up; mentions flagged by the server; same shape as unread.get", () => {
  const t = trackUnread({ c1: { unread: 2, mentions: 1, last: 100 } });
  assert.equal(applyUnread(t, msg("c1", "m3", 110)), "ok");
  assert.equal(applyUnread(t, msg("c2", "m4", 120, true)), "ok");
  assert.equal(applyUnread(t, msg("d1", "m5", 130, true)), "ok"); // a DM: the server says "mention"
  assert.deepEqual(unreadView(t), {
    c1: { unread: 3, mentions: 1, last: 110 },
    c2: { unread: 1, mentions: 1, last: 120 },
    d1: { unread: 1, mentions: 1, last: 130 },
  });
});

test("no double counting: heard twice, or already in the answer", () => {
  const t = trackUnread({ c1: { unread: 1, mentions: 0, last: 100 } });
  applyUnread(t, msg("c1", "m1", 100)); // the answer's own newest message
  applyUnread(t, msg("c1", "m0", 90)); // older than the answer: in it
  applyUnread(t, msg("c1", "m2", 105));
  applyUnread(t, msg("c1", "m2", 105));
  assert.deepEqual(unreadView(t), { c1: { unread: 2, mentions: 0, last: 105 } });
});

test("out-of-order deltas are each counted once", () => {
  const t = trackUnread({});
  applyUnread(t, msg("c1", "b", 20));
  applyUnread(t, msg("c1", "a", 10)); // delivered late through another node
  assert.deepEqual(unreadView(t), { c1: { unread: 2, mentions: 0, last: 20 } });
});

test("read zeroes what it covers, keeps what came after", () => {
  const t = trackUnread({ c1: { unread: 4, mentions: 2, last: 100 }, c2: { unread: 1, mentions: 0, last: 50 } });
  applyUnread(t, msg("c1", "m5", 110, true));
  applyUnread(t, msg("c1", "m6", 130));
  applyUnread(t, read("c1", 120)); // read on another device at 120
  assert.deepEqual(unreadView(t), { c1: { unread: 1, mentions: 0, last: 130 }, c2: { unread: 1, mentions: 0, last: 50 } });
  applyUnread(t, read("c1", 130));
  assert.deepEqual(unreadView(t), { c2: { unread: 1, mentions: 0, last: 50 } });
});

test("a read older than the answer's newest message leaves the answer alone", () => {
  // the answer came after that read, so it already excludes what it covers
  const t = trackUnread({ c1: { unread: 1, mentions: 0, last: 100 } });
  applyUnread(t, read("c1", 90));
  assert.deepEqual(unreadView(t), { c1: { unread: 1, mentions: 0, last: 100 } });
});

test("a message older than a read heard before is not counted", () => {
  const t = trackUnread({});
  applyUnread(t, read("c1", 200));
  applyUnread(t, msg("c1", "late", 150));
  assert.deepEqual(unreadView(t), {});
  // and read times outlive a refetch (an answer from before the read is hidden)
  const t2 = trackUnread({ c1: { unread: 1, mentions: 1, last: 150 } }, t);
  assert.deepEqual(unreadView(t2), {});
  // until "mark unread" moves the read time back
  forgetRead(t2, "c1");
  assert.deepEqual(unreadView(t2), { c1: { unread: 1, mentions: 1, last: 150 } });
});

test("answers from a server without `last` (rolling upgrade) make the client refetch", () => {
  const t = trackUnread({ c1: { unread: 1, mentions: 0 } });
  assert.equal(applyUnread(t, msg("c1", "m", 5)), "refetch");
  assert.equal(applyUnread(t, read("c1", 5)), "refetch");
  assert.equal(applyUnread(t, msg("c2", "m", 5)), "ok"); // nothing to dedupe against
  assert.deepEqual(unreadView(t), { c1: { unread: 1, mentions: 0 }, c2: { unread: 1, mentions: 0, last: 5 } });
});

test("consumers see what they did before: muted filtered by the UI, mentions summed", () => {
  // tab-title.tsx / workspace-sidebar.jsx logic on top of the view
  const t = trackUnread({ c1: { unread: 1, mentions: 0, last: 1 } });
  applyUnread(t, msg("muted", "x", 2, true));
  applyUnread(t, msg("d1", "y", 3, true));
  const prefs = { muted: { muted: true } };
  let mentions = 0, chatter = false;
  for (const [id, u] of Object.entries(unreadView(t))) {
    if (prefs[id]?.muted) continue;
    mentions += u.mentions;
    if (u.unread) chatter = true;
  }
  assert.equal(mentions, 1);
  assert.equal(chatter, true);
});

test("channels.get lastActivity", () => {
  const list = [{ _id: "c1", name: "a", lastActivity: 10 }, { _id: "c2", name: "b", lastActivity: 50 }];
  const up = applyActivity(list, { kind: "activity", channelId: "c1", at: 20 });
  assert.notEqual(up, list);
  assert.equal(up[0].lastActivity, 20);
  assert.equal(up[1], list[1]); // untouched rows keep their identity (no re-render)
  assert.equal(applyActivity(list, { kind: "activity", channelId: "c2", at: 40 }), list); // not newer: same list
  assert.equal(applyActivity(list, { kind: "activity", channelId: "new", at: 40 }), "refetch"); // not listed
  assert.equal(applyActivity(null, { kind: "activity", channelId: "c1", at: 40 }), "refetch");
});

test("only well-formed deltas are applied", () => {
  assert.equal(isDelta(msg("c", "m", 1)), true);
  assert.equal(isDelta(read("c", 1)), true);
  assert.equal(isDelta({ kind: "activity", channelId: "c", at: 1 }), true);
  assert.equal(isDelta({ kind: "message", target: "c", id: "m", at: "1", mention: false }), false);
  assert.equal(isDelta({ kind: "future", at: 1 }), false);
  assert.equal(isDelta(null), false);
});

// ---- model check ---------------------------------------------------------------
// A simulated server (messages from others, my reads, unread.get answers) and a
// client that hears deltas late and out of order, refetching the way remote.ts
// does (a delta during a fetch -> fetch again). After everything is delivered
// the client's view must equal the server's unread.get, every time.

function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

function simulate(seed) {
  const r = rng(seed);
  const targets = ["c1", "c2", "d1"];
  const msgs = []; // { target, id, at, mention }
  const readAt = {}; // server read state
  let now = 1000;
  let seq = 0;
  const truth = () => {
    const out = {};
    for (const m of msgs) {
      if (m.at <= (readAt[m.target] ?? 0)) continue;
      const e = (out[m.target] ??= { unread: 0, mentions: 0, last: 0 });
      e.unread++;
      if (m.mention) e.mentions++;
      e.last = Math.max(e.last, m.at);
    }
    return out;
  };
  // client
  // the cached unread.get, as remote.ts keeps it
  const q = { name: "unread.get", loaded: false, inflight: false, data: undefined, track: null };
  let inflight = null; // { runAt, snapshot }
  let dirty = false;
  let refetches = 0;
  const queue = []; // { at, fn }
  const later = (delay, fn) => queue.push({ at: now + delay, fn });
  const startFetch = () => {
    refetches++;
    // the query runs a bit after it is sent and answers a bit later
    const runAt = now + Math.floor(r() * 5);
    inflight = { runAt, snapshot: null };
    q.inflight = true;
    later(runAt - now, () => (inflight.snapshot = truth()));
    later(runAt - now + 1 + Math.floor(r() * 30), () => {
      // remote.ts load()
      q.track = trackUnread(inflight.snapshot, q.track);
      q.data = unreadView(q.track);
      q.loaded = true;
      q.inflight = false;
      inflight = null;
      if (dirty) ((dirty = false), startFetch());
    });
  };
  // remote.ts applyDeltas
  const hear = (d) => {
    const { data, refetch } = applyToQuery(q, [d]);
    q.data = data;
    if (refetch) inflight ? (dirty = true) : startFetch();
  };
  startFetch();
  for (let step = 0; step < 300; step++) {
    now += 1 + Math.floor(r() * 10);
    // run everything due
    queue.sort((a, b) => a.at - b.at);
    while (queue.length && queue[0].at <= now) queue.shift().fn();
    const x = r();
    const target = targets[Math.floor(r() * targets.length)];
    if (x < 0.6) {
      const m = { target, id: `m${++seq}`, at: now, mention: target === "d1" || r() < 0.2 };
      msgs.push(m);
      const d = { kind: "message", ...m };
      later(Math.floor(r() * 60), () => hear(d)); // bus / socket delay, any order
    } else if (x < 0.9) {
      readAt[target] = Math.max(readAt[target] ?? 0, now);
      const d = read(target, readAt[target]);
      later(Math.floor(r() * 60), () => hear(d));
    } else if (!inflight && r() < 0.5) {
      startFetch(); // reconcile / focus
    }
  }
  // deliver the rest, let the last fetch land
  for (let guard = 0; queue.length && guard < 10000; guard++) {
    queue.sort((a, b) => a.at - b.at);
    const e = queue.shift();
    now = Math.max(now, e.at);
    e.fn();
  }
  return { view: q.data, truth: truth(), refetches };
}

test("model check: deltas heard late and out of order end where the server is", () => {
  let refetches = 0;
  for (let seed = 1; seed <= 300; seed++) {
    const { view, truth, refetches: n } = simulate(seed);
    refetches += n;
    assert.deepEqual(view, truth, `seed ${seed}`);
  }
  // deltas do most of the work: ~180 messages per run, each a refetch without
  // deltas; here ~15 are reconcile fetches and the rest messages landing
  // during a (deliberately slow, 1-35 ms) fetch
  assert.ok(refetches / 300 < 60, `refetches per run: ${refetches / 300}`);
});

test("applyToQuery: what remote.ts does with one cached query", () => {
  // channels.get during a fetch: fetch again; not listed: fetch
  const ch = { name: "channels.get", loaded: true, inflight: true, data: [{ _id: "c1", lastActivity: 1 }] };
  assert.deepEqual(applyToQuery(ch, [{ kind: "activity", channelId: "c1", at: 5 }]), { data: ch.data, refetch: true });
  ch.inflight = false;
  const r = applyToQuery(ch, [{ kind: "activity", channelId: "c1", at: 5 }, msg("c1", "m", 5)]);
  assert.deepEqual(r, { data: [{ _id: "c1", lastActivity: 5 }], refetch: false });
  // unread.get not loaded yet: reads are kept for the answer, messages wait for it
  const u = { name: "unread.get", loaded: false, inflight: true, data: undefined, track: null };
  assert.deepEqual(applyToQuery(u, [read("c1", 50)]), { data: undefined, refetch: false });
  assert.equal(applyToQuery(u, [msg("c1", "m", 60)]).refetch, true);
  u.track = trackUnread({ c1: { unread: 1, mentions: 0, last: 40 } }, u.track);
  assert.deepEqual(unreadView(u.track), {}); // the read heard during the fetch still applies
  // deltas for other queries: untouched
  assert.deepEqual(applyToQuery({ name: "messages.get", loaded: true, inflight: false, data: 1 }, [msg("c1", "m", 1)]), { data: 1, refetch: false });
});

// ---- facts

const query = (name, args, data) => ({ name, args, data, loaded: true, inflight: false });
const row = (id, at) => ({ _id: id, _creationTime: at });
const posted = (id, at, target = "c1") => ({ kind: "posted", target, id, at, message: row(id, at) });
const newest = (data, opts = {}) => query("messages.get", { channelId: "c1", paginationOpts: { numItems: 3, cursor: null, ...opts } }, data);
/** what messages.get answers for these rows (newest first) */
const answer = (rows, n = 3) => {
  const page = rows.slice(0, n);
  return { page, isDone: rows.length <= n, continueCursor: page.length ? `${page.at(-1)._creationTime}_${page.at(-1)._id}` : "" };
};

test("posted: the newest page ends up as a refetch would answer it", () => {
  let rows = [];
  const q = newest(answer(rows));
  for (let i = 1; i <= 6; i++) {
    rows = [row(`m${i}`, i), ...rows];
    const r = applyToQuery(q, [posted(`m${i}`, i)]);
    assert.equal(r.refetch, false);
    assert.deepEqual(r.data, answer(rows));
    q.data = r.data;
    assert.equal(applyToQuery(q, [posted(`m${i}`, i)]).data, q.data); // heard twice: same object
  }
});

test("posted: asks the server when the place in the list isn't certain", () => {
  const data = answer([row("m5", 5)]);
  assert.equal(applyToQuery(newest(data), [posted("m4", 4)]).refetch, true); // late
  assert.equal(applyToQuery({ ...newest(data), inflight: true }, [posted("m6", 6)]).refetch, true);
  const full = answer([row("c", 3), row("b", 2), row("a", 1)]);
  assert.equal(applyToQuery(newest(full, { endCursor: "1_a" }), [posted("d", 4)]).refetch, true); // frozen page, full
});

test("posted: only the newest page of that channel or DM", () => {
  const args = (a, cursor = null) => ({ name: "messages.get", args: { ...a, paginationOpts: { numItems: 20, cursor } } });
  assert.ok(concerns(args({ channelId: "c1" }), posted("m", 1)));
  assert.ok(concerns(args({ conversationId: "d1" }), posted("m", 1, "d1")));
  assert.ok(!concerns(args({ channelId: "c2" }), posted("m", 1)));
  assert.ok(!concerns(args({ channelId: "c1" }, "5_x"), posted("m", 1)));
  assert.ok(!concerns(args({ parentMessageId: "c1" }), posted("m", 1)));
});

test("presence", () => {
  const q = query("presence.get", {}, ["a", "b"]);
  assert.deepEqual(applyToQuery(q, [{ kind: "presence", on: ["c", "a"], off: ["b", "x"] }]).data, ["a", "c"]);
  assert.equal(applyToQuery(q, [{ kind: "presence", on: ["a"], off: ["x"] }]).data, q.data);
});

test("person: changed wherever they show, nothing else touched", () => {
  const user = (id) => ({ _id: id, name: "Old", image: "/x" });
  const member = (id, userId) => ({ _id: id, userId, statusEmoji: "" });
  const page = [
    { _id: "m1", member: member("a", "ua"), user: user("ua") },
    { _id: "m2", member: member("b", "ub"), user: user("ub") },
    { _id: "m3", member: member("a", "ua"), user: { _id: "ua", name: "Jenkins" }, appName: "Jenkins" },
  ];
  const q = newest({ page, isDone: true, continueCursor: "" });
  const d = { kind: "person", memberId: "a", userId: "ua", member: { statusEmoji: "🌴", statusExpiresAt: null }, user: { name: "New", image: null } };
  const out = applyToQuery(q, [d]).data.page;
  assert.deepEqual(out[0].user, { _id: "ua", name: "New" });
  assert.deepEqual(out[0].member, { _id: "a", userId: "ua", statusEmoji: "🌴", statusExpiresAt: null });
  assert.equal(out[1], page[1]);
  assert.equal(out[2].user.name, "Jenkins"); // an app's message keeps the app's name
  assert.equal(applyToQuery(q, [{ ...d, memberId: "z", userId: "uz" }]).data, q.data);
});

test("joined: added once to every list", () => {
  const joiner = { _id: "n", userId: "un", user: { _id: "un", name: "Leyla" } };
  const d = { kind: "joined", member: joiner, channels: [["c1", 3]] };
  const twice = (q) => {
    const once = applyToQuery(q, [d]).data;
    assert.deepEqual(applyToQuery({ ...q, data: once }, [d]).data, once);
    return once;
  };
  assert.deepEqual(twice(query("members.get", {}, [{ _id: "a" }])), [{ _id: "a" }, joiner]);
  assert.deepEqual(twice(query("channels.members", { id: "c1" }, ["a"])), ["a", "n"]);
  assert.deepEqual(twice(query("channels.members", { id: "c2" }, ["a"])), ["a"]);
  assert.deepEqual(twice(query("channels.get", {}, [{ _id: "c1", memberCount: 2 }, { _id: "c2", memberCount: 1 }])), [{ _id: "c1", memberCount: 3 }, { _id: "c2", memberCount: 1 }]);
  const dm = (id, name, lastTime) => ({ memberId: id, user: { name }, lastTime });
  assert.deepEqual(twice(query("dms.list", {}, [dm("x", "Zaur", 9), dm("a", "Aysel", 0), dm("r", "Rauf", 0)])).map((x) => x.memberId), ["x", "a", "n", "r"]);
});
