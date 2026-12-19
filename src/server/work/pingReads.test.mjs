// S3: what feeds the pings. The failure rule against a real request store (runs go in through the run binder and the tracker engine, the way the box makes them), and the
// decisions read from the Needs-you read.
import { test } from "node:test";
import assert from "node:assert/strict";
import { P, Q, statusWorld, T0 } from "./statusWorld.mjs";
import { FAILURE_BATCH, SQL, createDecisionWatch, createFailureScan, decisionEntries } from "./pingReads.mjs";
import { FAILURE_WAIT_MS } from "./pings.mjs";
import { planProblems } from "./queryPlan.mjs";

const MIN = 60_000;

function scanWorld(t) {
  const w = statusWorld(t);
  w.sent = [];
  w.scanner = createFailureScan({
    handle: w.store.trackerHandle(), now: () => w.now, warn: () => {},
    projectName: (slug) => ({ [P]: "Project one", [Q]: "Project two" })[slug] ?? null,
    failure: (f) => { w.sent.push(f); return true; },
  });
  return w;
}
const itemOf = (w, job) => w.sql("SELECT item_id FROM item_run WHERE job_id=?", job.id).item_id;

test("A9.1 a run that failed pings only after 10 minutes, and once", async (t) => {
  const w = scanWorld(t);
  await w.scanner.scan(); // (the first scan only starts the clock)
  const failed = await w.ended("failed", { agoMs: 9 * MIN });
  await w.scanner.scan();
  assert.equal(w.sent.length, 0, "9 minutes: not yet");
  w.now += 2 * MIN;
  await w.scanner.scan();
  assert.equal(w.sent.length, 1);
  assert.equal(w.sent[0].runId, failed.id);
  assert.equal(w.sent[0].project, P);
  assert.equal(w.sent[0].projectName, "Project one");
  assert.equal(w.sent[0].itemId, itemOf(w, failed));
  assert.ok(Number.isInteger(w.sent[0].number));
  w.now += 5 * MIN;
  await w.scanner.scan();
  assert.equal(w.sent.length, 1, "the next scan does not announce it again");
});

test("A9.1 a failure a newer run, a hold or a waiting row picked up pings nothing", async (t) => {
  // each case: the run failed 9 minutes ago, something picks it up, and 2 minutes later (11 after the failure) the scan looks
  // a newer run on the same item
  const a = scanWorld(t);
  await a.scanner.scan();
  const failed = await a.ended("failed", { agoMs: 9 * MIN });
  await a.bind(a.job({ title: "Retry", createdAt: a.now - MIN }), { named: { item: itemOf(a, failed) } });
  a.now += 2 * MIN;
  await a.scanner.scan();
  assert.equal(a.sent.length, 0, "retried");
  // a hold on the item: someone was asked
  const b = scanWorld(t);
  await b.scanner.scan();
  const heldRun = await b.ended("failed", { agoMs: 9 * MIN });
  b.store.trackerHandle().run("UPDATE item SET held=? WHERE id=?", JSON.stringify({ reason: "x", text: "t", since: T0 }), itemOf(b, heldRun));
  b.now += 2 * MIN;
  await b.scanner.scan();
  assert.equal(b.sent.length, 0, "asked about");
  // a row of the item waiting to start
  const c = scanWorld(t);
  await c.scanner.scan();
  const queued = await c.ended("failed", { agoMs: 9 * MIN });
  await c.engine.label({ kind: "you", id: "user", project: P }, { item: itemOf(c, queued), add: ["L3"], note: "n" });
  c.now += 2 * MIN;
  await c.scanner.scan();
  assert.equal(c.sent.length, 0, "picked up");
  // the control: the same failure with none of it
  const d = scanWorld(t);
  await d.scanner.scan();
  await d.ended("failed", { agoMs: 9 * MIN });
  d.now += 2 * MIN;
  await d.scanner.scan();
  assert.equal(d.sent.length, 1);
});

test("A9.1 a failure of an item that is closed, a run that did not fail, and one from before the rule existed ping nothing", async (t) => {
  const w = scanWorld(t);
  await w.ended("failed", { agoMs: 30 * MIN }); // ended before the first scan: the past is not announced
  await w.scanner.scan();
  await w.ended("done", { agoMs: 9 * MIN });
  const closed = await w.ended("failed", { agoMs: 9 * MIN });
  w.store.trackerHandle().run("UPDATE item SET state_category='done' WHERE id=?", itemOf(w, closed));
  w.now += 2 * MIN;
  await w.scanner.scan();
  assert.equal(w.sent.length, 0);
});

test("A9.1 where a scan stopped is kept in the store: a restart neither repeats nor skips", async (t) => {
  const w = scanWorld(t);
  await w.scanner.scan();
  await w.ended("failed", { agoMs: 9 * MIN });
  w.now += 2 * MIN;
  await w.scanner.scan();
  assert.equal(w.sent.length, 1);
  const again = createFailureScan({ handle: w.store.trackerHandle(), now: () => w.now, warn: () => {}, failure: (f) => { w.sent.push(f); return true; } }); // (a new process)
  await again.scan();
  assert.equal(w.sent.length, 1, "not repeated");
  await w.ended("failed", { agoMs: 9 * MIN, project: Q });
  w.now += 2 * MIN;
  await again.scan();
  assert.equal(w.sent.length, 2, "and the next one is not skipped");
});

test("A9.1 after a long stop only the last hour's failures are announced", async (t) => {
  const w = scanWorld(t);
  await w.scanner.scan();
  w.now += 6 * 60 * MIN; // the box was down
  const old = await w.ended("failed", { agoMs: 5 * 60 * MIN });
  await w.ended("failed", { agoMs: 30 * MIN });
  await w.ended("failed", { agoMs: 11 * MIN });
  await w.scanner.scan();
  assert.equal(w.sent.length, 2);
  assert.ok(!w.sent.some((f) => f.runId === old.id), "the one from five hours ago is not announced late");
});

test("the failure read starts from an index and is bounded", (t) => {
  const h = statusWorld(t).store.trackerHandle();
  assert.deepEqual(planProblems(h, { failedUnpicked: SQL.failedUnpicked }, { forbid: ["item_run", "item_event", "item", "item_link", "dispatch", "item_label", "artifact"] }), []);
  assert.match(SQL.failedUnpicked, /LIMIT 100/);
  assert.equal(FAILURE_BATCH, 100);
  assert.equal(FAILURE_WAIT_MS, 10 * MIN);
});

// ---- the decisions

const NEEDS = {
  questions: [
    { id: "sq_1", state: "open", project: "envie", taskName: "Task", questions: [{ question: "Add a Report button or hide them?" }] },
    { id: "sq_2", state: "answered", project: "envie", questions: [{ question: "Old?" }] },
  ],
  reviews: [{ jobId: "job_1", project: "ronda", name: "Release check", endedBlocked: true, decision: { questions: [{ question: "Ship the release?" }] } }, { jobId: "job_2", project: "ronda", name: "Done thing", endedBlocked: false }],
  chatQuestions: [{ id: "que_1", slug: "manta", sessionId: "ses_1", question: "Which one?", askedAt: 1 }],
  itemWaits: [{ itemId: "itm_1", waitId: "itm_1", holdSeq: 4, project: "envie", title: "Item", reason: "stuck", text: "", since: 5, question: "Hand it to someone else?" }],
  changes: [{ id: "chg_1", title: "Add a reviewer agent" }],
  changeProjects: { chg_1: null },
};

test("A9.1 every kind of entry Needs you holds is a decision: open questions, blocked reviews, a chat's question, a hold, a proposed change", () => {
  const entries = decisionEntries(NEEDS);
  assert.deepEqual(entries.map((e) => [e.id, e.project, e.text]), [
    ["question:sq_1", "envie", "Add a Report button or hide them?"],
    ["review:job_1", "ronda", "Ship the release?"],
    ["que_1", null, "Which one?"],
    ["wait:itm_1:4", "envie", "Hand it to someone else?"],
    ["change:chg_1", null, "Add a reviewer agent"],
  ]);
  assert.equal(entries[0].cardKey, "question:sq_1", "Home's card key for a question");
  assert.equal(entries[3].cardKey, "wait:itm_1:4", "and for a hold");
  assert.equal(entries[2].sessionId, "ses_1");
  assert.deepEqual(decisionEntries(null), []);
});

function watchWorld(reads) {
  const w = { calls: [], timers: [], reads: [...reads] };
  w.watch = createDecisionWatch({
    read: async () => w.reads.length > 1 ? w.reads.shift() : w.reads[0],
    decision: (d) => w.calls.push(["decision", d.id, d.project, d.projectName]),
    withdraw: (id) => w.calls.push(["withdraw", id]),
    placeSession: async (sid) => (sid === "ses_1" ? "envie" : null),
    projectName: async (slug) => ({ envie: "Envie", ronda: "Ronda" })[slug] ?? null,
    setTimer: (fn) => { const timer = { fn, unref() {} }; w.timers.push(timer); return timer; },
    warn: () => {},
  });
  w.fire = async () => { const timers = w.timers.splice(0); for (const t of timers) t.fn(); await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r)); };
  return w;
}

test("A9.1 what already waits at start-up pings nothing; a decision that appears later is announced with its project, one that goes away is withdrawn", async () => {
  const w = watchWorld([{ questions: [{ id: "sq_1", state: "open", project: "envie", questions: [{ question: "Old?" }] }] }, { questions: [{ id: "sq_1", state: "open", project: "envie", questions: [{ question: "Old?" }] }, { id: "sq_2", state: "open", project: "ronda", questions: [{ question: "New?" }] }] }, { questions: [] }]);
  await w.watch.check();
  assert.deepEqual(w.calls, []);
  await w.watch.check();
  assert.deepEqual(w.calls, [["decision", "question:sq_2", "ronda", "Ronda"]]);
  await w.watch.check();
  assert.deepEqual(w.calls.slice(1), [["withdraw", "question:sq_1"], ["withdraw", "question:sq_2"]]);
});

test("A9.1 a chat's question is placed through its session; one the box can't place is a decision of no project", async () => {
  const w = watchWorld([{}, { chatQuestions: [{ id: "que_a", sessionId: "ses_1", question: "A?" }, { id: "que_b", sessionId: "ses_x", question: "B?" }] }]);
  await w.watch.check();
  await w.watch.check();
  assert.deepEqual(w.calls, [["decision", "que_a", "envie", "Envie"], ["decision", "que_b", null, null]]);
});

test("A9.1 hints are read once after a short quiet, and one that arrives while a read is out reads again", async () => {
  let reads = 0;
  const w = watchWorld([{}]);
  const watch = createDecisionWatch({ read: async () => { reads += 1; return {}; }, decision: () => {}, withdraw: () => {}, setTimer: (fn) => { const timer = { fn, unref() {} }; w.timers.push(timer); return timer; }, warn: () => {} });
  watch.poke(); watch.poke(); watch.poke();
  assert.equal(w.timers.length, 1, "three hints, one read");
  await w.fire();
  assert.equal(reads, 1);
  watch.poke();
  await w.fire();
  assert.equal(reads, 2);
});

test("a read that fails is warned about and the next one goes on from what was known", async () => {
  const warned = [];
  const reads = [{ questions: [{ id: "sq_1", state: "open", project: "envie", questions: [{ question: "Q?" }] }] }, new Error("store down"), { questions: [{ id: "sq_1", state: "open", project: "envie", questions: [{ question: "Q?" }] }, { id: "sq_2", state: "open", project: "envie", questions: [{ question: "R?" }] }] }];
  const calls = [];
  const watch = createDecisionWatch({ read: async () => { const r = reads.shift(); if (r instanceof Error) throw r; return r; }, decision: (d) => calls.push(d.id), withdraw: () => {}, warn: (...a) => warned.push(a.join(" ")) });
  await watch.check();
  await watch.check();
  assert.match(warned[0], /store down/);
  await watch.check();
  assert.deepEqual(calls, ["question:sq_2"]);
});
