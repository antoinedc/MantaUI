// A cancelled scheduled prompt must never reach the chat afterwards. These tests run the
// real scheduler, the real shared prompt-delivery engine and the real create/cancel
// functions over an in-memory store whose reads and writes take a little time (like the
// disk), so the orderings that lost the cancel in production can be reproduced.

import { test } from "node:test";
import assert from "node:assert/strict";

import { createScheduler, createJob, deleteJob, isJobCancelled } from "./schedule.mjs";
import { createPromptDelivery } from "./promptDelivery.mjs";

const wait = () => new Promise((r) => setImmediate(r));
const status = (sid, type) => ({ type: "session.status", properties: { sessionID: sid, status: { type } } });
const idle = (sid) => ({ type: "session.idle", properties: { sessionID: sid } });
const boundary = (engine, sid) => {
  engine.observeEvent(status(sid, "idle"));
  engine.observeEvent(idle(sid));
};

// 2026-06-20 15:05 local: matches "*/5 * * * *"
const at = (min) => new Date(2026, 5, 20, 15, min, 0);

function makeStore(initial = []) {
  let jobs = initial.map((j) => ({ ...j }));
  return {
    load: async () => {
      await wait();
      return jobs.map((j) => ({ ...j }));
    },
    save: async (next) => {
      await wait();
      jobs = next.map((j) => ({ ...j }));
    },
    get jobs() {
      return jobs;
    },
  };
}

// Cancelled ids are remembered for the life of the process, so every test uses its own.
const job = (id, extra = {}) => ({
  id,
  cron: "*/5 * * * *",
  prompt: `prompt ${id}`,
  recurring: true,
  label: "",
  sessionID: "ses_1",
  directory: "",
  createdAt: 0,
  lastFiredMinute: null,
  ...extra,
});

function captureWarn() {
  const lines = [];
  const orig = console.warn;
  console.warn = (...a) => lines.push(a.join(" "));
  return { lines, restore: () => (console.warn = orig) };
}

function world(initial, { sendPrompt, minute = 5 } = {}) {
  const store = makeStore(initial);
  const sent = [];
  const engine = createPromptDelivery({
    sendPrompt: async (args) => {
      sent.push(args);
      await sendPrompt?.(args);
    },
    isCancelled: isJobCancelled,
  });
  let when = at(minute);
  const scheduler = () =>
    createScheduler({
      load: store.load,
      save: store.save,
      sendPrompt: (args) => engine.deliver(args),
      now: () => when,
    });
  return { store, sent, engine, scheduler, setMinute: (m) => (when = at(m)) };
}

test("cancel while the firing waits behind a busy turn: it is never sent, and the drop is logged", async () => {
  const w = world([job("aaaa0000")]);
  w.engine.observeEvent(status("ses_1", "busy"));
  await w.scheduler().tick();
  assert.equal(w.sent.length, 0, "deferred behind the busy turn");

  assert.deepEqual(await deleteJob("aaaa0000", { load: w.store.load, save: w.store.save }), { ok: true, deleted: true });

  const warn = captureWarn();
  try {
    boundary(w.engine, "ses_1");
    await wait();
  } finally {
    warn.restore();
  }
  assert.equal(w.sent.length, 0, "the cancelled firing must not be delivered when the turn ends");
  assert.ok(
    warn.lines.some((l) => l.includes("aaaa0000") && /cancel/i.test(l)),
    `expected a log line naming the cancelled job, got: ${JSON.stringify(warn.lines)}`,
  );
});

test("cancel racing the send: a job loaded by a running tick but cancelled before its turn in the loop is not sent", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const w = world([job("aaaa0001"), job("bbbb0001", { sessionID: "ses_2" })], {
    sendPrompt: async (args) => {
      if (args.sessionId === "ses_1") await gate; // the first send is slow
    },
  });
  const done = w.scheduler().tick();
  await wait();
  await wait();
  // the tick is now inside the first send; cancel the job it has loaded but not reached
  const warn = captureWarn();
  try {
    await deleteJob("bbbb0001", { load: w.store.load, save: w.store.save });
    release();
    await done;
  } finally {
    warn.restore();
  }
  assert.deepEqual(w.sent.map((s) => s.sessionId), ["ses_1"], "only the still-scheduled job is sent");
  assert.ok(warn.lines.some((l) => l.includes("bbbb0001") && /cancel/i.test(l)), JSON.stringify(warn.lines));
  assert.deepEqual(w.store.jobs.map((j) => j.id), ["aaaa0001"], "the tick's write-back must not bring the cancelled job back");
});

test("cancel racing the send: cancelling the job whose send is in flight does not bring it back", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const w = world([job("aaaa0002")], { sendPrompt: () => gate });
  const done = w.scheduler().tick();
  await wait();
  await wait();
  await deleteJob("aaaa0002", { load: w.store.load, save: w.store.save });
  release();
  await done;
  assert.deepEqual(w.store.jobs, [], "a stale write-back resurrected the cancelled job");
});

test("cancel then server restart: nothing of the cancelled job fires from the stored schedule", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const w = world([job("aaaa0003")], { sendPrompt: () => gate });
  const done = w.scheduler().tick();
  await wait();
  await wait();
  await deleteJob("aaaa0003", { load: w.store.load, save: w.store.save });
  release();
  await done;

  // "restart": a brand-new delivery engine and scheduler over what is on disk
  const sent = [];
  const engine = createPromptDelivery({ sendPrompt: async (a) => void sent.push(a), isCancelled: isJobCancelled });
  const later = createScheduler({
    load: w.store.load,
    save: w.store.save,
    sendPrompt: (a) => engine.deliver(a),
    now: () => at(10),
  });
  await later.tick();
  assert.deepEqual(sent, []);
});

test("a different schedule still fires (even with identical text, in the same busy session)", async () => {
  const w = world([job("aaaa0004", { prompt: "same" }), job("bbbb0004", { prompt: "same" })]);
  w.engine.observeEvent(status("ses_1", "busy"));
  await w.scheduler().tick();
  await deleteJob("aaaa0004", { load: w.store.load, save: w.store.save });
  boundary(w.engine, "ses_1");
  await wait();
  assert.equal(w.sent.length, 1, "the surviving schedule's firing is delivered");
  assert.equal(w.sent[0].text, "same");
});

test("a schedule created while a tick is running is not lost by the tick's write-back", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const w = world([job("aaaa0005")], { sendPrompt: () => gate });
  const done = w.scheduler().tick();
  await wait();
  await wait();
  const created = await createJob(
    { cron: "0 9 * * *", prompt: "new", sessionID: "ses_9" },
    { load: w.store.load, save: w.store.save },
  );
  release();
  await done;
  assert.ok(w.store.jobs.some((j) => j.id === created.job.id), "the new job was overwritten");
  assert.ok(w.store.jobs.some((j) => j.id === "aaaa0005" && j.lastFiredMinute), "the fired job is still stamped");
});

test("repeated firings of one schedule still merge into one waiting prompt", async () => {
  const w = world([job("aaaa0006")]);
  w.engine.observeEvent(status("ses_1", "busy"));
  await w.scheduler().tick();
  w.setMinute(10);
  await w.scheduler().tick();
  w.setMinute(15);
  await w.scheduler().tick();
  boundary(w.engine, "ses_1");
  await wait();
  assert.equal(w.sent.length, 1, "three firings, one turn");
  assert.equal(w.sent[0].text, "prompt aaaa0006");
});

test("the scheduler itself never hands a cancelled job's firing to the sender, whatever the sender is", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const store = makeStore([job("aaaa0100"), job("bbbb0100", { sessionID: "ses_2" })]);
  const seen = [];
  const { tick } = createScheduler({
    load: store.load,
    save: store.save,
    sendPrompt: async (a) => {
      seen.push(a.sessionId);
      if (a.sessionId === "ses_1") await gate;
    },
    now: () => at(5),
  });
  const done = tick();
  await wait();
  await wait();
  await deleteJob("bbbb0100", { load: store.load, save: store.save });
  release();
  await done;
  assert.deepEqual(seen, ["ses_1"]);
});

test("two schedules with the same prompt merge while busy; the recurring one fires again and is cancelled: the other's check is still delivered, once", async () => {
  const w = world([job("aaaa0200", { prompt: "same" }), job("bbbb0200", { prompt: "same", cron: "5 * * * *", recurring: false })]);
  w.engine.observeEvent(status("ses_1", "busy"));
  await w.scheduler().tick(); // both enqueue the same prompt: one waiting item stands for both
  w.setMinute(10);
  await w.scheduler().tick(); // the recurring one fires again
  assert.deepEqual(await deleteJob("aaaa0200", { load: w.store.load, save: w.store.save }), { ok: true, deleted: true });
  boundary(w.engine, "ses_1");
  await wait();
  assert.equal(w.sent.length, 1, "the one-shot's firing must not be lost");
  assert.equal(w.sent[0].text, "same");
});

test("a firing reaches the admission seam with its schedule's identity (so a held one can be recalled)", async () => {
  const w = world([job("aaaa0201")]);
  await w.scheduler().tick();
  assert.deepEqual(w.sent[0].scheduleIds, ["aaaa0201"]);
});

test("concurrent creates, cancels and ticks over a slow store lose nothing and bring nothing back", async () => {
  const store = makeStore();
  const made = await Promise.all(Array.from({ length: 20 }, (_, i) => createJob({ prompt: `p${i}`, sessionID: "ses_x", cron: "* * * * *" }, store)));
  const sent = [];
  const { tick } = createScheduler({ ...store, now: () => at(5), sendPrompt: async (a) => void sent.push(a.text) });
  await Promise.all([tick(), ...made.slice(0, 10).map((m) => deleteJob(m.job.id, store))]);
  await createScheduler({ ...store, now: () => at(6), sendPrompt: async (a) => void sent.push(a.text) }).tick();
  assert.equal(store.jobs.length, 10, "ten cancelled, ten kept");
  for (const m of made.slice(0, 10)) assert.ok(!store.jobs.some((j) => j.id === m.job.id), "a cancelled job came back");
});

test("a cancel whose store write fails is reported and the job keeps firing", async () => {
  const w = world([job("aaaa0202")]);
  await assert.rejects(deleteJob("aaaa0202", { load: w.store.load, save: async () => { throw new Error("disk full"); } }), /disk full/);
  assert.equal(isJobCancelled("aaaa0202"), false);
  await w.scheduler().tick();
  assert.equal(w.sent.length, 1, "still scheduled, so it still fires");
});
