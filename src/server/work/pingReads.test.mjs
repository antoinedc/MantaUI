// S3: what feeds the pings. The failure rule against a real request store (runs go in through the run binder and the tracker engine, the way the box makes them), and the
// decisions read from the Needs-you read.
import { test } from "node:test";
import assert from "node:assert/strict";
import { P, Q, statusWorld, T0 } from "./statusWorld.mjs";
import { FAILURE_BATCH, READ_LAG_MS, SQL, createDecisionWatch, createFailureScan, decisionEntries, seenStore } from "./pingReads.mjs";
import { DECISION_WINDOW_MS, FAILURE_WAIT_MS, createPings } from "./pings.mjs";
import { planProblems } from "./queryPlan.mjs";

const MIN = 60_000;

function scanWorld(t) {
  const w = statusWorld(t);
  w.sent = [];
  w.calls = [];
  w.scanner = createFailureScan({
    handle: w.store.trackerHandle(), now: () => w.now, warn: () => {},
    projectName: (slug) => ({ [P]: "Project one", [Q]: "Project two" })[slug] ?? null,
    failures: (f) => { w.calls.push(f); for (const r of f.runs) w.sent.push({ ...r, project: f.project, projectName: f.projectName }); return true; },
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

test("S3 a failed ROUTINE run is not the failure scan's: the routine's own notification is its one ping, an ordinary task's run still pings", async (t) => {
  const w = scanWorld(t);
  await w.scanner.scan();
  const routine = await w.ended("failed", { agoMs: 9 * MIN, routine: { routineId: "rtn1", runId: "run1" } });
  const task = await w.ended("failed", { agoMs: 9 * MIN });
  assert.equal(w.sql("SELECT kind FROM item_run WHERE job_id=?", routine.id).kind, "routine", "the run table says it is a routine's");
  w.now += 2 * MIN;
  await w.scanner.scan();
  assert.deepEqual(w.sent.map((r) => r.runId), [task.id]);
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
  const again = createFailureScan({ handle: w.store.trackerHandle(), now: () => w.now, warn: () => {}, failures: (f) => { for (const r of f.runs) w.sent.push(r); return true; } }); // (a new process)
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
  assert.deepEqual(planProblems(h, { failedUnpicked: SQL.failedUnpicked, failureOpen: SQL.failureOpen }, { forbid: ["item_run", "item_event", "item", "item_link", "dispatch", "item_label", "artifact"] }), []);
  assert.match(SQL.failedUnpicked, /LIMIT 100/);
  assert.equal(FAILURE_BATCH, 100);
  assert.equal(FAILURE_WAIT_MS, 10 * MIN);
});

test("A9.1 a project's failures in one scan are handed over together, once per project; each can be asked again whether it is still unpicked", async (t) => {
  const w = scanWorld(t);
  await w.scanner.scan();
  const a = await w.ended("failed", { agoMs: 9 * MIN });
  await w.ended("failed", { agoMs: 9 * MIN });
  await w.ended("failed", { agoMs: 9 * MIN, project: Q });
  w.now += 2 * MIN;
  await w.scanner.scan();
  assert.deepEqual(w.calls.map((c) => [c.project, c.runs.length]), [[P, 2], [Q, 1]]);
  const run = w.calls[0].runs.find((r) => r.runId === a.id);
  assert.equal(run.isOpen(), true);
  await w.bind(w.job({ title: "Retry", createdAt: w.now - MIN }), { named: { item: itemOf(w, a) } });
  assert.equal(run.isOpen(), false, "a retry since: it is picked up");
});

// ---- the decisions

const NEEDS = {
  questions: [
    { id: "sq_1", state: "open", project: "envie", taskName: "Task", parentSessionID: "ses_parent", askedAt: 111, questions: [{ question: "Add a Report button or hide them?" }] },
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

test("A9.1 a stored question names the chat it was asked in (a click opens it), and when it was asked; a chat's question has no time", () => {
  const [q, , chat, wait] = decisionEntries(NEEDS);
  assert.equal(q.sessionId, "ses_parent");
  assert.equal(q.at, 111);
  assert.equal(chat.at, null);
  assert.equal(wait.at, 5);
});

const BOOT = 1_800_000_000_000;
const MIN_ = 60_000;
const open = (id, at, over = {}) => ({ id, state: "open", project: "envie", askedAt: at, questions: [{ question: `${id}?` }], ...over });
const needsOf = (...qs) => ({ questions: qs });

function watchWorld(reads, over = {}) {
  const w = { calls: [], timers: [], reads: [...reads], now: BOOT + 10 * MIN_ };
  w.make = (extra = {}) => createDecisionWatch({
    read: async () => { const r = w.reads.length > 1 ? w.reads.shift() : w.reads[0]; if (r instanceof Error) throw r; return r; },
    decision: (d) => w.calls.push(["decision", d.id, d.project, d.projectName, d.sessionId]),
    withdraw: (id) => w.calls.push(["withdraw", id]),
    placeSession: async (sid) => (sid === "ses_1" ? "envie" : null),
    projectName: async (slug) => ({ envie: "Envie", ronda: "Ronda" })[slug] ?? null,
    now: () => w.now, bootAt: BOOT,
    setTimer: (fn) => { const timer = { fn, unref() {} }; w.timers.push(timer); return timer; },
    warn: () => {},
    ...over, ...extra,
  });
  w.watch = w.make();
  w.fire = async () => { const timers = w.timers.splice(0); for (const t of timers) t.fn(); await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r)); };
  return w;
}

test("A9.1 what already waited at start-up pings nothing; one raised after the box started is announced with its project, one that goes away is withdrawn", async () => {
  const old = open("sq_1", BOOT - 5 * MIN_);
  const w = watchWorld([needsOf(old), needsOf(old, open("sq_2", BOOT + 5 * MIN_, { project: "ronda" })), needsOf()]);
  await w.watch.check();
  assert.deepEqual(w.calls, []);
  w.now += MIN_;
  await w.watch.check();
  assert.deepEqual(w.calls, [["decision", "question:sq_2", "ronda", "Ronda", null]]);
  await w.watch.check();
  assert.deepEqual(w.calls.slice(1), [["withdraw", "question:sq_1"], ["withdraw", "question:sq_2"]]);
});

test("A9.1 a first read that FAILS is no start-up point: what is raised after the box started is still announced when a read finally works; what was already waiting is not", async () => {
  const w = watchWorld([new Error("store down"), needsOf(open("old", BOOT - MIN_), open("raised-after-boot", BOOT + 2 * MIN_))]);
  await w.watch.check();
  assert.deepEqual(w.calls, [], "the failed read changed nothing");
  w.now += 5 * MIN_;
  await w.watch.check();
  assert.deepEqual(w.calls.map((c) => c[1]), ["question:raised-after-boot"]);
});

test("A9.1 a PARTIAL first read (a source failed and read as empty) doesn't make old decisions new when the full read arrives", async () => {
  const oldA = open("a", BOOT - 30 * MIN_), oldB = open("b", BOOT - 20 * MIN_);
  const w = watchWorld([needsOf(oldA), needsOf(oldA, oldB, open("c", BOOT + 6 * MIN_))]);
  await w.watch.check();
  w.now += 2 * MIN_;
  await w.watch.check();
  assert.deepEqual(w.calls.map((c) => c[1]), ["question:c"], "b was waiting long before the first read: it is not announced now");
});

test("A9.1 an entry asked just before the last read that the read didn't hold yet (a stale answer) is still new", async () => {
  const t0 = BOOT + 10 * MIN_;
  const x = watchWorld([needsOf(), needsOf(open("late", t0 - 20_000))]);
  await x.watch.check();
  x.now += 5_000;
  await x.watch.check();
  assert.deepEqual(x.calls.map((c) => c[1]), ["question:late"]);
  assert.ok(READ_LAG_MS >= 20_000);
});

test("A9.1 what was seen is kept in the store: a restart announces neither what waited nor what a partial read left out, but does announce what was raised while the box was down", async (t) => {
  const store = seenStore(statusWorld(t).store.trackerHandle(), () => BOOT);
  const chat = { chatQuestions: [{ id: "que_old", sessionId: "ses_1", question: "Which one?" }] };
  const first = watchWorld([{ ...chat, ...needsOf(open("a", BOOT - MIN_)) }]);
  first.watch = first.make({ store });
  await first.watch.check(); // first ever read: only recorded
  assert.deepEqual(first.calls, []);
  // the box restarts later; a source fails during the first read after it (the chat's question is missing), then the full read comes
  const second = watchWorld([needsOf(open("a", BOOT - MIN_)), { ...chat, ...needsOf(open("a", BOOT - MIN_), open("down", BOOT + 30 * MIN_), open("just-before", BOOT + 10 * MIN_ - 30_000), open("long-before", BOOT + 2 * MIN_)) }]);
  second.now = BOOT + 60 * MIN_;
  second.watch = second.make({ store, bootAt: BOOT + 50 * MIN_ });
  await second.watch.check();
  second.now += MIN_;
  await second.watch.check();
  assert.deepEqual(second.calls.map((c) => c[1]).sort(), ["question:down", "question:just-before"], "raised while the box was down (or in the minute before the last read, which can trail): announced; the chat's old question and an old one are not");
});

test("A9.1 a chat's question is placed through its session; one the box can't place is a decision of no project; it is new once there is a record of what was seen", async () => {
  const w = watchWorld([{}, { chatQuestions: [{ id: "que_a", sessionId: "ses_1", question: "A?" }, { id: "que_b", sessionId: "ses_x", question: "B?" }] }]);
  await w.watch.check();
  await w.watch.check();
  assert.deepEqual(w.calls, [["decision", "que_a", "envie", "Envie", "ses_1"], ["decision", "que_b", null, null, "ses_x"]]);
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
  const q = (id, at) => ({ id, state: "open", project: "envie", askedAt: at, questions: [{ question: "Q?" }] });
  const reads = [{ questions: [q("sq_1", BOOT - MIN_)] }, new Error("store down"), { questions: [q("sq_1", BOOT - MIN_), q("sq_2", BOOT + 6 * MIN_)] }];
  const calls = [];
  const watch = createDecisionWatch({ read: async () => { const r = reads.shift(); if (r instanceof Error) throw r; return r; }, decision: (d) => calls.push(d.id), withdraw: () => {}, bootAt: BOOT, now: () => BOOT + 5 * MIN_, warn: (...a) => warned.push(a.join(" ")) });
  await watch.check();
  await watch.check();
  assert.match(warned[0], /store down/);
  await watch.check();
  assert.deepEqual(calls, ["question:sq_2"]);
});

// Owner review 2026-12-22, finding 4: Manta settles part of a card, and what is left is the same ask to the notifications
const card = (id, texts, over = {}) => ({ ...open(id, BOOT + MIN_), questions: texts.map((question) => ({ question })), ...over });
const WHOLE_CARD = card("sq_a", ["Send it?", "Which wording?"]);
const REST_CARD = card("sq_b", ["Which wording?"], { askId: "sq_a" });

function splitWorld({ before = [] } = {}) {
  const sent = [];
  const held = [];
  let now = BOOT + 10 * MIN_;
  const pings = createPings({ send: (p) => sent.push(p), now: () => now, setTimer: (fn, ms) => { const t = { fn, at: now + ms, unref() {} }; held.push(t); return t; }, clearTimer: (t) => { const i = held.indexOf(t); if (i >= 0) held.splice(i, 1); } });
  const w = { sent, settling: new Set(), needs: needsOf(...before) };
  const watch = createDecisionWatch({ read: async () => w.needs, decision: (d) => pings.decision(d), withdraw: (id) => pings.withdraw(id), update: (d) => pings.update(d), away: (id) => w.settling.has(id), projectName: () => "Envie", now: () => now, bootAt: BOOT, warn: () => {} });
  w.read = async (...cards) => { w.needs = needsOf(...cards); now += 20_000; await watch.check(); };
  w.windowEnds = async () => { now += DECISION_WINDOW_MS; for (const t of held.splice(0)) t.fn(); await new Promise((r) => setImmediate(r)); };
  return w;
}

test("part of a card already announced is settled: the rest is not announced again", async () => {
  const w = splitWorld();
  await w.read(WHOLE_CARD);
  w.settling.add("question:sq_a");
  await w.read(); // (read while the asker is being told: the card is off the list)
  w.settling.clear();
  await w.read(REST_CARD);
  await w.windowEnds();
  assert.deepEqual(w.sent.map((p) => p.body), ["Send it?"]);
});

// a second card, behind an earlier one that pinged seconds ago (so it is still held), taken off the list while its asker is told, then back as `left`
async function settledWhileHeld(...left) {
  const other = card("sq_0", ["Earlier one?"]);
  const w = splitWorld();
  await w.read(other);
  await w.read(other, WHOLE_CARD);
  w.settling.add("question:sq_a");
  await w.read(other);
  w.settling.clear();
  await w.read(other, ...left);
  await w.windowEnds();
  return w.sent;
}

test("part of a card still waiting to be announced is settled: one notification, for what is left, opening its card", async () => {
  const sent = await settledWhileHeld(REST_CARD);
  assert.deepEqual(sent.map((p) => [p.body, p.target.key]), [["Earlier one?", "question:sq_0"], ["Which wording?", "question:sq_b"]]);
});

test("a card settled whole while still waiting to be announced pings nothing", async () => {
  const sent = await settledWhileHeld();
  assert.deepEqual(sent.map((p) => p.body), ["Earlier one?"]);
});
