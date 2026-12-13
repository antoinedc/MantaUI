// A cancelled follow-up must also be recalled from the handoff admission journal (the durable place a firing waits while a
// conversation is being handed off), including across a restart. Real scheduler + real prompt delivery + real handoff engine.

import { test } from "node:test";
import assert from "node:assert/strict";

import { createScheduler, createJob, deleteJob, isJobCancelled, setJobCancelledHook } from "./schedule.mjs";
import { createPromptDelivery } from "./promptDelivery.mjs";
import { createWorld, readyRecord, settle, standardWorld } from "./handoff/testWorld.mjs";

const START_SEND = { how: "clear", disposition: "send" };
const gate = () => {
  let open;
  const p = new Promise((r) => (open = r));
  return { p, open };
};
const at = (min) => new Date(2026, 5, 20, 15, min, 0);
const journal = (w) => (JSON.parse(w.disk.json).held?.ses_p ?? []).map((i) => i.args.sourceRef);

function memoryStore() {
  let jobs = [];
  return { load: async () => jobs.map((j) => ({ ...j })), save: async (next) => void (jobs = next.map((j) => ({ ...j }))), get jobs() { return jobs; } };
}

function wire(engine) {
  const delivery = createPromptDelivery({
    sendPrompt: (a) => engine.admitPrompt(a),
    resolveTarget: (sid) => engine.resolveAdmissionTarget(sid),
    isCancelled: isJobCancelled,
  });
  setJobCancelledHook((id) => engine.dropHeldForSchedule(id));
  return delivery;
}

/** A conversation in the middle of a handoff (fenced): every admission to it is held in the journal. */
async function fencedWorld() {
  const w = standardWorld();
  const r = await readyRecord(w);
  const g = gate();
  const reached = gate();
  const engine = w.build({ hooks: { step: async (n) => { if (n === "create") { reached.open(); await g.p; } } } });
  const start = engine.start(r.id, START_SEND);
  await reached.p;
  return { w, engine, release: g.open, start };
}

test("a firing held behind a handoff fence is recalled when its schedule is cancelled (never posted to the successor)", async () => {
  const f = await fencedWorld();
  const store = memoryStore();
  const delivery = wire(f.engine);
  try {
    const { job } = await createJob({ prompt: "check the deploy", sessionID: "ses_p", cron: "*/5 * * * *" }, store);
    const other = await createJob({ prompt: "other check", sessionID: "ses_p", cron: "*/5 * * * *" }, store);
    await createScheduler({ ...store, sendPrompt: (a) => delivery.deliver(a), now: () => at(5) }).tick();
    assert.deepEqual(journal(f.w).sort(), [job.id, other.job.id].sort(), "both firings are held in the journal");

    assert.deepEqual(await deleteJob(job.id, store), { ok: true, deleted: true });
    assert.deepEqual(journal(f.w), [other.job.id], "the cancelled one is gone from the durable journal");

    f.release();
    const out = await f.start;
    const texts = f.w.accepted(out.successorId).map((m) => m.text);
    assert.ok(texts.includes("other check"));
    assert.ok(!texts.includes("check the deploy"), "the cancelled check reached the conversation");
  } finally {
    setJobCancelledHook(null);
  }
});

test("…and after a restart: the journal is read back by a new process and the cancelled firing is not posted", async () => {
  const f = await fencedWorld();
  const store = memoryStore();
  const delivery = wire(f.engine);
  try {
    const { job } = await createJob({ prompt: "check after restart", sessionID: "ses_p", cron: "*/5 * * * *" }, store);
    await createScheduler({ ...store, sendPrompt: (a) => delivery.deliver(a), now: () => at(5) }).tick();
    // the box restarts: everything in memory is gone, the journal is on disk
    const e2 = f.w.build();
    setJobCancelledHook((id) => e2.dropHeldForSchedule(id));
    assert.deepEqual(await deleteJob(job.id, store), { ok: true, deleted: true });
    await e2.recover();
    await settle();
    const succ = Object.values(e2._state.records)[0].successorId;
    assert.ok(succ, "recovery finished the handoff");
    assert.ok(!f.w.accepted(succ).some((m) => m.text === "check after restart"));
    assert.ok(!f.w.accepted("ses_p").some((m) => m.text === "check after restart"));
  } finally {
    setJobCancelledHook(null); // the first process never comes back: its start stays parked
  }
});

test("when the held firing cannot be recalled the cancel says so (the cancel itself is stored)", async () => {
  const store = memoryStore();
  setJobCancelledHook(async () => {
    throw new Error("journal unwritable");
  });
  try {
    const { job } = await createJob({ prompt: "x", sessionID: "ses_p", cron: "*/5 * * * *" }, store);
    await assert.rejects(deleteJob(job.id, store), /could not be recalled: journal unwritable/);
    assert.deepEqual(store.jobs, [], "the job is cancelled");
    assert.equal(isJobCancelled(job.id), true);
  } finally {
    setJobCancelledHook(null);
  }
});
