// `listSessionsSince`: the session list the weekly check-up reads. opencode orders sessions by their update time and pages by cursor, so the walk must
// follow the cursor past the 500 newest and stop at the first session older than the window, and it must never hand back a silently short list.
import { test } from "node:test";
import assert from "node:assert/strict";
import { _setOcTransport, _resetSessionDirectoryCache, listSessionsSince, SESSIONS_SINCE_MAX_PAGES, cachedSessionDirectory } from "./opencode.mjs";
import { json, makeWithV2 } from "./fixtures/opencodeV2Router.mjs";

const withV2 = makeWithV2({ setTransport: _setOcTransport, resetSessionDirectoryCache: _resetSessionDirectoryCache });

const T0 = Date.parse("2026-12-06T09:00:00Z");
const MINUTE = 60_000;
const session = (i, updated = T0 - i * MINUTE) => ({ id: `ses_${i}`, location: { directory: `/work/p${i % 3}` }, time: { created: updated - MINUTE, updated } });

/** A fake opencode list: `all` newest update first, 100 per page, an opaque cursor that is the index of the next one (always present after a non-empty page, as opencode's is). */
const pagedRoute = (all) => ({
  "GET /api/session": ({ query }) => {
    const start = query.cursor ? Number(query.cursor) : 0;
    const page = all.slice(start, start + Number(query.limit));
    return { data: page, cursor: { next: page.length ? String(start + page.length) : null } };
  },
});

test("follows the cursor past the 500 newest and stops at the first session older than the window", async () => {
  const all = Array.from({ length: 650 }, (_, i) => session(i));
  let out;
  const calls = await withV2(pagedRoute(all), async () => {
    out = await listSessionsSince(T0 - 599 * MINUTE);
  });
  assert.equal(out.length, 600, "sessions 0..599 are inside the window, though only the first 500 are the newest 500");
  assert.equal(out[0].id, "ses_0");
  assert.equal(out.at(-1).id, "ses_599");
  assert.equal(out.at(-1).directory, "/work/p2", "mapped like listSessions");
  assert.equal(calls.length, 7, "the 7th page holds the first old session and ends the walk: no page beyond it is read");
  assert.equal(calls[0].query.order, "desc", "the first page names its order");
  assert.equal(calls[1].query.order, undefined, "a cursor carries the order");
  assert.equal(calls[1].query.cursor, "100");
});

test("a short page ends the walk; nothing older than the window is returned; the sessions' directories are remembered", async () => {
  const all = Array.from({ length: 30 }, (_, i) => session(i));
  let out;
  const calls = await withV2(pagedRoute(all), async () => {
    out = await listSessionsSince(T0 - 10 * MINUTE);
    assert.equal(cachedSessionDirectory("ses_4"), "/work/p1");
  });
  assert.equal(out.length, 11, "the session exactly at the start is inside");
  assert.equal(calls.length, 1);
});

test("a window that reaches the very first session returns everything", async () => {
  const all = Array.from({ length: 250 }, (_, i) => session(i));
  let out;
  await withV2(pagedRoute(all), async () => {
    out = await listSessionsSince(0);
  });
  assert.equal(out.length, 250);
});

test("a list that never reaches the window throws instead of returning a short one", async () => {
  const fresh = Array.from({ length: 100 }, (_, i) => session(i, T0));
  const calls = await withV2({ "GET /api/session": { data: fresh, cursor: { next: "more" } } }, async () => {
    await assert.rejects(listSessionsSince(T0 - MINUTE), /didn't end within 2000 pages/);
  });
  assert.equal(calls.length, SESSIONS_SINCE_MAX_PAGES);
});

test("a failing page and a missing start time are errors, not an empty list", async () => {
  await withV2({ "GET /api/session": () => json({ error: "x" }, 500) }, async () => {
    await assert.rejects(listSessionsSince(0), /listSessionsSince 500/);
  });
  await assert.rejects(listSessionsSince(undefined), /start time is required/);
  await assert.rejects(listSessionsSince(Number.NaN), /start time is required/);
});
