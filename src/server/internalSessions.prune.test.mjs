import "./testStateGuard.mjs";
// 2026-11-30: since PR #1792 every one-off model call registers a hidden session in the provenance store, and nothing ever
// removed an id: 7,563 ids (287 KB) in a day, the whole list rewritten on every registration, the in-memory set growing with it.
// The ids are tombstones ("deleting a session is not permission to reinterpret a late event as human activity"), so an id is
// only dropped when its session is CONFIRMED gone (opencode answers "missing", never "unknown") on a check that is itself a
// long grace after the first time it was seen missing — and a session that still exists is never forgotten.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createInternalSessions } from "./internalSessions.mjs";
import { readSession, _setOcTransport } from "./opencode.mjs";

const HOUR = 3_600_000;

function memoryStore() {
  const s = { payload: { v: 1, ids: [] }, saves: 0, savedBytes: 0, loads: 0, gate: null };
  s.store = {
    load: async () => {
      s.loads += 1;
      return structuredClone(s.payload);
    },
    save: async (next) => {
      if (s.gate) await s.gate.p;
      s.saves += 1;
      s.savedBytes += JSON.stringify(next).length;
      s.payload = structuredClone(next);
    },
  };
  return s;
}

function clock(start = 1_000_000) {
  const c = { t: start, now: () => c.t, advance: (ms) => { c.t += ms; } };
  return c;
}

/** opencode's answer for each session: "found" | "missing" | "unknown". */
const existsFrom = (map) => async (sid) => map.get(sid) ?? "missing";

test("N create→delete cycles leave the id set and the file bounded once the grace has passed", async () => {
  const mem = memoryStore();
  const c = clock();
  const inst = createInternalSessions({ store: mem.store, now: c.now });
  const alive = new Map();
  for (let i = 0; i < 300; i++) {
    const sid = `ses_oneshot_${i}`;
    await inst.beginInternalSession()(sid); // created …
    inst.noteDeleted(sid); // … and deleted (opencode answers "missing" for it from now on)
  }
  assert.equal((await inst.internalSessionIds()).size, 300, "right after deletion the ids are all still tombstones");
  // first pass records WHEN each was first seen missing; nothing is dropped inside the grace
  await inst.pruneOnce({ exists: existsFrom(alive), graceMs: 6 * HOUR, batch: 1000 });
  assert.equal((await inst.internalSessionIds()).size, 300, "inside the grace nothing is forgotten");
  c.advance(7 * HOUR);
  await inst.pruneOnce({ exists: existsFrom(alive), graceMs: 6 * HOUR, batch: 1000 });
  assert.equal((await inst.internalSessionIds()).size, 0, "in memory");
  assert.deepEqual(mem.payload.ids, [], "and in the file");
  assert.deepEqual(mem.payload.gone ?? {}, {}, "no bookkeeping left behind either");
});

test("a session that still exists is never forgotten, however long it has been", async () => {
  const mem = memoryStore();
  const c = clock();
  const inst = createInternalSessions({ store: mem.store, now: c.now });
  await inst.beginInternalSession()("ses_alive");
  await inst.beginInternalSession()("ses_gone");
  const answers = new Map([["ses_alive", "found"]]);
  for (let day = 0; day < 10; day++) {
    c.advance(24 * HOUR);
    await inst.pruneOnce({ exists: existsFrom(answers), graceMs: 6 * HOUR, batch: 100 });
  }
  const ids = await inst.internalSessionIds();
  assert.ok(ids.has("ses_alive"), "an existing internal session stays a tombstone");
  assert.ok(!ids.has("ses_gone"), "the deleted one is dropped");
  assert.deepEqual(mem.payload.ids, ["ses_alive"]);
});

test("'unknown' (opencode unreachable, a failed read) never drops an id and never starts its grace", async () => {
  const mem = memoryStore();
  const c = clock();
  const inst = createInternalSessions({ store: mem.store, now: c.now });
  await inst.beginInternalSession()("ses_x");
  const answers = new Map([["ses_x", "unknown"]]);
  for (let i = 0; i < 5; i++) {
    c.advance(10 * HOUR);
    await inst.pruneOnce({ exists: existsFrom(answers), graceMs: 6 * HOUR, batch: 100 });
  }
  assert.ok((await inst.internalSessionIds()).has("ses_x"));
  // once it is confirmed missing the grace starts then, not earlier
  answers.set("ses_x", "missing");
  await inst.pruneOnce({ exists: existsFrom(answers), graceMs: 6 * HOUR, batch: 100 });
  assert.ok((await inst.internalSessionIds()).has("ses_x"), "first sighting as missing only starts the clock");
  c.advance(7 * HOUR);
  await inst.pruneOnce({ exists: existsFrom(answers), graceMs: 6 * HOUR, batch: 100 });
  assert.ok(!(await inst.internalSessionIds()).has("ses_x"));
});

test("a session seen missing that comes back (a transient 404) starts over", async () => {
  const mem = memoryStore();
  const c = clock();
  const inst = createInternalSessions({ store: mem.store, now: c.now });
  await inst.beginInternalSession()("ses_flaky");
  const answers = new Map();
  await inst.pruneOnce({ exists: existsFrom(answers), graceMs: 6 * HOUR, batch: 100 }); // missing: clock starts
  c.advance(5 * HOUR);
  answers.set("ses_flaky", "found");
  await inst.pruneOnce({ exists: existsFrom(answers), graceMs: 6 * HOUR, batch: 100 }); // found: clock cleared
  c.advance(5 * HOUR);
  answers.delete("ses_flaky");
  await inst.pruneOnce({ exists: existsFrom(answers), graceMs: 6 * HOUR, batch: 100 }); // missing again: a NEW clock
  c.advance(5 * HOUR);
  await inst.pruneOnce({ exists: existsFrom(answers), graceMs: 6 * HOUR, batch: 100 });
  assert.ok((await inst.internalSessionIds()).has("ses_flaky"), "only 5 h since the latest first sighting");
});

test("a backlog is checked in bounded batches, rotating until every id has been looked at", async () => {
  const mem = memoryStore();
  const c = clock();
  mem.payload = { v: 1, ids: Array.from({ length: 450 }, (_, i) => `ses_old_${String(i).padStart(4, "0")}`) };
  const inst = createInternalSessions({ store: mem.store, now: c.now });
  const asked = [];
  const exists = async (sid) => (asked.push(sid), "missing");
  for (let i = 0; i < 5; i++) {
    const r = await inst.pruneOnce({ exists, graceMs: 6 * HOUR, batch: 100 });
    assert.ok(r.checked <= 100, "one tick never asks about more than a batch");
  }
  assert.equal(new Set(asked).size, 450, "five ticks of 100 cover 450 ids");
});

test("registrations that overlap a running write share one write instead of rewriting the file each", async () => {
  const mem = memoryStore();
  mem.gate = {};
  mem.gate.p = new Promise((r) => (mem.gate.open = r));
  const inst = createInternalSessions({ store: mem.store });
  const done = Array.from({ length: 40 }, (_, i) => inst.beginInternalSession()(`ses_burst_${i}`));
  await new Promise((r) => setImmediate(r));
  mem.gate.open();
  mem.gate = null;
  await Promise.all(done);
  assert.ok(mem.saves <= 3, `40 registrations, ${mem.saves} writes`);
  assert.equal(mem.payload.ids.length, 40, "every id is durable once its registration resolved");
  const fresh = createInternalSessions({ store: mem.store });
  assert.equal((await fresh.internalSessionIds()).size, 40);
});

test("a registration is not reported done before its id is on disk", async () => {
  const mem = memoryStore();
  mem.gate = {};
  mem.gate.p = new Promise((r) => (mem.gate.open = r));
  const inst = createInternalSessions({ store: mem.store });
  let resolved = false;
  const reg = inst.beginInternalSession()("ses_durable").then(() => { resolved = true; });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(resolved, false, "the write is still held");
  mem.gate.open();
  await reg;
  assert.deepEqual(mem.payload.ids, ["ses_durable"]);
});

test("pruning one id never loses an id registered while the prune was running", async () => {
  const mem = memoryStore();
  const c = clock();
  const inst = createInternalSessions({ store: mem.store, now: c.now });
  await inst.beginInternalSession()("ses_a");
  let released;
  const slowExists = (sid) => new Promise((resolve) => { released = () => resolve("missing"); });
  const prune = inst.pruneOnce({ exists: slowExists, graceMs: 0, batch: 10 });
  await new Promise((r) => setImmediate(r));
  await inst.beginInternalSession()("ses_new"); // registered mid-prune
  released();
  await prune;
  c.advance(1000);
  await inst.pruneOnce({ exists: async (sid) => (sid === "ses_new" ? "found" : "missing"), graceMs: 0, batch: 10 });
  const ids = await inst.internalSessionIds();
  assert.ok(ids.has("ses_new"));
});

test("index.mjs: deletions are noted and the pruner runs on a poller with opencode's three-state session read", async () => {
  const { readFile } = await import("node:fs/promises");
  const src = await readFile(new URL("./index.mjs", import.meta.url), "utf-8");
  assert.match(src, /noteInternalSessionDeleted\(evt\.properties\?\.sessionID\)/);
  assert.match(src, /pruneInternalSessions\(\{ exists: async \(sid\) => \(await oc\.readSession\(sid\)\)\.state/);
  assert.match(src, /label: "internal-sessions-prune"/);
});

test("index.mjs: the pruner reads 50 ids every 5 minutes (an id is only dropped after two answers 6 h apart, so more reads buy nothing)", async () => {
  const { readFile } = await import("node:fs/promises");
  const src = await readFile(new URL("./index.mjs", import.meta.url), "utf-8");
  assert.match(src, /pruneInternalSessions\(\{[^}]*batch: 50 \}\)/);
  assert.match(src, /intervalMs: 5 \* 60_000, label: "internal-sessions-prune"/);
});

test("a backlog-sized pass (8,000 ids, 8,000 bookkeeping entries) does no repeated linear searches", async () => {
  const mem = memoryStore();
  const c = clock();
  const idsList = Array.from({ length: 8000 }, (_, i) => `ses_backlog_${String(i).padStart(5, "0")}`);
  mem.payload = { v: 1, ids: idsList, gone: Object.fromEntries(idsList.map((id) => [id, c.t])) };
  const inst = createInternalSessions({ store: mem.store, now: c.now });
  // count how many linear membership searches run over a big array while one pass is applied
  const original = Array.prototype.includes;
  let bigSearches = 0;
  Array.prototype.includes = function (...args) {
    if (this.length >= 1000) bigSearches += 1;
    return original.apply(this, args);
  };
  const started = process.hrtime.bigint();
  try {
    await inst.pruneOnce({ exists: async () => "found", graceMs: 6 * HOUR, batch: 100 });
  } finally {
    Array.prototype.includes = original;
  }
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(bigSearches < 20, `${bigSearches} linear searches over the id list in one pass`);
  assert.ok(ms < 1000, `a pass took ${ms.toFixed(0)} ms`);
});

// #168: three test-fixture ids sat in the live list. Opencode answers 400 for an id that does not start with "ses", which read as
// "unknown", so the pruner re-asked forever. The real read path now answers "missing" without a request, so the normal rule
// (two sightings at least the grace apart) lets the box forget them.
test("ids opencode would refuse as malformed are forgotten after two passes ≥ grace apart, with no request sent for them", async () => {
  const mem = memoryStore();
  const c = clock();
  mem.payload = { v: 1, ids: ["internal-error", "partial-error", "partial-complete", "ses_real"] };
  const inst = createInternalSessions({ store: mem.store, now: c.now });
  const requested = [];
  _setOcTransport(async (url) => {
    requested.push(new URL(String(url)).pathname);
    return new Response(JSON.stringify({ data: { id: "ses_real", directory: "/w", title: "t", time: { created: 1, updated: 1 } } }), { status: 200, headers: { "content-type": "application/json" } });
  });
  try {
    const exists = async (sid) => (await readSession(sid)).state;
    await inst.pruneOnce({ exists, graceMs: 6 * HOUR, batch: 50 });
    c.advance(7 * HOUR);
    await inst.pruneOnce({ exists, graceMs: 6 * HOUR, batch: 50 });
  } finally {
    _setOcTransport(null);
  }
  assert.deepEqual(mem.payload.ids, ["ses_real"]);
  assert.ok(requested.length > 0 && requested.every((p) => p.endsWith("/ses_real")), `requests: ${requested.join(", ")}`);
});
