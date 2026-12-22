// Which launch records the minute's repair pass and the lead's next turn act on, whatever the database picks them with.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequestStore } from "./store.mjs";
import { createRequestDelivery } from "./delivery.mjs";

function world(t) {
  const dir = mkdtempSync(join(tmpdir(), "manta-launch-records-"));
  const path = join(dir, "state.sqlite");
  const store = createRequestStore({ path, now: () => 10 });
  const delivery = createRequestDelivery({ store, path, warn: () => {} });
  t.after(() => { delivery.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { store, delivery, journal: delivery.journal };
}

test("the repair pass takes up the unanswered and the unconfirmed launches, and leaves replied and refused ones", async (t) => {
  const { delivery, journal } = world(t);
  const replies = {
    started: { ok: true, status: "started" }, queued: { ok: true, status: "queued" }, unanswered: undefined,
    refused: { ok: false, code: "never_started" }, unknown: { ok: false, code: "START_UNKNOWN" }, uncoded: { ok: false, error: "no" },
  };
  // Each record names an operation that doesn't exist, so every one the pass takes up is reported back as unresolved.
  for (const family of ["resume", "dispatch"]) for (const [name, reply] of Object.entries(replies)) journal.put(family, `${family}-${name}`, { key: `${family}-${name}`, operationId: `${family}-${name}`, input: {}, ...(reply ? { reply } : {}) });
  const results = await delivery.reconcile();
  assert.deepEqual(results.map((r) => r.operationId), ["dispatch-unanswered", "dispatch-unknown", "resume-unanswered", "resume-unknown"]);
});

test("the lead is told of this chat's launches the box settled as never started, newest first, and of no others", (t) => {
  const { store, delivery, journal } = world(t);
  const ask = "Fix the build";
  for (const sessionId of ["lead", "other"]) {
    store.enroll({ sessionId, projectSlug: "pilot-0123456789", enabled: true });
    store.reserveHuman({ sessionId, messageId: `human-${sessionId}`, text: ask, createdAt: 10 });
    store.delivered({ sessionId, messageId: `human-${sessionId}`, origin: "user" });
    store.classify({ sessionId, messageId: `human-${sessionId}`, intents: [{ kind: "new", title: ask, span: { start: 0, end: ask.length, quote: ask } }] });
  }
  const launch = (callId, { sessionId = "lead", settledBy = "box", at = 100, neverStarted = true, reply } = {}) => {
    const key = JSON.stringify([sessionId, "assistant", callId]);
    const source = { userMessageId: `human-${sessionId}`, start: 0, end: ask.length, quote: ask };
    const op = store.reserveOperation({ sessionId, messageId: "assistant", callId, agent: "dev", source, dispatchRecord: { key, input: { sessionID: sessionId, agent: "dev", title: callId }, ...(reply ? { reply } : {}) }, intent: {} });
    if (neverStarted) store.transitionOperation(op.operationId, "never_started");
    journal.put("dispatch-refusal", op.operationId, { ok: false, code: "never_started", operationId: op.operationId, at, ...(settledBy ? { settledBy } : {}) });
    return op.operationId;
  };
  const older = launch("unanswered", { at: 100 });
  const newer = launch("refused", { at: 200, reply: { ok: false, code: "never_started" } });
  launch("cancelled-while-queued", { settledBy: "queue" });
  launch("told-its-caller", { settledBy: null });
  launch("retried", { neverStarted: false, reply: { ok: false, code: "START_UNKNOWN" } });
  launch("too-old", { at: 40 });
  launch("another-chat", { sessionId: "other" });
  assert.deepEqual(delivery.settledNeverStarted("lead", 50), [
    { operationId: newer, agent: "dev", title: "refused", at: 200 },
    { operationId: older, agent: "dev", title: "unanswered", at: 100 },
  ]);
});
