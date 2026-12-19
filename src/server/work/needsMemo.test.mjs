// One shared Needs-you read per window (review item 3): the RPC, the project summaries and the status reads' counts share one computation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createNeedsMemo, NEEDS_MEMO_MS, READ_TIMEOUT_MS } from "./needsMemo.mjs";
import { createNeedsCounts } from "./needsCounts.mjs";
import { buildHandlers } from "../rpc.mjs";

function world(read) {
  const w = { t: 1_000_000, reads: 0, value: { questions: [{ id: "q", project: "envie", state: "open" }] } };
  w.memo = createNeedsMemo({ read: read ?? (async () => { w.reads += 1; return w.value; }), now: () => w.t });
  return w;
}

test("three consumers, one computation: the RPC, the summaries and the counts read the same answer within the window", async () => {
  const w = world();
  const counts = createNeedsCounts({ read: () => w.memo.get(), now: () => w.t });
  const handlers = buildHandlers({ agents: { needsYou: async () => { throw new Error("the engine's own read must not be called"); } }, readNeedsYou: () => w.memo.get() });
  const summaries = () => w.memo.get();
  const [rpc, summary, c] = await Promise.all([handlers["agents:needs-you"](), summaries(), counts.get()]);
  assert.equal(w.reads, 1, "one computation");
  assert.equal(rpc, summary, "the same answer");
  assert.deepEqual(c.counts.byProject, { envie: 1 });
  await handlers["agents:needs-you"]();
  await summaries();
  assert.equal(w.reads, 1, "still inside the window");
});

test("the window ends: the next read computes again", async () => {
  const w = world();
  await w.memo.get();
  w.t += NEEDS_MEMO_MS - 1;
  await w.memo.get();
  assert.equal(w.reads, 1);
  w.t += 2;
  await w.memo.get();
  assert.equal(w.reads, 2);
});

test("a hint that says Needs you moved drops the memo at once; other events don't", async () => {
  const w = world();
  await w.memo.get();
  for (const kind of ["opencode", "stream", "progress.updated", "work.changed"]) w.memo.observe({ kind });
  await w.memo.get();
  assert.equal(w.reads, 1);
  for (const [i, kind] of ["taskQuestion", "agentChange", "agentFleet"].entries()) {
    w.memo.observe({ kind });
    await w.memo.get();
    assert.equal(w.reads, 2 + i, kind);
  }
  w.memo.invalidate(); // the tracker's own change hook
  await w.memo.get();
  assert.equal(w.reads, 5);
});

test("an answer read while a hint arrives is returned but not kept", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  let reads = 0;
  const w = world(async () => { reads += 1; await gate; return { n: reads }; });
  const first = w.memo.get();
  w.memo.invalidate();
  release();
  assert.deepEqual(await first, { n: 1 });
  assert.deepEqual(await w.memo.get(), { n: 2 }, "the read that ran across the hint is not the memo");
});

test("a failed read throws to everyone waiting and is not kept", async () => {
  let fail = true;
  const w = world(async () => { if (fail) throw new Error("down"); return { ok: 1 }; });
  const both = await Promise.allSettled([w.memo.get(), w.memo.get()]);
  assert.deepEqual(both.map((r) => r.status), ["rejected", "rejected"]);
  fail = false;
  assert.deepEqual(await w.memo.get(), { ok: 1 });
});

// ---- single flight (docs/superpowers/specs/2026-12-19-box-saturation.md §5): one computation at a time, a hint never starts a second ----

/** A read that stays pending until the test settles it, one gate per call. */
function gated() {
  const g = { calls: 0, gates: [] };
  g.read = () => new Promise((resolve, reject) => { g.calls += 1; g.gates.push({ resolve, reject }); });
  return g;
}
const tick = () => new Promise((r) => setImmediate(r));

test("5.1 concurrent callers share one computation: 50 get() calls, one read, one value", async () => {
  const g = gated();
  const w = world(g.read);
  const calls = Array.from({ length: 50 }, () => w.memo.get());
  await tick();
  assert.equal(g.calls, 1);
  g.gates[0].resolve({ n: 1 });
  const values = await Promise.all(calls);
  assert.equal(g.calls, 1);
  for (const v of values) assert.deepEqual(v, { n: 1 });
  assert.ok(values.every((v) => v === values[0]), "the same answer");
});

test("5.2 a hint while a read runs starts no parallel read: one trailing read after it ends; later callers get the trailing value, earlier ones the first", async () => {
  const g = gated();
  const w = world(g.read);
  const before = Array.from({ length: 10 }, () => w.memo.get());
  for (let i = 0; i < 10; i++) w.memo.invalidate();
  const after = Array.from({ length: 10 }, () => w.memo.get());
  await tick();
  assert.equal(g.calls, 1, "nothing runs next to the running read");
  g.gates[0].resolve({ n: 1 });
  await tick();
  assert.equal(g.calls, 2, "exactly one trailing read, started when the running one ended");
  for (let i = 0; i < 10; i++) w.memo.invalidate(); // a burst of hints while the trailing read runs
  await tick();
  assert.equal(g.calls, 2, "still no second read next to the trailing one");
  g.gates[1].resolve({ n: 2 });
  for (const v of await Promise.all(before)) assert.deepEqual(v, { n: 1 });
  for (const v of await Promise.all(after)) assert.deepEqual(v, { n: 2 });
});

test("5.2b a hint with nobody waiting afterwards starts no read at all", async () => {
  const g = gated();
  const w = world(g.read);
  const first = w.memo.get();
  w.memo.invalidate();
  g.gates[0].resolve({ n: 1 });
  assert.deepEqual(await first, { n: 1 });
  await tick();
  assert.equal(g.calls, 1);
});

test("5.3 an answer that resolved before a hint is never served after it", async () => {
  const w = world();
  const first = await w.memo.get();
  assert.equal(w.reads, 1);
  w.memo.invalidate();
  w.value = { questions: [] };
  const second = await w.memo.get();
  assert.equal(w.reads, 2);
  assert.notEqual(second, first);
  assert.deepEqual(second, { questions: [] });
});

test("5.3b the answer of a read that ran across a hint is not kept for the window", async () => {
  const g = gated();
  const w = world(g.read);
  const first = w.memo.get();
  w.memo.invalidate();
  g.gates[0].resolve({ n: 1 });
  await first;
  const late = w.memo.get(); // asks after the hint: waits for the trailing read, never takes {n:1}
  await tick();
  assert.equal(g.calls, 2);
  g.gates[1].resolve({ n: 2 });
  assert.deepEqual(await late, { n: 2 });
  assert.deepEqual(await w.memo.get(), { n: 2 }, "the trailing answer is the one kept");
  assert.equal(g.calls, 2);
});

test("5.4 a failing read rejects everyone waiting on it, the trailing waiters get the trailing read's own result, and nothing failed is kept", async () => {
  const g = gated();
  const w = world(g.read);
  const waiting = [w.memo.get(), w.memo.get()].map((p) => p.then(() => "ok", (e) => e.message));
  w.memo.invalidate();
  const trailing = w.memo.get().then((v) => v, (e) => e.message);
  await tick();
  g.gates[0].reject(new Error("down"));
  assert.deepEqual(await Promise.all(waiting), ["down", "down"]);
  await tick();
  assert.equal(g.calls, 2);
  g.gates[1].resolve({ n: 2 });
  assert.deepEqual(await trailing, { n: 2 });
  // an error is not cached: the next read after a failure reads again
  const h = gated();
  const v = world(h.read);
  const bad = v.memo.get().catch((e) => e.message);
  h.gates[0].reject(new Error("down"));
  assert.equal(await bad, "down");
  const next = v.memo.get();
  await tick();
  assert.equal(h.calls, 2);
  h.gates[1].resolve({ ok: 1 });
  assert.deepEqual(await next, { ok: 1 });
});

test("a read that never answers times out after 60 s: its waiters get the timeout error, and the next call starts a fresh read", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const g = gated(); // every call stays pending until the test settles it: the first one never will
  const w = world(g.read);
  const waiting = [w.memo.get(), w.memo.get(), w.memo.get()].map((p) => p.then(() => "ok", (e) => e.message));
  await tick();
  assert.equal(g.calls, 1);
  t.mock.timers.tick(READ_TIMEOUT_MS - 1);
  assert.equal(await Promise.race([Promise.allSettled(waiting).then(() => "settled"), tick().then(() => "pending")]), "pending", "not before 60 s");
  t.mock.timers.tick(1);
  assert.equal(await Promise.race([Promise.allSettled(waiting).then(() => "settled"), tick().then(() => "pending")]), "settled", "at 60 s");
  for (const m of await Promise.all(waiting)) assert.match(m, /did not answer within 60 s/);
  const next = w.memo.get(); // the hung read no longer holds the slot, and nothing failed was kept
  await tick();
  assert.equal(g.calls, 2, "a fresh read");
  g.gates[1].resolve({ n: 2 });
  assert.deepEqual(await next, { n: 2 });
  g.gates[0].reject(new Error("late")); // the hung read failing long after: no unhandled rejection, no effect
  await tick();
  assert.equal(g.calls, 2);
});
