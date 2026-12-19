// The sweep back-off's limits (box saturation 2026-12-19, F4 follow-up): a forced run after 5 skips in a row, a higher bar for the sweeps
// that release work, and a journal that gets the first skip and then one line a minute per sweep.

import test from "node:test";
import assert from "node:assert/strict";
import { backoffWhileOcQueued, BACKOFF_LOG_EVERY_MS, MAX_SKIPS, PRIORITY_QUEUE_THRESHOLD } from "./ocBackoff.mjs";

function harness(opts = {}) {
  let q = 0;
  let t = 1_000_000;
  const lines = [];
  const skip = backoffWhileOcQueued("sweep", { queued: () => q, log: (l) => lines.push(l), now: () => t, ...opts });
  return { skip, lines, setQueue: (n) => (q = n), tick: (ms = 30_000) => (t += ms) };
}

test("after 5 skips in a row the sweep runs anyway (the 6th tick), then the count starts again", () => {
  assert.equal(MAX_SKIPS, 5);
  const h = harness();
  h.setQueue(3);
  const answers = [];
  for (let i = 0; i < 13; i++) {
    answers.push(h.skip());
    h.tick();
  }
  assert.deepEqual(answers, [true, true, true, true, true, false, true, true, true, true, true, false, true]);
});

test("a quiet tick in between resets the count: a sweep that sees the queue clear is never forced early", () => {
  const h = harness();
  h.setQueue(2);
  for (let i = 0; i < 4; i++) assert.equal(h.skip(), true);
  h.setQueue(0);
  assert.equal(h.skip(), false);
  h.setQueue(2);
  for (let i = 0; i < 5; i++) assert.equal(h.skip(), true, `skip ${i + 1} after the reset`);
  assert.equal(h.skip(), false);
});

test("the sweeps that release work skip only above a queue of 4, not at 1", () => {
  assert.equal(PRIORITY_QUEUE_THRESHOLD, 4);
  const h = harness({ threshold: PRIORITY_QUEUE_THRESHOLD });
  for (const q of [1, 2, 4]) {
    h.setQueue(q);
    assert.equal(h.skip(), false, `queue ${q}: runs`);
  }
  h.setQueue(5);
  assert.equal(h.skip(), true, "queue 5: skips");
  const plain = harness();
  plain.setQueue(1);
  assert.equal(plain.skip(), true, "an ordinary sweep skips at the first waiting request");
});

test("the journal gets the first skip, then at most one line a minute per sweep (the forced run counts as a line too)", () => {
  assert.equal(BACKOFF_LOG_EVERY_MS, 60_000);
  const h = harness();
  h.setQueue(7);
  h.skip(); // 0 s: logged
  assert.equal(h.lines.length, 1);
  assert.match(h.lines[0], /^\[backoff\] sweep: skipped this tick \(1 in a row\), 7 opencode requests queued in the main pool$/);
  h.tick(30_000);
  h.skip(); // 30 s: inside the minute
  h.tick(29_000);
  h.skip(); // 59 s
  assert.equal(h.lines.length, 1);
  h.tick(1_000);
  h.skip(); // 60 s: one more
  assert.equal(h.lines.length, 2);
  assert.match(h.lines[1], /\(4 in a row\)/);
  assert.equal(h.skip(), true); // the 5th skip, inside the minute: not said
  assert.equal(h.lines.length, 2);
  h.tick(60_000);
  assert.equal(h.skip(), false); // the 6th tick is the forced run, a minute on: said
  assert.match(h.lines[2], /^\[backoff\] sweep: running anyway after 5 skips in a row, 7 opencode requests queued in the main pool$/);
  assert.equal(h.lines.length, 3);
  // a different sweep has its own minute
  const other = harness();
  other.setQueue(1);
  other.skip();
  assert.equal(other.lines.length, 1);
});
