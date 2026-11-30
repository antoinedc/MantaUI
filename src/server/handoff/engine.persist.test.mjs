// 2026-11-30 production OOM: ~500 short-lived hidden sessions (one-shot model calls) were created and deleted in 30 minutes.
// Every `session.deleted` made the engine deep-clone its WHOLE store (13 MB on the live box) and queue that clone behind a
// serial writer, whether or not it knew the session — so snapshots piled up faster than they were written (4 GB heap, crash).
// Two rules fix it: a deletion persists only when it changed something, and saves that queue behind a running one share ONE
// (lazily taken) snapshot instead of one each.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createWorld, settle } from "./testWorld.mjs";

const disk = (w, extra) => {
  w.disk.json = JSON.stringify({ version: 1, records: {}, links: {}, continuations: {}, fences: {}, held: {}, ...extra });
};
const gate = () => {
  let open;
  const p = new Promise((r) => (open = r));
  return { p, open };
};
const deleted = (sid) => ({ type: "session.deleted", properties: { sessionID: sid } });

/** A world whose engine counts every save and can hold them. */
function countingWorld(extra) {
  const w = createWorld({ mode: "off" });
  disk(w, extra);
  const saves = [];
  const hold = { gate: null };
  const engine = w.build({
    save: async (snap) => {
      saves.push(snap);
      if (hold.gate) await hold.gate.p;
      w.disk.json = JSON.stringify(snap);
    },
  });
  return { w, engine, saves, hold };
}

test("deleting a session the engine knows nothing about writes nothing", async () => {
  const { engine, saves } = countingWorld({ sessionModes: { ses_known: "auto" } });
  for (let i = 0; i < 50; i++) engine.observeEvent(deleted(`ses_hidden_${i}`));
  await settle();
  assert.equal(saves.length, 0, "a hidden one-shot session's deletion must not rewrite the store");
});

test("deleting a session the engine does hold state for still persists the removal", async () => {
  const { w, engine, saves } = countingWorld({ sessionModes: { ses_known: "auto" }, dismissedSessions: { ses_known: 5 } });
  engine.observeEvent(deleted("ses_known"));
  await settle();
  assert.equal(saves.length, 1);
  const disk = JSON.parse(w.disk.json);
  assert.deepEqual(disk.sessionModes, {});
  assert.deepEqual(disk.dismissedSessions, {});
});

test("a burst of deletions behind a slow write shares one queued save, and the last state is what lands", async () => {
  const modes = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`ses_${i}`, "auto"]));
  const { w, engine, saves, hold } = countingWorld({ sessionModes: modes });
  hold.gate = gate();
  for (let i = 0; i < 60; i++) engine.observeEvent(deleted(`ses_${i}`));
  await settle();
  assert.equal(saves.length, 1, "the first save is running; the other 59 changes wait for ONE shared save, not 59 snapshots");
  hold.gate.open();
  hold.gate = null;
  await settle(20);
  assert.ok(saves.length <= 2, `at most the running save + one coalesced save, got ${saves.length}`);
  assert.deepEqual(JSON.parse(w.disk.json).sessionModes, {}, "every removal is on disk once the writer catches up");
});
