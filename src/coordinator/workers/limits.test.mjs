import assert from "node:assert/strict";
import test from "node:test";
import { bucket, createPump, FRAME_LIMITS, perMinute } from "./limits.mjs";

const turns = async (n = 50) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};

test("a bucket gives its burst, then its rate", () => {
  let now = 0;
  const b = bucket({ rate: 10, burst: 3, now: () => now });
  assert.deepEqual([b.take(), b.take(), b.take(), b.take()], [true, true, true, false]);
  assert.equal(b.waitMs(1), 100);
  now = 100;
  assert.equal(b.take(), true);
});

test("per minute: the sixth is over, and it is forgotten a minute later", () => {
  let now = 1_000_000;
  const f = perMinute({ max: 5, now: () => now, keys: 2 });
  for (let i = 0; i < 5; i++) f.add("a");
  assert.equal(f.full("a"), true);
  assert.equal(f.full("b"), false);
  now += 60_001;
  assert.equal(f.full("a"), false);
});

test("each worker has its own frame rate, and its socket is paused while its frames wait", async (t) => {
  const limits = { ...FRAME_LIMITS, framesPerSecond: 1, frameBurst: 5, queueFrames: 8 };
  const pump = createPump({ limits, now: () => 0 });
  const seen = { a: 0, b: 0 };
  let paused = 0;
  const a = pump.add({ handle: (texts) => (seen.a += texts.length), pause: () => paused++, resume: () => {} });
  const b = pump.add({ handle: (texts) => (seen.b += texts.length), pause: () => {}, resume: () => {} });
  t.after(() => (a.remove(), b.remove()));
  for (let i = 0; i < 100; i++) a.push("x");
  b.push("y");
  await turns();
  assert.deepEqual(seen, { a: 5, b: 1 });
  assert.equal(paused, 1);
});

test("all workers together get only their share of the thread", async (t) => {
  let spent = 0;
  const pump = createPump({ limits: { ...FRAME_LIMITS, threadShare: 0.25, threadBurstMs: 50, batchFrames: 1 }, now: () => 0, clock: () => spent });
  let handled = 0;
  const a = pump.add({ handle: () => (handled++, (spent += 10)), pause: () => {}, resume: () => {} });
  t.after(() => a.remove());
  for (let i = 0; i < 100; i++) a.push("x");
  await turns();
  assert.ok(handled <= 6, `${handled} frames of 10 ms on a 50 ms allowance`);
});

test("frames that wait are handed over together: at most 64 or 256 KiB", async (t) => {
  const pump = createPump({ now: () => 0 });
  const batches = [];
  const a = pump.add({ handle: (texts) => batches.push(texts.map((x) => x.length)), pause: () => {}, resume: () => {} });
  t.after(() => a.remove());
  for (let i = 0; i < 100; i++) a.push("x");
  for (let i = 0; i < 3; i++) a.push("y".repeat(100 * 1024));
  a.push("z".repeat(300 * 1024));
  await turns();
  assert.deepEqual(batches.map((b) => b.length), [64, 38, 1, 1]);
});
