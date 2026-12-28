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
    sendPrompt: (a) => engine.admitOwnedPrompt(a),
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

test("cancelled while the FIRST admission to an armed handoff is still being journalled: it never posts, its delivery settles as dropped, the chat is not left busy and the scheduler keeps ticking", async () => {
  const w = standardWorld();
  w.addSession("ses_other");
  // The journal write can be held open, so the cancel can land inside it.
  let block = null;
  const engine = w.build({
    save: async (snap) => {
      if (block) await block.p;
      w.disk.json = JSON.stringify(snap);
    },
  });
  const r = await readyRecord(w, { engine });
  const armed = await engine.start(r.id, { how: "clear", disposition: "armed", origin: "auto" });
  const succ = armed.successorId;
  assert.ok(engine._state.continuations[succ].preamble, "precondition: the successor is armed and nothing is fenced");

  const delivery = wire(engine);
  const store = memoryStore();
  const results = [];
  const callsFor = new Map();
  const sendPrompt = async (a) => {
    callsFor.set(a.sessionId, (callsFor.get(a.sessionId) ?? 0) + 1);
    const res = await delivery.deliver(a);
    results.push([a.sessionId, res]);
    return res;
  };
  try {
    const a = await createJob({ prompt: "check A", sessionID: "ses_p", cron: "*/5 * * * *" }, store);
    const b = await createJob({ prompt: "check B", sessionID: "ses_other", cron: "*/5 * * * *" }, store);
    const sched = createScheduler({ ...store, sendPrompt, now: () => at(5) });

    block = gate(); // the first journal write after the handoff was armed
    const tick1 = sched.tick();
    await settle();
    assert.deepEqual(journal(w), [], "precondition: A's firing is not durable yet — its journal write is in flight");
    assert.equal(engine._state.held[succ]?.length, 1, "precondition: A's firing is queued in memory, claiming the preamble");

    const cancel = deleteJob(a.job.id, store); // lands inside that write
    block.open();
    assert.deepEqual(await cancel, { ok: true, deleted: true });

    const done = await Promise.race([tick1.then(() => "settled"), new Promise((r) => setTimeout(() => r("stalled"), 1500))]);
    assert.equal(done, "settled", "the tick must not wait forever on a delivery that was dropped");
    await settle();

    assert.deepEqual(results.find(([sid]) => sid === "ses_p")?.[1]?.dropped, true, "A's delivery settles as dropped");
    assert.ok(![...w.accepted(succ), ...w.accepted("ses_p")].some((m) => m.text.includes("check A")), "A never posts");
    assert.equal(delivery.isBusy(succ), false, "the chat is not left busy");
    assert.equal(delivery.isBusy("ses_p"), false);
    assert.deepEqual(engine._state.held, {});
    assert.equal(engine._runtime.releasing.size, 0, "the hold ended");
    assert.deepEqual(w.accepted("ses_other").map((m) => m.text), ["check B"], "B in another chat fired once");

    // later ticks continue: B is reached again (it waits behind its own running turn), A is gone
    await createScheduler({ ...store, sendPrompt, now: () => at(10) }).tick();
    assert.equal(callsFor.get("ses_other"), 2, "the next tick reached B again");
    assert.equal(callsFor.get("ses_p"), 1, "A is not fired again");
    assert.equal(w.accepted("ses_other").length, 1);
  } finally {
    setJobCancelledHook(null);
  }
});
