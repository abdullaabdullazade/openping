// node --test e2e/pages.test.mjs   (message list paging, src/lib/backend/pages.ts)
import assert from "node:assert/strict";
import test from "node:test";
import { PAGE_MAX, cursorOf, growPages, joinPages, splitFullPages } from "../src/lib/backend/pages.ts";

const msg = (i) => ({ _id: `m${String(i).padStart(6, "0")}`, _creationTime: Math.floor(i / 3) });
const older = (m, c) => m._creationTime < c[0] || (m._creationTime === c[0] && m._id < c[1]);
const parse = (s) => [Number(s.split("_")[0]), s.slice(s.indexOf("_") + 1)];
/** messages.get as the server answers it */
const answer = (db, p) => {
  let rows = [...db].reverse();
  if (p.cursor) rows = rows.filter((m) => older(m, parse(p.cursor)));
  if (p.endCursor) rows = rows.filter((m) => !older(m, parse(p.endCursor)));
  const page = rows.slice(0, Math.min(p.numItems, PAGE_MAX));
  return { page, isDone: rows.length <= page.length, continueCursor: page.length ? cursorOf(page.at(-1)) : "" };
};
const settle = (db, pages) => {
  for (let i = 0; i < 100; i++) {
    const results = pages.map((p) => answer(db, p));
    const next = splitFullPages(pages, results);
    if (next === pages) return { pages, results, items: joinPages(results) };
    pages = next;
  }
  assert.fail("splitting never ends");
};
const first = [{ numItems: 20, cursor: null }];

test("scrolling back reaches the first message", () => {
  const db = Array.from({ length: 1003 }, (_, i) => msg(i));
  let s = settle(db, first);
  let loads = 0;
  while (!s.results.at(-1).isDone) {
    s = settle(db, growPages(s.pages, s.results.at(-1), 20));
    assert.ok(++loads < 100);
  }
  assert.deepEqual(s.items, [...db].reverse());
  assert.ok(s.pages.length <= 12);
});

test("no gap when messages arrive, however many", () => {
  const db = Array.from({ length: 500 }, (_, i) => msg(i));
  let s = settle(db, first);
  for (let i = 0; i < 10; i++) s = settle(db, growPages(s.pages, s.results.at(-1), 20));
  const oldest = s.items.at(-1)._id;
  for (const n of [1, 150, 900]) {
    for (let i = 0; i < n; i++) db.push(msg(db.length));
    s = settle(db, s.pages);
    assert.deepEqual(s.items, [...db].reverse().slice(0, s.items.length));
    assert.equal(s.items.at(-1)._id, oldest);
  }
});

test("deleting the message at a page edge loses nothing", () => {
  let db = Array.from({ length: 400 }, (_, i) => msg(i));
  let s = settle(db, first);
  for (let i = 0; i < 8; i++) s = settle(db, growPages(s.pages, s.results.at(-1), 20));
  const edge = s.pages[0].endCursor;
  db = db.filter((m) => cursorOf(m) !== edge);
  s = settle(db, s.pages);
  assert.deepEqual(s.items, [...db].reverse().slice(0, s.items.length));
});
