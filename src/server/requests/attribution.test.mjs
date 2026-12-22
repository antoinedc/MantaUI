// An event in a tracked conversation must not rebuild the request list for every answer it has already dealt with, and must still see
// what changed: a request revised or added during the pass, a file registered after its answer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequestStore } from "./store.mjs";
import { createRequestsEngine } from "./engine.mjs";

const SESSION = "lead";

function world(t) {
  const dir = mkdtempSync(join(tmpdir(), "manta-attribution-"));
  const store = createRequestStore({ path: join(dir, "state.sqlite"), now: () => 1_000 });
  const w = { store, builds: 0, packets: [], onPacket: null };
  const build = store.attributionList;
  store.attributionList = (sid) => { w.builds++; return build(sid); };
  w.engine = createRequestsEngine({
    store, now: () => 1_000, warn: () => {}, classifySession: async () => "led",
    oc: { listMessagesSince: async () => ({ messages: [], records: [], hasMore: false }), getMessage: async () => null },
    resolveWriter: async () => ({ providerID: "fixture", modelID: "scripted" }),
    generate: async ({ instruction }) => {
      w.packets.push(instruction);
      w.onPacket?.(w.packets.length);
      return JSON.stringify({ v: 1, answers: [], unassignedReceiptIds: [] });
    },
  });
  t.after(async () => { await w.engine.idle(); w.engine.stop(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.enroll({ sessionId: SESSION, projectSlug: "pilot-0123456789", enabled: true, sinceAt: 0 });
  w.ask = (id, text, intent = { kind: "new" }) => {
    store.reserveHuman({ sessionId: SESSION, messageId: id, text, createdAt: 10 });
    store.delivered({ sessionId: SESSION, messageId: id, origin: "user" });
    return store.classify({ sessionId: SESSION, messageId: id, intents: [{ title: text, span: { start: 0, end: text.length, quote: text }, ...intent }] })[0];
  };
  w.answer = (id) => store.rememberCompleted(SESSION, id, { messageId: id, parts: [{ partId: `${id}:text`, text: `Answer ${id}`, completedAt: 100 }], createdAt: 90, completedAt: 100, observedAt: 100 });
  w.event = () => w.engine.observeRaw({ type: "session.step.ended", data: { sessionID: SESSION } });
  return w;
}

async function buildsOfOneMoreEvent(t, answers) {
  const w = world(t);
  for (let i = 0; i < 15; i++) w.ask(`ask-${i}`, `Request ${i}`);
  for (let i = 0; i < answers; i++) w.answer(`answer-${i}`);
  await w.event();
  assert.equal(w.packets.length, answers, "every answer was attributed");
  w.builds = 0;
  await w.event();
  assert.equal(w.packets.length, answers, "nothing is attributed twice");
  return w.builds;
}

test("an event costs the same number of list builds with 60 finished answers as with 5", async (t) => {
  const few = await buildsOfOneMoreEvent(t, 5);
  assert.equal(await buildsOfOneMoreEvent(t, 60), few);
});

test("a request revised and one added in the middle of a pass are seen by the next answer", async (t) => {
  const w = world(t);
  const first = w.ask("ask-a", "Sort the table");
  w.answer("answer-1");
  w.answer("answer-2");
  w.onPacket = (n) => {
    if (n !== 1) return;
    w.ask("ask-revise", "Sort it by date", { kind: "revise", requestId: first.requestId });
    w.ask("ask-new", "Export a CSV");
  };
  await w.event();
  assert.equal(w.packets.length, 2);
  assert.doesNotMatch(w.packets[0], /Export a CSV/);
  assert.match(w.packets[1], /Export a CSV/);
  assert.match(w.packets[1], /"requestRevision":2/);
});

test("a file registered after its answer was attributed is still attributed", async (t) => {
  const w = world(t);
  w.ask("ask-a", "Sort the table");
  w.store.observeCanonical(SESSION, { id: "ask-a", type: "user", createdAt: 10, toolCallIds: [] }, true);
  w.store.observeCanonical(SESSION, { id: "answer-1", type: "assistant", createdAt: 90, toolCallIds: ["call-1"] }, false);
  w.answer("answer-1");
  await w.event();
  assert.equal(w.packets.length, 1);
  await w.engine.registerReceipt({ id: "late-file", producer: { sessionId: SESSION, messageId: "answer-1", callId: "call-1", attemptId: null, executionId: null }, kind: "file", label: "late-file", mime: "text/html", size: 12, sha256: "a".repeat(64), createdAt: 100, expiresAt: 100_000, availability: "available", checkedAt: null });
  assert.equal(w.packets.length, 2, "the answer is asked about again");
  assert.match(w.packets[1], /late-file/);
});
