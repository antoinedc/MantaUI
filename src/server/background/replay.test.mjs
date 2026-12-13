import { test } from "node:test";
import assert from "node:assert/strict";
import { runCandidate, summarize, verifyCancellations } from "./replay.mjs";

// Synthetic fixtures only: nothing from a real box.
const span = (cost, extra = {}) => ({ cost, assistantTurns: 2, tokens: { input: 1, output: 1, reasoning: 0, cacheRead: 10, cacheWrite: 1 }, models: ["m"], tools: ["schedule_list"], complete: true, unpriced: false, endType: "idle", endSeq: 0, ...extra });
const ev = (n, at, over = {}) => ({ n, origin: "schedule", sessionId: "s1", sessionOrd: 1, messageId: `msg_${n}`, at, sourceRef: "j1", window: "pinned", found: true, text: "check", seq: n * 10, span: span(1, { endSeq: n * 10 + 5 }), led: "plausibly led", ...over });

test("a cancellation counts only from a completed call inside an earlier turn of that job in that session", () => {
  const events = [ev(1, 1000), ev(2, 5000)];
  const calls = [
    { sessionId: "s1", jobId: "j1", at: 2000, seq: 12 }, // inside turn 1 (seq 10..15)
    { sessionId: "s1", jobId: "j1", at: 2500, seq: 99 }, // in no schedule turn
    { sessionId: "s2", jobId: "j1", at: 2500, seq: 12 }, // another session
    { sessionId: "s1", jobId: "other", at: 2500, seq: 12 }, // another job
  ];
  assert.deepEqual(verifyCancellations(events, calls).map((c) => c.valid), [true, false, false, false]);
});

test("the candidate skips only what a verified cancellation fenced, credits it under the strict rules, and accounts for every input", async () => {
  const events = [ev(1, 1000), ev(2, 5000), ev(3, 9000, { text: "different instruction", span: span(2, { endSeq: 35 }) }), ev(4, 9500, { sourceRef: "j2" })];
  const cancels = verifyCancellations(events, [{ sessionId: "s1", jobId: "j1", at: 2000, seq: 12 }]);
  const run = await runCandidate(events, cancels);
  assert.equal(run.dangling, 0);
  assert.equal(run.duplicateIds, 0);
  const s = summarize(events, cancels, run);
  const by = Object.fromEntries(s.rows.map((r) => [r.n, r]));
  assert.equal(by[1].afterState, "delivered", "the cancelling turn itself ran");
  assert.equal(by[2].afterState, "cancelled");
  assert.equal(by[2].credited, true);
  assert.equal(by[3].afterState, "cancelled", "the schedule was cancelled whatever the text");
  assert.equal(by[3].credited, false, "but a different text is not vouched for");
  assert.match(by[3].reason, /text differs/);
  assert.equal(by[4].afterState, "delivered", "another schedule keeps running");
  assert.equal(s.overall.beforeTurns, 4);
  assert.equal(s.overall.afterTurns, 2);
  assert.equal(s.overall.creditedSaving, 1);
  assert.equal(s.overall.afterCost, s.overall.beforeCost - 1, "only the credited event leaves the cost");
});

test("an ambiguous, partial, unpriced or acting span is skipped but never credited", async () => {
  const mk = (n, o) => ev(n, 3000 + n, { span: span(1, { endSeq: n * 10 + 5, ...o }) });
  const events = [ev(1, 1000), mk(2, { endType: "synthetic" }), mk(3, { complete: false }), mk(4, { unpriced: true }), mk(5, { tools: ["agent_handoff"] }), mk(6, {})];
  const cancels = verifyCancellations(events, [{ sessionId: "s1", jobId: "j1", at: 2000, seq: 12 }]);
  const s = summarize(events, cancels, await runCandidate(events, cancels));
  assert.deepEqual(s.rows.map((r) => r.credited), [false, false, false, false, false, true]);
  assert.deepEqual(s.rows.slice(1).map((r) => r.afterState), ["cancelled", "cancelled", "cancelled", "cancelled", "cancelled"]);
});

test("a session the box would not classify as led keeps the existing path: no receipt, no skip", async () => {
  const events = [ev(1, 1000), ev(2, 5000)];
  const cancels = verifyCancellations(events, [{ sessionId: "s1", jobId: "j1", at: 2000, seq: 12 }]);
  const run = await runCandidate(events, cancels, { notLedSessions: new Set(["s1"]) });
  assert.equal(summarize(events, cancels, run).overall.changed, 0);
  assert.equal(run.byState.legacy, 2);
});
