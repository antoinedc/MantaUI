// One shared Needs-you read per window (review item 3): the RPC, the project summaries and the status reads' counts share one computation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createNeedsMemo, NEEDS_MEMO_MS } from "./needsMemo.mjs";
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
