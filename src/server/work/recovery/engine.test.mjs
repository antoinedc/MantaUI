// Recover, then ask (failed-tasks spec §3, §7, §9, §13), over a real request store and the real ledger; the gate, the refusals and every
// action are recorded fakes. Times and expected words come from the design, not from the engine.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openFixture } from "../artifactFixture.mjs";
import { createRecoveryLedger } from "./ledger.mjs";
import { createRecoveryEngine, SQL } from "./engine.mjs";
import { planOf } from "../queryPlan.mjs";
import { createRecoveryView } from "./view.mjs";
import { buildContextHandlers } from "../contextRpc.mjs";
import { createRepeatGate } from "./repeatGate.mjs";
import { createTrackerEngine } from "../../tracker/engine.mjs";
import { readFileSync } from "node:fs";

const T0 = 1_800_000_000_000;
const MIN = 60_000;
const HOUR = 60 * MIN;
const GONE = "could not start: Session folder /srv/work/orchard-debug no longer exists";

function rig(over = {}) {
  let clock = T0;
  const fx = openFixture({ now: () => clock });
  const jobs = [];
  const did = [];
  const note = (name) => async (...args) => { did.push([name, ...args]); return { ok: true }; };
  const world = {
    verdicts: new Map(), answers: new Map(), usable: null, resetsAt: null, projectFolder: false, accounts: true, remedies: null, nextRun: null,
    chosen: { ok: true }, fail: {}, mayRepeat: "yes", paused: false, gone: false, folder: false, ran: false, ...over,
  };
  const fakeGate = {
    mayRepeat: async ({ jobId, how }) => {
      const verdict = world.gateFor?.[jobId] ?? world.mayRepeat;
      world.verdicts.set(`${jobId}|${how}`, verdict);
      did.push(["gate", jobId, how]);
      return verdict;
    },
    resultOf: (jobId, how) => {
      const verdict = world.verdicts.get(`${jobId}|${how}`);
      return verdict && verdict !== "checking" ? { verdict, answer: world.answers.get(jobId) ?? null } : null;
    },
  };
  const actions = Object.fromEntries(["resume", "handOffAgain", "rerunTracked", "runRoutine", "pauseRoutine", "sayFailed", "dropItem", "tellLead"].map((name) => [name, async (...args) => {
    if (world.fail[name]) throw new Error(world.fail[name]);
    did.push([name, ...args]);
    await world.hold;
  }]));
  actions.chooseAccount = async (...args) => { did.push(["chooseAccount", ...args]); return world.chosen; };
  actions.routineRanSince = async () => world.ran;
  const realGate = () => createRepeatGate({
    loadJobs: async () => jobs, readHistory: async () => world.realGate.history, folderExists: () => false,
    check: async () => world.realGate.answer, now: () => clock, log: { log: () => {}, warn: () => {} },
  });
  const build = () => {
    const gate = world.realGate ? realGate() : fakeGate;
    const ledger = createRecoveryLedger({
      handle: fx.handle, loadJobs: async () => jobs, folderState: async () => ({ exists: false, mounted: true }), usableAccounts: async () => world.usable,
      planLimit: () => (world.resetsAt ? { resetsAt: world.resetsAt } : null), processStartedAt: async () => null, now: () => clock, log: { warn: () => {} },
    });
    const engine = createRecoveryEngine({
      handle: fx.handle, ledger, loadJobs: async () => jobs, gate, actions, now: () => clock, log: { warn: () => {} },
      refusals: { remediesFor: async () => world.remedies },
      facts: {
        usableAccounts: async () => world.usable, limitResetsAt: async () => world.resetsAt, projectFolderExists: async () => world.projectFolder, folderExists: async () => world.folder,
        hasAccounts: async () => world.accounts, conversationAtWork: async (sid) => { world.asked = sid; return world.atWork === undefined ? false : world.atWork; }, sessionExists: async () => { if (world.unreadable) throw new Error("couldn't check its session"); return !world.sessionGone; }, routineSchedule: async () => (world.gone ? null : { enabled: !world.paused, nextRunAt: world.paused ? null : world.nextRun }),
      },
    });
    return { ledger, engine };
  };
  let built = build();
  const r = {
    fx, jobs, did, world,
    get engine() { return built.engine; },
    view: createRecoveryView({ handle: fx.handle }),
    /** The box is killed and starts again: everything in memory is gone. */
    restart: () => { built = build(); },
    get ledger() { return built.ledger; },
    at: (t) => (clock = t),
    pass: (ms = 0) => { clock += ms; return built.engine.tick(); },
    item: (o) => {
      const id = fx.addItem({ project: "orchard", ...o });
      fx.handle.run("UPDATE item SET title='Digest' WHERE id=?", id);
      return id;
    },
    /** A run of `itemId` and its record. */
    run(id, itemId, { status = "failed", at = clock - MIN, endReason = null, routine = null, project = "orchard", job = {} } = {}) {
      fx.handle.run("INSERT INTO item_run(job_id,item_id,project_slug,kind,how,title,status,created_at,started_at,ended_at,end_reason,routine_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
        id, itemId, project, routine ? "routine" : "task", "filed", "Digest", status, at - 1000, at - 1000, status === "running" || status === "queued" ? null : at, endReason, routine);
      jobs.push({ id, status, createdAt: at - 1000, finishedAt: at, endReason, childSessionID: `ses_${id}`, submittedAt: at - 1000, prompt: "Send the digest", ...job });
    },
    rows: () => fx.handle.all("SELECT * FROM recovery ORDER BY first_failed_at, latest_job_id"),
    row: () => r.rows()[0],
    calls: (name) => did.filter((d) => d[0] === name),
    close: () => fx.close(),
  };
  return r;
}
const world = async (over, fn) => { const r = rig(over); try { await fn(r); } finally { r.close(); } };
const refusedJob = { error: "the provider blocked it", failure: { type: "provider.content-filter", provider: "anthropic", seatId: "seat-a" } };
const accountRemedies = (retry) => ({ retry, options: [{ kind: "account", provider: "claude", seatId: "seat-b", label: "Ronda", proven: true }, { kind: "model", providerID: "openai", modelID: "gpt-large" }, { kind: "drop" }] });

test("out of time: tried after 15, 45 and 120 minutes, then the lead has an hour, then one question", () => world({}, async (r) => {
  const item = r.item();
  let clock = T0;
  const failAt = (id, t) => { r.run(id, item, { at: t, endReason: "time-limit" }); };
  for (const [n, delay] of [15, 45, 120].entries()) {
    failAt(`job_${n + 1}`, clock);
    r.at(clock + delay * MIN - MIN);
    await r.pass();
    assert.equal(r.calls("resume").length, n, `not before ${delay} minutes`);
    assert.equal(r.row().step, "retry-at");
    r.at(clock + delay * MIN);
    await r.pass();
    assert.equal(r.calls("resume").length, n + 1);
    assert.equal(r.row().state, "retrying");
    clock += delay * MIN + MIN;
    r.at(clock);
  }
  failAt("job_4", clock);
  await r.pass();
  assert.equal(r.row().step, "look");
  assert.equal(r.calls("tellLead").length, 1);
  await r.pass(61 * MIN);
  const [wait] = await r.engine.waits();
  assert.equal(wait.question, "Digest didn't finish after 4 tries: it ran out of time. Try again?");
  assert.deepEqual(wait.options, ["Try again", "Drop it"]);
  assert.equal(r.row().state, "asking");
}));

// Two tasks of one item that ran at the same time and both failed (#565): the ledger's one record must take each failure once.
/**
 * `job_a` and `job_b` run beside each other, then fail in `ends` order (`[id, minutes after T0]`). `passes`: the box looks between the two ends.
 * Then five hours of passes, 15 seconds apart, with nobody reacting.
 */
async function overlap(r, { ends, passes = true, endReason = null, routine = null, routineOf = "job_a" }) {
  const item = r.item();
  for (const id of ends.map(([id]) => id).sort()) r.run(id, item, { status: "running", at: T0 - HOUR, routine: id === routineOf ? routine : null });
  await r.engine.tick(); // the box's first pass: what fails from here on is not adopted quietly
  for (const [id, min] of ends) {
    const at = T0 + min * MIN;
    r.fx.handle.run("UPDATE item_run SET status='failed', ended_at=?, end_reason=? WHERE job_id=?", at, endReason, id);
    Object.assign(r.jobs.find((j) => j.id === id), { status: "failed", finishedAt: at, endReason });
    r.at(at);
    if (passes) { await r.ledger.jobEnded({ id }); await r.pass(); }
  }
  return item;
}
/** Passes 15 seconds apart until `until`; answers when the first resume happened. */
async function passUntil(r, from, until) {
  let resumedAt = null;
  for (let t = from; t <= until; t += 15_000) {
    r.at(t);
    await r.engine.tick();
    if (resumedAt == null && r.calls("resume").length) resumedAt = t;
  }
  return resumedAt;
}
const ORDERS = {
  "the first ends first": [["job_a", 1], ["job_b", 2]],
  "the second ends first": [["job_b", 1], ["job_a", 2]],
  "both end at once": [["job_a", 2], ["job_b", 2]],
};
// The run made second ending first, with the box looking before the other ends: the lead hears of each failure as it happens (the older
// run, still going, isn't seen as a try in flight), so two messages and no more.
const toldTwice = (name, passes) => name === "the second ends first" && passes;
for (const [name, ends] of Object.entries(ORDERS)) {
  for (const passes of [true, false]) {
    const title = `two overlapping failures, ${name}${passes ? "" : ", both before the box looks"}`;
    const last = T0 + 2 * MIN;

    test(`${title}: one record, two tries, the normal retry time, one question`, () => world({}, async (r) => {
      await overlap(r, { ends, passes, endReason: "time-limit" });
      const resumedAt = await passUntil(r, last, last + 5 * HOUR);
      assert.equal(resumedAt, last + 45 * MIN, "the second try is made 45 minutes after the second failure");
      assert.equal(r.rows().length, 1);
      assert.equal(r.row().failures, 2);
      assert.equal(r.calls("resume").length, 1);
      assert.equal(r.calls("tellLead").length, 0);
      assert.equal((await r.engine.waits()).length, 1);
    }));

    test(`${title}, cause unknown: the lead is told ${toldTwice(name, passes) ? "once per failure" : "once"}, one question`, () => world({}, async (r) => {
      await overlap(r, { ends, passes });
      await passUntil(r, last, last + 5 * HOUR);
      assert.equal(r.rows().length, 1);
      assert.equal(r.row().failures, 2);
      assert.equal(r.calls("tellLead").length, toldTwice(name, passes) ? 2 : 1);
      assert.equal((await r.engine.waits()).length, 1);
    }));
  }
}

test("two failures that ended at once, recorded in reverse: the record stays put", () => world({}, async (r) => {
  await overlap(r, { ends: [["job_b", 2], ["job_a", 2]], endReason: "time-limit" });
  await passUntil(r, T0 + 2 * MIN, T0 + 30 * MIN);
  assert.equal(r.rows().length, 1);
  assert.equal(r.row().latest_job_id, "job_b");
  assert.equal(r.row().failures, 1);
}));

test("a later failure is still taken, also one that ended at the same instant as the recorded one", () => world({}, async (r) => {
  const item = await overlap(r, { ends: ORDERS["the first ends first"], endReason: "time-limit" });
  r.run("job_c", item, { at: T0 + 2 * MIN, endReason: "time-limit" });
  r.fx.handle.run("UPDATE item_run SET created_at=ended_at WHERE job_id='job_c'"); // started and failed in the instant B ended
  r.jobs.at(-1).createdAt = T0 + 2 * MIN;
  await r.ledger.jobEnded({ id: "job_c" });
  await passUntil(r, T0 + 2 * MIN, T0 + 3 * MIN);
  assert.deepEqual([r.rows().length, r.row().latest_job_id, r.row().failures], [1, "job_c", 3]);
}));

test("a routine run and an ordinary task of one item that both failed are recovered once", () => world({}, async (r) => {
  await overlap(r, { ends: ORDERS["the first ends first"], routine: "rt_digest" });
  await passUntil(r, T0 + 2 * MIN, T0 + 5 * HOUR);
  assert.deepEqual([r.rows().length, r.row().latest_job_id, r.row().failures], [1, "job_b", 2]);
  assert.equal(r.calls("tellLead").length, 1);
  assert.equal((await r.engine.waits()).length, 1);
}));

// ---- what the person closed stays closed (owner review, overlapping failures) --------------------------------------------------------------
const STARTS = ["resume", "handOffAgain", "rerunTracked", "runRoutine"];
const acted = (r) => r.did.filter(([name]) => STARTS.includes(name) || name === "tellLead").map(([name]) => name);
/** Passes 15 seconds apart until the person is asked. */
async function untilAsked(r) {
  for (let i = 0; i < 4 * 60 * 8; i++) {
    await passes(r, 15_000);
    const [wait] = await r.engine.waits();
    if (wait) return wait;
  }
  return assert.fail("nobody was asked");
}
/** Six hours with nobody acting: nothing starts, the lead hears nothing more, and no question comes. */
async function staysClosed(r) {
  const before = acted(r);
  const asked = r.fx.handle.get("SELECT COUNT(*) AS n FROM recovery_question").n;
  for (let i = 0; i < 4 * 60 * 6; i++) await passes(r, 15_000);
  assert.deepEqual(acted(r), before);
  assert.equal(r.fx.handle.get("SELECT COUNT(*) AS n FROM recovery_question").n, asked);
  assert.deepEqual(await r.engine.waits(), []);
}
const handle = (wait) => ({ waitId: wait.waitId, holdSeq: wait.holdSeq });
const TWO = { "the first ends first": ORDERS["the first ends first"], "the second ends first": ORDERS["the second ends first"] };
/** The run that ended last was cut while sending; the one that ended before it sent nothing. */
const cutWhileSending = (r, ends) => {
  const later = ends.at(-1)[0];
  r.world.gateFor = { [later]: "ask" };
  r.world.answers.set(later, SIX_OF_TEN);
};

for (const [name, ends] of Object.entries(TWO)) {
  for (const [older, routine] of [["a task", null], ["a routine run", "rtn_1"]]) {
    test(`"Don't send them" with the older run ${older}, ${name}: nothing starts and nobody is asked again`, () => world({}, async (r) => {
      cutWhileSending(r, ends);
      await overlap(r, { ends, endReason: "time-limit", routine, routineOf: ends[0][0] });
      const wait = await untilAsked(r);
      assert.deepEqual(wait.options, ["Don't send them", "Send the 4"]);
      await r.engine.answer({ ...handle(wait), choice: "leave" });
      await staysClosed(r);
    }));
  }

  for (const [how, close] of [["an answer in own words", (r, w) => r.engine.answer({ ...handle(w), answer: "No, leave it alone" })], ["a dismissal", (r, w) => r.engine.dismiss(handle(w))]]) {
    test(`${how} to a stalled failure, ${name}: the other one isn't started again`, () => world({}, async (r) => {
      await overlap(r, { ends, endReason: "stalled" });
      await close(r, await untilAsked(r));
      await passes(r, MIN); // own words reach the lead
      await staysClosed(r);
    }));
  }

  test(`the later run is proven to have sent everything, ${name}: the older one isn't started again`, () => world({}, async (r) => {
    const later = ends.at(-1)[0];
    r.world.gateFor = { [later]: "done" };
    r.world.answers.set(later, { effect: "all", kind: "send", done: 10, total: 10, evidence: ["sent 10 of 10"] });
    await overlap(r, { ends, endReason: "time-limit" });
    r.jobs.find((j) => j.id === later).prompt = "Send the digest to all 10";
    await passUntil(r, T0 + 2 * MIN, T0 + HOUR);
    assert.equal(r.rows().find((x) => x.latest_job_id === later).settled_as, "already-done");
    await staysClosed(r);
    assert.deepEqual(acted(r), []);
  }));

  test(`a failure that ends after the dismissal is still recovered, ${name}`, () => world({}, async (r) => {
    const item = await overlap(r, { ends, endReason: "time-limit" });
    await r.engine.dismiss(handle(await untilAsked(r)));
    const at = T0 + 10 * HOUR;
    r.at(at);
    r.run("job_new", item, { at, endReason: "time-limit" });
    await passes(r, HOUR);
    assert.deepEqual(r.calls("resume").at(-1)[1].id, "job_new");
    assert.equal(r.rows().filter((x) => x.latest_job_id === "job_new").length, 1);
  }));

  test(`the later run closed by its late report doesn't hide the older failure, ${name}`, () => world({}, async (r) => {
    const [[older], [later]] = ends;
    await overlap(r, { ends, routine: "rtn_1", routineOf: later, passes: false });
    r.fx.handle.run("UPDATE item_run SET run_id='run_late' WHERE job_id=?", later);
    await r.ledger.jobEnded({ id: later });
    r.ledger.closeRun("run_late");
    await r.ledger.jobEnded({ id: older });
    assert.deepEqual(r.rows().map((x) => [x.latest_job_id, x.settled_as]).sort(), [[later, "fixed"], [older, null]].sort());
  }));

  for (const [choice, label] of [["retry", "Try again"], ["send-rest", "Send the rest"]]) {
    test(`"${label}" starts the later run's work once and the older failure stays counted, ${name}`, () => world({}, async (r) => {
      if (choice === "send-rest") cutWhileSending(r, ends);
      else r.world.gateFor = { [ends.at(-1)[0]]: "ask" };
      await overlap(r, { ends, endReason: "time-limit" });
      const wait = await untilAsked(r);
      const before = acted(r).length;
      await r.engine.answer({ ...handle(wait), choice });
      await passUntil(r, T0 + 2 * HOUR, T0 + 2 * HOUR + 5 * MIN);
      assert.equal(acted(r).length, before + 1);
      assert.equal(r.rows().length, 1);
    }));
  }

  const three = name === "the first ends first" ? [["job_a", 1], ["job_b", 2], ["job_c", 3]] : [["job_c", 1], ["job_b", 2], ["job_a", 3]];
  test(`three overlapping failures, ${name}: one dismissal closes them all`, () => world({}, async (r) => {
    await overlap(r, { ends: three, endReason: "time-limit" });
    await r.engine.dismiss(handle(await untilAsked(r)));
    await staysClosed(r);
    assert.equal(r.rows().length, 1);
  }));
}

test("a run of the work that is live is retrying; its success settles the row", () => world({}, async (r) => {
  const item = r.item();
  r.run("job_1", item, { endReason: "stalled" });
  await r.pass();
  r.run("job_2", item, { status: "running", at: T0 + 1000 });
  await r.pass(MIN);
  assert.equal(r.row().state, "retrying");
  assert.equal(r.view.byItem(item), null, "drawn as a normal running row");
  r.fx.handle.run("UPDATE item_run SET status='done', ended_at=? WHERE job_id='job_2'", T0 + 2 * MIN);
  await r.pass(2 * MIN);
  assert.deepEqual([r.row().state, r.row().settled_as], ["settled", "fixed"]);
}));

test("seven routines with the project's folder gone: one question, an eighth joins it with the same token, one answer pauses all eight", () => world({}, async (r) => {
  const routine = (i, at) => r.run(`job_${i}`, r.item(), { at, routine: `rtn_${i}`, job: { error: GONE } });
  for (let i = 1; i <= 7; i++) routine(i);
  await r.pass();
  const [first, ...others] = await r.engine.waits();
  assert.equal(others.length, 0);
  assert.equal(first.question, "7 routines can't start: the project's folder was deleted. Pause them?");
  assert.deepEqual(first.options, ["Pause the 7 routines"]);
  assert.deepEqual(first.failure.effects, ["Nothing starts until you turn them on again in Routines."]);
  assert.equal(first.failure.taskCount, 7);
  assert.equal(first.failure.tasks.length, 3);

  routine(8, T0 + 30_000);
  await r.pass(MIN);
  const [joined, ...more] = await r.engine.waits();
  assert.equal(more.length, 0);
  assert.deepEqual([joined.waitId, joined.holdSeq, joined.failure.taskCount], [first.waitId, first.holdSeq, 8]);

  assert.deepEqual(await r.engine.answer({ waitId: first.waitId, holdSeq: first.holdSeq, choice: first.optionValues[0] }), { ok: true, route: "apply" });
  assert.equal(r.calls("pauseRoutine").length, 8);
  assert.deepEqual(await r.engine.answer({ waitId: first.waitId, holdSeq: first.holdSeq, choice: "pause" }), { ok: false, code: "STALE", error: "Already settled" });
  assert.equal(r.calls("pauseRoutine").length, 8);
  assert.ok(r.rows().every((x) => x.state === "settled"));
}));

test("the project's folder is there: the routines start again and nobody is asked", () => world({ projectFolder: true }, async (r) => {
  r.run("job_1", r.item(), { routine: "rtn_1", job: { error: GONE } });
  await r.pass();
  assert.deepEqual(r.calls("runRoutine"), [["runRoutine", "rtn_1"]]);
  assert.deepEqual(await r.engine.waits(), []);
}));

test("a routine due within 15 minutes is not also started again", () => world({}, async (r) => {
  r.run("job_1", r.item(), { at: T0 - 16 * MIN, routine: "rtn_1", endReason: "time-limit" });
  r.fx.handle.run("UPDATE item_run SET run_id='run_1' WHERE job_id='job_1'");
  r.world.nextRun = T0 + 10 * MIN;
  await r.pass();
  assert.equal(r.calls("runRoutine").length, 0);
  assert.equal(r.row().settled_as, "next-run");
  assert.deepEqual(r.calls("sayFailed"), [["sayFailed", "run_1"]]);
}));

test("refused: one more try on the account chosen for it, 30 s after the choice, also across a restart of the box", () => world({}, async (r) => {
  r.world.remedies = accountRemedies({ provider: "claude", seatId: "seat-a" });
  r.run("job_1", r.item(), { job: refusedJob });
  await r.pass();
  assert.deepEqual(r.calls("chooseAccount"), [["chooseAccount", "ses_job_1", { provider: "claude", seatId: "seat-a", byUser: false }]]);
  r.restart();
  await r.pass(10_000);
  assert.equal(r.calls("resume").length, 0, "the plugin still has the old account");
  await r.pass(21_000);
  assert.equal(r.calls("resume").length, 1);
  assert.equal(r.calls("chooseAccount").length, 1);
}));

test("refused twice: the other account is offered first, and picking it is the user's choice", () => world({}, async (r) => {
  const item = r.item();
  r.world.remedies = accountRemedies({ provider: "claude", seatId: "seat-a" });
  r.run("job_1", item, { job: refusedJob });
  await r.pass();
  await r.pass(31_000);
  r.run("job_2", item, { at: T0 + MIN, job: refusedJob });
  r.world.remedies = accountRemedies(null);
  await r.pass(MIN);
  const [wait] = await r.engine.waits();
  assert.equal(wait.question, "Claude's safeguards blocked Digest twice. Run it on the Ronda account?");
  assert.deepEqual(wait.options, ["Use the Ronda account", "Use gpt-large", "Drop it"]);
  r.did.length = 0;
  await r.engine.answer({ waitId: wait.waitId, holdSeq: wait.holdSeq, choice: "Use the Ronda account" });
  assert.deepEqual(r.calls("chooseAccount"), [["chooseAccount", "ses_job_2", { provider: "claude", seatId: "seat-b", byUser: true }]]);
  assert.equal(r.calls("resume").length, 0);
  assert.equal(r.view.byItem(item).text, "Manta is acting on your answer");
  await r.pass(31_000);
  assert.equal(r.calls("resume").length, 1);
  assert.equal(r.calls("gate").length, 0, "the person's answer is not gated");

  // the chosen account stops working: asked again, without it, and nothing is sent anywhere else
  r.run("job_3", item, { at: T0 + 3 * MIN, job: { error: "401 token revoked", failure: { status: 401, provider: "anthropic" } } });
  r.world.usable = 1;
  r.did.length = 0;
  await r.pass(2 * MIN);
  const [again] = await r.engine.waits();
  assert.deepEqual(again.options, ["Use gpt-large", "Drop it"]);
  assert.equal(r.calls("resume").length + r.calls("chooseAccount").length, 0);
}));

test("an action the box refuses is asked again without that option", () => world({}, async (r) => {
  const item = r.item();
  r.run("job_1", item, { endReason: "time-limit" });
  await r.pass();
  r.world.remedies = null;
  r.at(T0 + 5 * HOUR);
  await r.pass();
  const [wait] = await r.engine.waits();
  r.world.fail.resume = "the box refused";
  await r.engine.answer({ waitId: wait.waitId, holdSeq: wait.holdSeq, choice: "retry" });
  const [again] = await r.engine.waits();
  assert.notEqual(again.waitId, wait.waitId);
  assert.deepEqual(again.options, ["Drop it"]);
}));

test("something may have gone out: asked with the verified counts, nothing repeated, and leaving it starts nothing", () => world({ mayRepeat: "ask" }, async (r) => {
  const item = r.item();
  r.world.answers.set("job_1", { effect: "some", kind: "send", done: 6, total: 10, evidence: ["6 sent"] });
  r.run("job_1", item, { at: T0 - 16 * MIN, endReason: "time-limit" });
  await r.pass();
  const [wait] = await r.engine.waits();
  assert.equal(wait.question, "Digest was cut off while sending. 6 of 10 went out; the other 4 may have too. Send those 4?");
  assert.deepEqual(wait.options, ["Don't send them", "Send the 4"]);
  assert.equal(JSON.parse(r.row().outside_effect).done, 6);
  await r.engine.answer({ waitId: wait.waitId, holdSeq: wait.holdSeq, choice: "leave" });
  assert.equal(r.calls("resume").length + r.calls("handOffAgain").length, 0);
  assert.equal(r.row().state, "settled");
}));

test("a check that couldn't run is said as such", () => world({ mayRepeat: "ask" }, async (r) => {
  r.world.answers.set("job_1", { effect: "unknown", why: "the check failed" });
  r.run("job_1", r.item(), { at: T0 - 16 * MIN, endReason: "time-limit" });
  await r.pass();
  const [wait] = await r.engine.waits();
  assert.equal(wait.question, "Digest failed, and Manta couldn't check what had already gone out. Run it again?");
}));

test("already done only when the verified counts match the brief", async () => {
  for (const [prompt, done, settled] of [["Send the digest to 10 people", 10, "already-done"], ["Send the digest", 10, null]]) {
    await world({ mayRepeat: "done" }, async (r) => {
      r.world.answers.set("job_1", { effect: "all", kind: "send", done, total: 10, evidence: ["10 sent"] });
      r.run("job_1", r.item(), { at: T0 - 16 * MIN, endReason: "time-limit", job: { prompt } });
      await r.pass();
      assert.equal(r.row().settled_as, settled);
      assert.equal((await r.engine.waits()).length, settled ? 0 : 1);
      assert.equal(r.calls("resume").length, 0);
    });
  }
});

test("signed out asks at once; signing in takes the question down and the tasks start by themselves", () => world({ usable: 0 }, async (r) => {
  r.run("job_1", r.item(), { job: { error: "401 revoked", failure: { status: 401, provider: "anthropic" } } });
  await r.pass();
  const [wait] = await r.engine.waits();
  assert.equal(wait.question, "Claude is signed out, so 1 task can't run. Sign in again?");
  assert.equal((await r.engine.answer({ waitId: wait.waitId, holdSeq: wait.holdSeq, choice: "sign-in" })).ok, false, "a press never does nothing silently");
  r.world.usable = 1;
  await r.pass(MIN);
  assert.deepEqual(await r.engine.waits(), []);
  await r.pass(MIN);
  assert.equal(r.calls("resume").length, 1);
}));

test("a plan limit waits, shows no Recovering and never asks, however long", () => world({ resetsAt: T0 + 10 * HOUR }, async (r) => {
  const item = r.item();
  r.run("job_1", item, { job: { model: "anthropic/large" } });
  await r.pass();
  await r.pass(6 * HOUR);
  assert.deepEqual([r.row().state, r.row().step], ["recovering", "limit"]);
  assert.equal(r.view.byItem(item), null);
  assert.equal(r.view.counts().get("orchard"), undefined);
  assert.deepEqual(await r.engine.waits(), []);
}));

test("after the box was off, a row past its time gets one recovery pass before it may ask", () => world({}, async (r) => {
  r.run("job_1", r.item(), { endReason: "stalled" });
  await r.pass();
  r.restart();
  await r.pass(10 * HOUR);
  assert.equal(r.calls("resume").length, 1);
  assert.deepEqual(await r.engine.waits(), []);
}));

test("a lost newest run doesn't stay recovering: it is asked", () => world({}, async (r) => {
  const item = r.item();
  r.run("job_1", item, { endReason: "stalled" });
  await r.pass();
  r.run("job_2", item, { status: "lost", at: T0 + MIN });
  await r.pass(2 * MIN);
  assert.equal(r.row().state, "asking");
}));

test("a run that succeeds beside the failed one, started before it failed, doesn't replace or settle it", () => world({}, async (r) => {
  const item = r.item();
  r.run("job_a", item, { at: T0 - MIN, endReason: "stalled" });
  r.run("job_b", item, { status: "running", at: T0 - 2 * MIN });
  r.fx.handle.run("UPDATE item_run SET created_at=? WHERE job_id='job_a'", T0 - 3 * HOUR); // A is the older of the two
  await r.engine.tick();
  await r.ledger.jobEnded(r.jobs[0]);
  assert.deepEqual([r.row()?.latest_job_id, r.row()?.state], ["job_a", "retrying"], "A still gets its row, while B runs");
  r.fx.handle.run("UPDATE item_run SET status='done', ended_at=? WHERE job_id='job_b'", T0);
  r.jobs[1].status = "done";
  await r.ledger.jobEnded(r.jobs[1]);
  assert.deepEqual([r.row().latest_job_id, r.row().state !== "settled"], ["job_a", true]);
  await r.pass(MIN);
  assert.deepEqual([r.row().latest_job_id, r.row().state], ["job_a", "recovering"], "not asked as a start that never happened");
}));

test("an answer being carried out is not carried out again by a pass, nor over a run made since the answer", () => world({}, async (r) => {
  const item = r.item();
  r.run("job_1", item, { endReason: "stalled" });
  await r.pass();
  r.at(T0 + 5 * HOUR);
  await r.pass();
  const [wait] = await r.engine.waits();
  let release;
  r.world.hold = new Promise((ok) => (release = ok));
  const answering = r.engine.answer({ waitId: wait.waitId, holdSeq: wait.holdSeq, choice: "retry" });
  while (!r.calls("resume").length) await new Promise(setImmediate);
  await r.pass();
  assert.equal(r.calls("resume").length, 1);
  release();
  await answering;
  r.fx.handle.run("UPDATE recovery SET state='acting'");
  r.run("job_2", item, { status: "running", at: T0 + 5 * HOUR + 2000 });
  r.restart();
  await r.pass(MIN);
  assert.equal(r.calls("resume").length, 1);
}));

test("one actor per failure: the first to claim it keeps it, and nobody may while the person is asked", () => world({}, async (r) => {
  const item = r.item();
  r.run("job_1", item, { endReason: "stalled" });
  await r.pass();
  assert.equal(r.engine.mayStart("job_1", "tracker"), true);
  assert.equal(r.engine.mayStart("job_1", "resume"), false);
  r.run("job_2", item, { at: T0 + MIN, endReason: "stalled" });
  await r.pass(MIN);
  assert.equal(r.engine.mayStart("job_2", "resume"), true, "a new failure is claimed anew");
  r.at(T0 + 6 * HOUR);
  r.restart();
  await r.pass();
  await r.pass();
  assert.equal(r.engine.mayStart("job_2", "tracker"), false);
}));

test("switched on: what failed over a day ago is history, the rest recovers quietly, and a second start changes nothing", () => world({}, async (r) => {
  r.run("job_old", r.item(), { at: T0 - 30 * HOUR, endReason: "stalled" });
  r.run("job_new", r.item(), { at: T0 - MIN, routine: "rtn_1", job: { error: GONE } });
  // the ledger recorded both while the engine was off
  r.fx.handle.run("INSERT INTO recovery(id,project_slug,root_job_id,latest_job_id,cause,state,first_failed_at) VALUES ('rec_old','orchard','job_old','job_old','stalled','recovering',?)", T0 - 30 * HOUR);
  await r.pass();
  assert.equal(r.rows().find((x) => x.id === "rec_old").settled_as, "history");
  const [wait] = await r.engine.waits();
  assert.equal(wait.quiet, true);
  r.restart();
  await r.pass(MIN);
  assert.deepEqual((await r.engine.waits()).map((w) => [w.waitId, w.quiet]), [[wait.waitId, true]]);
}));

test("killed between storing the answer and acting: the next start acts once, and a run made since the answer is not doubled", () => world({}, async (r) => {
  const item = r.item();
  r.run("job_1", item, { endReason: "stalled" });
  await r.pass();
  r.at(T0 + 5 * HOUR);
  await r.pass();
  const [wait] = await r.engine.waits();
  r.fx.handle.run("UPDATE recovery_question SET state='answered', answer=? WHERE id=?", JSON.stringify({ key: "retry", value: null, words: null, at: T0 + 5 * HOUR }), wait.waitId);
  r.fx.handle.run("UPDATE recovery SET state='acting', step='answer'");
  r.restart();
  await r.pass();
  await r.pass();
  assert.equal(r.calls("resume").length, 1);
  r.fx.handle.run("UPDATE recovery SET state='acting'");
  r.run("job_2", item, { status: "done", at: T0 + 5 * HOUR + 2000 });
  r.restart();
  await r.pass();
  assert.equal(r.calls("resume").length, 1);
}));

test("a start that no run ever shows is not made again: after ten minutes it is asked", () => world({}, async (r) => {
  r.run("job_1", r.item(), { at: T0 - 16 * MIN, endReason: "time-limit" });
  await r.pass();
  await r.pass(5 * MIN);
  assert.equal(r.row().state, "retrying");
  await r.pass(6 * MIN);
  assert.equal(r.row().state, "asking");
  assert.equal(r.calls("resume").length, 1);
}));

test("a task started again by an answer that fails the same way at once is asked again without Try again", () => world({}, async (r) => {
  const item = r.item();
  r.run("job_1", item, { endReason: "stalled" });
  await r.pass();
  r.at(T0 + 5 * HOUR);
  await r.pass();
  const [wait] = await r.engine.waits();
  await r.engine.answer({ waitId: wait.waitId, holdSeq: wait.holdSeq, choice: "retry" });
  r.run("job_2", item, { at: T0 + 5 * HOUR + MIN, endReason: "stalled" });
  await r.pass(2 * MIN);
  const [again] = await r.engine.waits();
  assert.deepEqual(again.options, ["Drop it"]);
}));

// ---- review of brief 6 ------------------------------------------------------------------------------------------------------------------
test("the deadline passing while the check for what went out runs asks nothing plain: the check's answer decides", () => world({ mayRepeat: "checking" }, async (r) => {
  r.run("job_1", r.item(), { at: T0 - 5 * HOUR, endReason: "time-limit" }); // failed over 4 h before the switch-on
  await r.pass();
  await r.pass(MIN);
  await r.pass(MIN);
  assert.deepEqual(await r.engine.waits(), [], "still checking");
  r.world.mayRepeat = "ask";
  r.world.answers.set("job_1", { effect: "some", kind: "send", done: 6, total: 10, evidence: ["6 sent"] });
  await r.pass(MIN);
  const [wait] = await r.engine.waits();
  assert.equal(wait.question, "Digest was cut off while sending. 6 of 10 went out; the other 4 may have too. Send those 4?");
  assert.equal(r.calls("resume").length, 0);
}));

const DEPLOYED = { effect: "all", kind: "deploy", done: null, total: null, evidence: ["deployed v3"] };

test("the box's own resume says what had already gone out", () => world({}, async (r) => {
  r.world.answers.set("job_1", DEPLOYED);
  r.run("job_1", r.item(), { at: T0 - 16 * MIN, endReason: "time-limit" });
  await r.pass();
  const [[, , options]] = r.calls("resume");
  assert.match(options.prompt, /interrupted before you finished/);
  assert.match(options.prompt, /already taken effect: deployed v3\. Don't repeat it\./);
}));

test("a paused routine is not started by the box, and its failure is asked, not dropped", () => world({ paused: true }, async (r) => {
  r.run("job_1", r.item(), { at: T0 - 16 * MIN, routine: "rtn_1", endReason: "time-limit" });
  await r.pass();
  const [wait] = await r.engine.waits();
  assert.equal(wait.question, "Digest didn't finish after 1 try: it ran out of time. Try again?");
  assert.equal(r.calls("runRoutine").length, 0);
}));

test("a paused routine whose folder trouble is over is not asked to be paused again", () => world({ paused: true, projectFolder: true }, async (r) => {
  r.run("job_1", r.item(), { routine: "rtn_1", job: { error: GONE } });
  await r.pass();
  const [wait] = await r.engine.waits();
  assert.equal(wait.question, "Digest didn't finish after 1 try: its folder was deleted. Try again?");
  assert.equal(r.calls("runRoutine").length, 0);
}));

test("a deleted routine's failure is closed", () => world({ gone: true }, async (r) => {
  r.run("job_1", r.item(), { at: T0 - 16 * MIN, routine: "rtn_1", endReason: "time-limit" });
  await r.pass();
  assert.equal(r.row().settled_as, "superseded");
  assert.equal(r.calls("runRoutine").length, 0);
}));

test("a start error of the box's own repeat is tried again later, then asked with every option", () => world({}, async (r) => {
  r.run("job_1", r.item(), { at: T0 - 16 * MIN, endReason: "time-limit" });
  r.world.fail.resume = "the box is busy";
  await r.pass();
  assert.deepEqual(await r.engine.waits(), []);
  assert.equal(r.view.byJob("job_1").step, "retry-at");
  await r.pass(MIN);
  assert.equal(r.view.byJob("job_1").at, T0 + 15 * MIN, "not on every pass");
  delete r.world.fail.resume;
  await r.pass(15 * MIN);
  assert.equal(r.calls("resume").length, 1);
  assert.equal(r.row().state, "retrying");
}));

test("a start error that lasts is asked when the time is up, also with Try again", () => world({ projectFolder: true }, async (r) => {
  r.run("job_1", r.item(), { job: { error: GONE } });
  r.world.fail.handOffAgain = r.world.fail.resume = "the box is busy";
  await r.pass();
  for (let i = 0; i < 20 && !(await r.engine.waits()).length; i++) await r.pass(15 * MIN);
  const [wait] = await r.engine.waits();
  assert.deepEqual(wait.options, ["Try again", "Drop it"]);
}));

test("refused once, with no further try, does not say twice", () => world({}, async (r) => {
  r.world.remedies = accountRemedies(null);
  r.run("job_1", r.item(), { job: refusedJob });
  await r.pass();
  const [wait] = await r.engine.waits();
  assert.equal(wait.question, "Claude's safeguards blocked Digest. Run it on the Ronda account?");
}));

// ---- the other rules of the state machine -----------------------------------------------------------------------------------------------
const askedAfterTime = async (r, o = {}) => {
  const item = r.item();
  r.run("job_1", item, { endReason: "stalled", ...o });
  await r.pass();
  r.at(T0 + 5 * HOUR);
  await r.pass();
  const [wait] = await r.engine.waits();
  return { item, wait };
};

test("an item that is closed or held meanwhile needs no recovery", async () => {
  for (const change of ["state_category='dropped'", "held='{}'"]) {
    await world({}, async (r) => {
      const item = r.item();
      r.run("job_1", item, { endReason: "stalled" });
      await r.pass();
      r.fx.handle.run(`UPDATE item SET ${change} WHERE id=?`, item);
      await r.pass(MIN);
      assert.equal(r.row().settled_as, "superseded", change);
    });
  }
});

test("a restart cut has ten minutes to be resumed by the box before it is asked", () => world({}, async (r) => {
  r.run("job_1", r.item(), { endReason: "stalled" });
  await r.pass();
  r.fx.handle.run("UPDATE recovery SET cause='restart'");
  await r.pass(MIN);
  assert.equal(r.row().step, "resume");
  assert.equal(r.calls("resume").length, 0);
  await r.pass(10 * MIN);
  assert.equal(r.row().state, "asking");
}));

test("the answer's choice reaches its action: another model, the rest of a send, drop, and the user's own words", async () => {
  await world({}, async (r) => {
    r.world.remedies = accountRemedies(null);
    r.run("job_1", r.item(), { job: refusedJob });
    await r.pass();
    const [wait] = await r.engine.waits();
    await r.engine.answer({ waitId: wait.waitId, holdSeq: wait.holdSeq, choice: "Use gpt-large" });
    assert.deepEqual(r.calls("resume")[0][2].model, { providerID: "openai", modelID: "gpt-large" });
  });
  await world({ mayRepeat: "ask" }, async (r) => {
    r.world.answers.set("job_1", { effect: "some", kind: "send", done: 6, total: 10, evidence: ["6 sent to a-f"] });
    r.run("job_1", r.item(), { at: T0 - 16 * MIN, endReason: "time-limit" });
    await r.pass();
    const [wait] = await r.engine.waits();
    await r.engine.answer({ waitId: wait.waitId, holdSeq: wait.holdSeq, choice: "send-rest" });
    assert.match(r.calls("resume")[0][2].prompt, /6 sent to a-f/);
  });
  await world({}, async (r) => {
    const { item, wait } = await askedAfterTime(r);
    await r.engine.answer({ waitId: wait.waitId, holdSeq: wait.holdSeq, choice: "drop" });
    assert.deepEqual(r.calls("dropItem"), [["dropItem", { itemId: item, project: "orchard" }]]);
  });
  await world({}, async (r) => {
    const { wait } = await askedAfterTime(r);
    r.did.length = 0;
    await r.engine.answer({ waitId: wait.waitId, holdSeq: wait.holdSeq, answer: "split it in two" });
    assert.match(r.calls("tellLead")[0][1].text, /split it in two/);
    assert.equal(r.calls("resume").length, 0);
  });
});

test("an outdated token is refused and a dismissal starts nothing", () => world({}, async (r) => {
  const { wait } = await askedAfterTime(r);
  r.did.length = 0;
  assert.equal((await r.engine.answer({ waitId: wait.waitId, holdSeq: wait.holdSeq + 1, choice: "retry" })).code, "STALE");
  assert.deepEqual(await r.engine.dismiss({ waitId: wait.waitId, holdSeq: wait.holdSeq }), { ok: true, route: "apply" });
  assert.equal(r.row().settled_as, "dismissed");
  await r.pass(MIN);
  assert.deepEqual([r.did.length, (await r.engine.waits()).length], [0, 0]);
}));

test("a failure waiting for a free slot becomes an ordinary queued task after four hours", () => world({}, async (r) => {
  const item = r.item();
  r.run("job_1", item, { endReason: "stalled" });
  await r.pass(); // recorded; the tracker's retry then waits for a slot
  r.fx.handle.run("INSERT INTO label(id,project_slug,name,handlers,next) VALUES ('l','orchard','build','[]','[]')");
  r.fx.handle.run("INSERT INTO dispatch(id,item_id,label_id,round,handler,state,job_id,session_id,message_id,completion_message_id,next_at) VALUES ('d1',?,'l',1,'dev','waiting','job_next','s','m','c',0)", item);
  r.fx.handle.run("INSERT INTO tracker_wait(dispatch_id,kind,reason,since,last_at) VALUES ('d1','slots','full',?,?)", T0, T0);
  await r.pass();
  assert.equal(r.row().step, "slot");
  await r.pass(5 * HOUR);
  assert.equal(r.row().settled_as, "queued");
  assert.equal(r.calls("resume").length, 0);
}));

// ---- the box killed at any step (spec §13) ---------------------------------------------------------------------------------------------
test("a restart of the box before any one pass changes nothing that is done or asked", async () => {
  async function play(killBefore) {
    let out;
    await world({}, async (r) => {
      const item = r.item();
      const routine = r.item();
      r.world.remedies = accountRemedies({ provider: "claude", seatId: "seat-a" });
      r.run("job_1", item, { job: refusedJob });
      r.run("job_9", routine, { at: T0 - 16 * MIN, routine: "rtn_1", endReason: "time-limit" });
      let n = 0;
      const pass = async (ms) => {
        if (n++ === killBefore) r.restart();
        await r.pass(ms);
      };
      for (const ms of [0, MIN, 31_000, MIN]) await pass(ms);
      r.run("job_2", item, { at: T0 + 3 * MIN + 31_000, job: refusedJob });
      r.world.remedies = accountRemedies(null);
      await pass(MIN);
      const [wait] = await r.engine.waits();
      await r.engine.answer({ waitId: wait.waitId, holdSeq: wait.holdSeq, choice: "Use the Ronda account" });
      for (const ms of [0, 31_000, MIN]) await pass(ms);
      out = {
        did: r.did.filter((d) => d[0] !== "gate").map((d) => d[0]),
        rows: r.rows().map((x) => [x.latest_job_id, x.state]),
        questions: r.fx.handle.get("SELECT COUNT(*) AS n FROM recovery_question").n,
      };
    });
    return out;
  }
  const unbroken = await play(-1);
  assert.deepEqual(unbroken.did.sort(), ["chooseAccount", "chooseAccount", "resume", "resume", "runRoutine"]);
  assert.equal(unbroken.questions, 1);
  for (let step = 0; step < 8; step++) {
    const killed = await play(step);
    killed.did.sort();
    assert.deepEqual(killed, unbroken, `killed before pass ${step}`);
  }
});

test("the time running out while a chosen account is waited for doesn't ask: the one more try is made", () => world({}, async (r) => {
  r.world.remedies = accountRemedies({ provider: "claude", seatId: "seat-a" });
  r.run("job_1", r.item(), { at: T0 - 4 * HOUR + 10_000, job: refusedJob });
  await r.pass();
  await r.pass(31_000);
  assert.deepEqual(await r.engine.waits(), []);
  assert.equal(r.calls("resume").length, 1);
}));

// ---- review 2: a question stays until what IT asks about changes --------------------------------------------------------------------------
const signedOutJob = { error: "401 revoked", failure: { status: 401, provider: "anthropic" } };
/** The one open question, and that further passes leave it (same id). */
const stays = async (r) => {
  const [first, ...more] = await r.engine.waits();
  assert.equal(more.length, 0);
  for (let i = 0; i < 4; i++) await r.pass(MIN);
  assert.deepEqual((await r.engine.waits()).map((w) => w.waitId), [first.waitId]);
  return first;
};

test("signing in doesn't take down a question about what went out", () => world({ usable: 0 }, async (r) => {
  r.world.verdicts.set("job_1|resume", "ask"); // the box's Resume found it
  r.world.answers.set("job_1", { effect: "some", kind: "send", done: 6, total: 10, evidence: ["6 sent"] });
  r.run("job_1", r.item(), { job: signedOutJob });
  await r.pass();
  const [before] = await r.engine.waits();
  assert.match(before.question, /6 of 10 went out/);
  r.world.usable = 1;
  assert.equal((await stays(r)).waitId, before.waitId);
}));

test("a paused routine is not told it is signed out once the account works", () => world({ usable: 0, paused: true }, async (r) => {
  r.run("job_1", r.item(), { routine: "rtn_1", job: signedOutJob });
  await r.pass();
  r.world.usable = 1;
  await r.pass(MIN);
  await r.pass(MIN);
  const wait = await stays(r);
  assert.equal(wait.question, "Digest didn't finish after 1 try: its sign-in had expired. Try again?");
  assert.deepEqual(wait.options, ["Try again", "Drop it"]);
}));

test("signed in after the time is up and the start refused: not told it is signed out, and asked once", () => world({ usable: 0 }, async (r) => {
  r.run("job_1", r.item(), { job: signedOutJob });
  await r.pass();
  r.world.usable = 1;
  r.world.fail.resume = "the box is busy";
  await r.pass(5 * HOUR);
  await r.pass(MIN);
  const wait = await stays(r);
  assert.equal(wait.question, "Digest didn't finish after 1 try: its sign-in had expired. Try again?");
}));

// ---- review 2: nothing is handed on or asked before what went out was looked at ------------------------------------------------------------
const SIX_OF_TEN = { effect: "some", kind: "send", done: 6, total: 10, evidence: ["6 sent"] };

test("an unknown cause: what went out is looked at before the lead or the user hears of it", () => world({ mayRepeat: "checking" }, async (r) => {
  r.run("job_1", r.item(), { routine: "rtn_1", job: { error: "provider error 500" } });
  await r.pass();
  await r.pass(MIN);
  assert.deepEqual([r.calls("tellLead").length, (await r.engine.waits()).length], [0, 0], "still checking");
  r.world.mayRepeat = "ask";
  r.world.answers.set("job_1", SIX_OF_TEN);
  await r.pass(MIN);
  await r.pass(MIN);
  const [wait] = await r.engine.waits();
  assert.equal(wait.question, "Digest was cut off while sending. 6 of 10 went out; the other 4 may have too. Send those 4?");
  assert.deepEqual(wait.options, ["Don't send them", "Send the 4"]);
  assert.equal(r.calls("tellLead").length + r.calls("runRoutine").length, 0);
}));

test("the last failed try had sent something: asked with what went out, not Try again", () => world({}, async (r) => {
  const item = r.item();
  let clock = T0;
  for (const [n, delay] of [15, 45, 120].entries()) {
    r.run(`job_${n + 1}`, item, { at: clock, endReason: "time-limit" });
    clock += delay * MIN;
    r.at(clock);
    await r.pass();
    clock += MIN;
    r.at(clock);
  }
  r.world.mayRepeat = "ask";
  r.world.answers.set("job_4", SIX_OF_TEN);
  r.run("job_4", item, { at: clock, endReason: "time-limit" });
  await r.pass();
  await r.pass(61 * MIN);
  const [wait] = await r.engine.waits();
  assert.equal(wait.question, "Digest was cut off while sending. 6 of 10 went out; the other 4 may have too. Send those 4?");
  assert.deepEqual(wait.options, ["Don't send them", "Send the 4"]);
}));

test("Try again after a check found it all went out: the resumed session is told", () => world({}, async (r) => {
  r.world.answers.set("job_1", DEPLOYED);
  r.run("job_1", r.item(), { job: { error: "provider error 500" } });
  await r.pass();
  await r.pass(61 * MIN);
  const [wait] = await r.engine.waits();
  await r.engine.answer({ waitId: wait.waitId, holdSeq: wait.holdSeq, choice: "retry" });
  const [[, , options]] = r.calls("resume");
  assert.match(options.prompt, /already taken effect: deployed v3\. Don't repeat it\./);
}));

test("the person's answer lets its work start", () => world({}, async (r) => {
  const { wait } = await askedAfterTime(r);
  assert.equal(r.engine.mayStart("job_1", "tracker"), false, "not while asking");
  let release;
  r.world.hold = new Promise((ok) => (release = ok));
  const answering = r.engine.answer({ waitId: wait.waitId, holdSeq: wait.holdSeq, choice: "retry" });
  while (!r.calls("resume").length) await new Promise(setImmediate);
  assert.equal(r.engine.mayStart("job_1", "resume"), true);
  release();
  await answering;
}));

test("the folder is back: the question about it goes and the task starts", () => world({}, async (r) => {
  r.run("job_1", r.item(), { job: { error: GONE } });
  await r.pass();
  assert.equal((await r.engine.waits()).length, 1);
  r.world.folder = true;
  await r.pass(MIN);
  assert.deepEqual(await r.engine.waits(), []);
  await r.pass(MIN);
  assert.equal(r.calls("resume").length, 1);
}));

test("a chosen fix that held for more than ten minutes is forgotten", () => world({}, async (r) => {
  const { item, wait } = await askedAfterTime(r);
  await r.engine.answer({ waitId: wait.waitId, holdSeq: wait.holdSeq, choice: "retry" });
  r.run("job_2", item, { at: T0 + 5 * HOUR + 20 * MIN, endReason: "stalled" });
  await r.pass(21 * MIN);
  assert.equal(r.row().tried, null);
}));

test("a routine waiting for a slot after its start isn't asked about", () => world({ ran: true }, async (r) => {
  r.run("job_1", r.item(), { at: T0 - 16 * MIN, routine: "rtn_1", endReason: "time-limit" });
  await r.pass();
  await r.pass(11 * MIN);
  assert.deepEqual([r.row().state, (await r.engine.waits()).length], ["retrying", 0]);
}));

// ---- what has already gone out is never left out of a message -------------------------------------------------------------------------------
/** A run whose record holds one finished send; the check reads it and says `effect`. The real gate: its verdicts are lost at a restart. */
const SENT = "sent 10 of 10 digests";
const finishedSend = (effect = "all") => ({
  realGate: {
    history: [{ content: [{ type: "tool", name: "shell", state: { status: "completed", input: { command: "python send.py" }, output: SENT } }] }],
    answer: { effect, kind: "send", done: null, total: null, evidence: [SENT], files: [] },
  },
});
const passes = async (r, ms) => { await r.pass(ms); await new Promise(setImmediate); };
/** Says what went out, or that it wasn't checked; and continue the same task before any fresh start. */
const keepsTheTask = (text) => assert.match(text, /Before any fresh start, continue the same task, or check its record \(run job_1\)/);

test("the lead is told of a send that had finished, and to continue the same task before any fresh start", () => world(finishedSend(), async (r) => {
  r.run("job_1", r.item(), { job: { error: "provider error 500" } });
  for (let i = 0; i < 3; i++) await passes(r, MIN);
  const [[, { text }]] = r.calls("tellLead");
  assert.match(text, /Known to have already gone out, don't repeat it: sent 10 of 10 digests/);
  keepsTheTask(text);
  assert.deepEqual(await r.engine.waits(), [], "the lead has its hour: the person isn't asked");
  await passes(r, MIN);
  assert.equal(r.calls("tellLead").length, 1);
}));

test("the lead gets the user's typed answer with what had gone out, and is told to continue the same task", () => world(finishedSend(), async (r) => {
  r.run("job_1", r.item(), { job: { error: "provider error 500" } });
  for (let i = 0; i < 3; i++) await passes(r, MIN);
  await passes(r, 61 * MIN);
  const [wait] = await r.engine.waits();
  r.restart();
  r.did.length = 0;
  await r.engine.answer({ waitId: wait.waitId, holdSeq: wait.holdSeq, answer: "Run it on the other box instead" });
  const [[, { text }]] = r.calls("tellLead");
  assert.match(text, /Run it on the other box instead/);
  assert.match(text, /Known to have already gone out, don't repeat it: sent 10 of 10 digests/);
  keepsTheTask(text);
}));

test("a typed answer about a failure nobody checked says it wasn't checked", () => world({ usable: 0 }, async (r) => {
  r.run("job_1", r.item(), { job: { error: "401 revoked", failure: { status: 401, provider: "anthropic" } } });
  await r.pass(); // signed out: the question starts nothing, so nothing is read
  const [wait] = await r.engine.waits();
  await r.engine.answer({ waitId: wait.waitId, holdSeq: wait.holdSeq, answer: "split it in two" });
  const [[, { text }]] = r.calls("tellLead");
  assert.match(text, /What had already gone out wasn't checked\./);
  keepsTheTask(text);
  assert.match(text, / Carry out their answer\.$/);
}));

test("a typed answer after counts were verified carries them", () => world({ mayRepeat: "ask" }, async (r) => {
  r.world.answers.set("job_1", SIX_OF_TEN);
  r.run("job_1", r.item(), { at: T0 - 16 * MIN, endReason: "time-limit" });
  await r.pass();
  const [wait] = await r.engine.waits();
  await r.engine.answer({ waitId: wait.waitId, holdSeq: wait.holdSeq, answer: "ask the list owner first" });
  const [[, { text }]] = r.calls("tellLead");
  assert.match(text, /don't repeat it: 6 sent\. 6 of 10 are confirmed; the others may have gone out too\./);
  assert.match(text, /steps that had finished weren't checked/);
}));

test("what had gone out is still said to a resumed session after a restart of the box", () => world(finishedSend(), async (r) => {
  r.run("job_1", r.item(), { job: { error: "provider error 500" } });
  for (let i = 0; i < 3; i++) await passes(r, MIN);
  await passes(r, 61 * MIN);
  const [wait] = await r.engine.waits();
  r.restart();
  await r.engine.answer({ waitId: wait.waitId, holdSeq: wait.holdSeq, choice: "retry" });
  const [[, , options]] = r.calls("resume");
  assert.match(options.prompt, /already taken effect: sent 10 of 10 digests\. Don't repeat it\./);
}));

test("a direct question looks at what went out first: nothing is asked in plain words", () => world({ mayRepeat: "checking" }, async (r) => {
  r.run("job_1", r.item(), { endReason: "stalled" });
  await r.pass();
  r.run("job_2", r.rows()[0].item_id, { status: "lost", at: T0 + MIN }); // nothing to try from: asked directly
  await r.pass(2 * MIN);
  assert.deepEqual(await r.engine.waits(), [], "still checking");
  r.world.mayRepeat = "ask";
  r.world.answers.set("job_1", SIX_OF_TEN);
  await r.pass(MIN);
  const [wait] = await r.engine.waits();
  assert.equal(wait.question, "Digest was cut off while sending. 6 of 10 went out; the other 4 may have too. Send those 4?");
}));

test("a session that can't be read counts as couldn't check after ten minutes", () => world({ unreadable: true }, async (r) => {
  r.run("job_1", r.item(), { at: T0 - 16 * MIN, endReason: "time-limit" });
  await r.pass();
  await r.pass(9 * MIN);
  assert.deepEqual(await r.engine.waits(), []);
  await r.pass(2 * MIN);
  const [wait] = await r.engine.waits();
  assert.equal(wait.question, "Digest failed, and Manta couldn't check what had already gone out. Run it again?");
  assert.equal(r.calls("resume").length + r.calls("handOffAgain").length, 0);
}));

test("a shared question that gains Try again looks at the tasks that joined unlooked at", () => world({ mayRepeat: "ask" }, async (r) => {
  r.world.answers.set("job_1", SIX_OF_TEN);
  r.run("job_1", r.item(), { routine: "rtn_1", job: { error: GONE } });
  await r.pass();
  assert.equal(r.calls("gate").length, 0, "a question that only pauses starts nothing");
  r.world.mayRepeat = "yes";
  r.world.verdicts.set("job_1|retry", "ask");
  r.run("job_2", r.item(), { at: T0 + 30_000, job: { error: GONE } });
  r.world.gateFor = { job_1: "ask" };
  for (let i = 0; i < 3; i++) await r.pass(MIN);
  const questions = (await r.engine.waits()).map((w) => w.question).sort();
  assert.deepEqual(questions, [
    "Digest was cut off while sending. 6 of 10 went out; the other 4 may have too. Send those 4?",
    "Digest didn't finish after 1 try: its folder was deleted. Try again?",
  ].sort());
}));

// ---- review of 88d97a57: what the FIRST run sent, after a fresh start (red until fixed) ------------------------------------------------------
/** job_1 has sent, and the lead was told so. From here on every session read is a new one that has done nothing. */
async function sentThenFresh(r, item) {
  r.run("job_1", item, { job: { error: "provider error 500" } });
  for (let i = 0; i < 3; i++) await passes(r, MIN);
  assert.match(r.calls("tellLead")[0][1].text, /sent 10 of 10 digests/);
  r.did.length = 0;
}
const nothingDone = (r) => { r.world.realGate = { history: [], answer: null }; r.restart(); };

test("a fresh start that fails too: the lead is still told what the first run sent", () => world(finishedSend(), async (r) => {
  const item = r.item();
  await sentThenFresh(r, item);
  nothingDone(r);
  r.run("job_2", item, { at: T0 + 5 * MIN, job: { error: "provider error 500" } });
  for (let i = 0; i < 4; i++) await passes(r, MIN);
  assert.match(r.calls("tellLead")[0][1].text, /sent 10 of 10 digests/);
}));

test("a fresh start that runs out of time: the box's own repeat says what the first run sent, or asks", () => world(finishedSend(), async (r) => {
  const item = r.item();
  await sentThenFresh(r, item);
  nothingDone(r);
  r.run("job_2", item, { at: T0 + 5 * MIN, endReason: "time-limit" });
  for (let i = 0; i < 50; i++) await passes(r, MIN);
  for (const [, , options] of r.calls("resume")) assert.match(options.prompt ?? "", /sent 10 of 10 digests/);
}));

test("the same after a typed answer, which settles the first row", () => world(finishedSend(), async (r) => {
  const item = r.item();
  await sentThenFresh(r, item);
  await passes(r, 61 * MIN);
  const [wait] = await r.engine.waits();
  await r.engine.answer({ waitId: wait.waitId, holdSeq: wait.holdSeq, answer: "go on" });
  nothingDone(r);
  r.run("job_2", item, { at: T0 + 66 * MIN, endReason: "time-limit" });
  for (let i = 0; i < 40; i++) await passes(r, MIN);
  for (const [, , options] of r.calls("resume")) assert.match(options.prompt ?? "", /sent 10 of 10 digests/);
}));

test("Try again once the run's record is cleaned up: no fresh start before the person hears what had gone out", () => world(finishedSend(), async (r) => {
  await sentThenFresh(r, r.item());
  await passes(r, 61 * MIN);
  const [wait] = await r.engine.waits();
  assert.deepEqual([wait.options[0], wait.failure.effects[0]], ["Try again", "It starts again now."]);
  r.jobs.length = 0; // the box keeps the last 50 finished records (jobRetention.mjs)
  await r.engine.answer({ waitId: wait.waitId, holdSeq: wait.holdSeq, choice: "retry" });
  assert.equal(r.calls("handOffAgain").length, 0);
}));

/** job_2 as the box records a launch that made no session. */
const neverStarted = { at: T0 + 5 * MIN, endReason: "never-started", job: { childSessionID: null, submittedAt: null, launchState: "never_started" } };
const SOME_WENT = "Digest was cut off while sending. Some may have gone out. Run it again?";

test("a fresh start that never started: the box asks instead of starting afresh again", () => world(finishedSend(), async (r) => {
  const item = r.item();
  await sentThenFresh(r, item);
  nothingDone(r);
  r.run("job_2", item, neverStarted);
  for (let i = 0; i < 60; i++) await passes(r, MIN);
  assert.equal(r.calls("handOffAgain").length + r.calls("rerunTracked").length + r.calls("resume").length, 0);
  assert.deepEqual((await r.engine.waits()).map((w) => w.question), [SOME_WENT]);
  assert.equal(await r.engine.mayRepeat({ jobId: "job_2", how: "retry" }), "ask", "the tracker's own retry is told too");
}));

test("a routine's next run is not held back by what an earlier run sent", () => world(finishedSend(), async (r) => {
  const item = r.item();
  r.run("job_1", item, { routine: "rtn_1", job: { error: "provider error 500" } });
  r.run("job_x", r.item(), { routine: "rtn_2", job: { error: "provider error 500" } });
  await r.pass();
  r.fx.handle.run("UPDATE recovery SET outside_effect=? WHERE latest_job_id='job_1'", JSON.stringify({ record: { how: "retry", effect: "all", evidence: [SENT] } }));
  nothingDone(r);
  r.run("job_2", item, { ...neverStarted, routine: "rtn_1" });
  for (let i = 0; i < 60; i++) await passes(r, MIN);
  assert.deepEqual(r.calls("runRoutine").filter(([, id]) => id === "rtn_1").length, 1);
  assert.notEqual(await r.engine.mayRepeat({ jobId: "job_2", how: "retry" }), "ask");
}));

test("a person who answers that some may have gone out, run it again, isn't asked again", () => world(finishedSend(), async (r) => {
  await sentThenFresh(r, r.item());
  await passes(r, 61 * MIN);
  const [first] = await r.engine.waits();
  r.jobs.length = 0;
  await r.engine.answer({ waitId: first.waitId, holdSeq: first.holdSeq, choice: "retry" });
  const [again] = await r.engine.waits();
  assert.equal(again.question, SOME_WENT);
  assert.deepEqual(again.options, ["Don't run it", "Run it again"]);
  await r.engine.answer({ waitId: again.waitId, holdSeq: again.holdSeq, choice: "retry" });
  assert.equal(r.calls("handOffAgain").length, 1);
  await passes(r, MIN);
  assert.deepEqual(await r.engine.waits(), []);
}));

// ---- one guard in front of every fresh start (docs/reviews/2026-12-25-fix-design-one-sure-fresh-start.md, rows of its section 2) -------------
const startsNone = (r) => assert.equal(r.calls("handOffAgain").length + r.calls("rerunTracked").length, 0, "started afresh without a word");
const freshStarts = (r) => r.calls("handOffAgain").length + r.calls("rerunTracked").length;
const settleDown = async (r, n = 40, ms = MIN) => { for (let i = 0; i < n; i++) await passes(r, ms); };
const questions = async (r) => (await r.engine.waits()).map((w) => w.question);
const CHECK_FAILED_OR_SENT = /Some may have gone out\. Run it again\?|couldn't check what had already gone out\. Run it again\?/;
const FINDS_NOTHING = {
  history: [{ content: [{ type: "tool", name: "shell", state: { status: "running", input: { command: "npm test" }, output: "tests ok, nothing sent" } }] }],
  answer: { effect: "none", kind: null, done: null, total: null, evidence: ["tests ok, nothing sent"], files: [] },
};

test("row 1: a second run whose own check finds nothing doesn't erase what the first run sent", () => world(finishedSend(), async (r) => {
  const item = r.item();
  await sentThenFresh(r, item);
  r.world.realGate = FINDS_NOTHING;
  r.restart();
  r.run("job_2", item, { at: T0 + 5 * MIN, endReason: "time-limit" });
  await settleDown(r, 50);
  const [[, , options]] = r.calls("resume");
  assert.match(options.prompt ?? "", /sent 10 of 10 digests/);
}));

test("row 1: run 1 was never read, run 2 resumes: its session is told run 1 wasn't checked", () => world({}, async (r) => {
  const item = r.item();
  r.run("job_1", item, { job: { error: "provider error 500" } });
  await r.ledger.sweep();
  r.run("job_2", item, { at: T0 + MIN, endReason: "time-limit" });
  await settleDown(r, 50);
  const [[, , options]] = r.calls("resume");
  assert.match(options.prompt ?? "", /What run job_1 sent wasn't fully checked/);
}));

test("row 2a: run 1 was never read, run 2 never started: run 1 is read before anything starts", () => world(finishedSend(), async (r) => {
  const item = r.item();
  r.run("job_1", item, { job: { error: "provider error 500" } });
  await r.ledger.sweep();
  r.run("job_2", item, { ...neverStarted, at: T0 + MIN });
  await settleDown(r, 60);
  startsNone(r);
  assert.deepEqual(await questions(r), [SOME_WENT]);
}));

test("row 2b: a run that failed while the box was off is in no row, and is still read", () => world(finishedSend(), async (r) => {
  const item = r.item();
  r.run("job_1", item, { at: T0 - 10 * MIN, job: { error: "provider error 500" } });
  r.run("job_2", item, { ...neverStarted, at: T0 - MIN });
  await settleDown(r);
  startsNone(r);
  assert.deepEqual(await questions(r), [SOME_WENT]);
}));

test("row 2c: a run the user stopped came between: the third run never starts", () => world(finishedSend(), async (r) => {
  const item = r.item();
  await sentThenFresh(r, item);
  nothingDone(r);
  r.run("job_2", item, { status: "stopped", at: T0 + 5 * MIN });
  await passes(r, MIN);
  assert.equal(r.row().settled_as, "superseded");
  r.run("job_3", item, { ...neverStarted, at: T0 + 8 * MIN });
  await settleDown(r);
  startsNone(r);
  assert.deepEqual(await questions(r), [SOME_WENT]);
}));

test("row 2c: the user stopped run 2, which had sent; run 3 never starts", () => world(finishedSend(), async (r) => {
  const item = r.item();
  r.run("job_2", item, { status: "stopped", at: T0 - 30 * MIN });
  r.run("job_3", item, { ...neverStarted, at: T0 - MIN });
  await settleDown(r);
  startsNone(r);
}));

test("row 2d: what went out is kept after the person dismissed the question", () => world(finishedSend(), async (r) => {
  const item = r.item();
  await sentThenFresh(r, item);
  await passes(r, 61 * MIN);
  const [wait] = await r.engine.waits();
  await r.engine.dismiss({ waitId: wait.waitId, holdSeq: wait.holdSeq });
  nothingDone(r);
  r.run("job_2", item, { ...neverStarted, at: T0 + 66 * MIN });
  await settleDown(r, 30);
  startsNone(r);
}));

test("row 2e: the session goes between the check and the start: no fresh start", () => world({}, async (r) => {
  r.world.answers.set("job_1", DEPLOYED);
  r.run("job_1", r.item(), { at: T0 - 16 * MIN, endReason: "time-limit" });
  let n = 0;
  Object.defineProperty(r.jobs[0], "childSessionID", { get: () => (n++ < 2 ? "ses_1" : null) });
  await r.pass();
  startsNone(r);
  assert.deepEqual(await questions(r), ["Digest was cut off while deploying. Some may have gone out. Run it again?"]);
}));

test("row 3: run 1 sent, run 2's check finds nothing, Try again: the resumed session is told", () => world(finishedSend(), async (r) => {
  const item = r.item();
  await sentThenFresh(r, item);
  r.world.realGate = FINDS_NOTHING;
  r.restart();
  r.run("job_2", item, { at: T0 + 5 * MIN, job: { error: "provider error 500" } });
  await settleDown(r, 5);
  await passes(r, 61 * MIN);
  const [wait] = await r.engine.waits();
  r.did.length = 0;
  await r.engine.answer({ waitId: wait.waitId, holdSeq: wait.holdSeq, choice: "retry" });
  assert.match(r.calls("resume")[0][2].prompt, /sent 10 of 10 digests/);
}));

/** A restart cut, asked about; then the run's record is cleaned up while its session stays readable. */
async function cutThenCleaned(r) {
  r.run("job_1", r.item(), { endReason: "stalled" });
  r.fx.handle.run("UPDATE item_run SET session_id='ses_job_1'");
  await r.pass();
  r.fx.handle.run("UPDATE recovery SET cause='restart'");
  await settleDown(r, 20);
  const [wait] = await r.engine.waits();
  r.jobs.length = 0;
  return wait;
}

test("row 4: Try again after a restart cut and a cleaned-up record: finished sends are said before a fresh start", () => world(finishedSend(), async (r) => {
  const wait = await cutThenCleaned(r);
  await r.engine.answer({ waitId: wait.waitId, holdSeq: wait.holdSeq, choice: "retry" });
  await settleDown(r, 5);
  startsNone(r);
  assert.deepEqual(await questions(r), [SOME_WENT]);
}));

test("row 4: record cleaned up, session readable, nothing sent: starts once with no second question", () => world({ realGate: { history: [], answer: null } }, async (r) => {
  const wait = await cutThenCleaned(r);
  await r.engine.answer({ waitId: wait.waitId, holdSeq: wait.holdSeq, choice: "retry" });
  await settleDown(r, 5);
  assert.equal(freshStarts(r), 1);
  assert.deepEqual(await questions(r), []);
}));

test("row 6: 'send the rest' of run 2 says what run 1 sent", () => world(finishedSend(), async (r) => {
  const item = r.item();
  await sentThenFresh(r, item);
  r.world.realGate = { history: [{ content: [{ type: "tool", name: "shell", state: { status: "running", input: { command: "python send.py" }, output: "6 of 10 sent" } }] }],
    answer: { effect: "some", kind: "send", done: 6, total: 10, evidence: ["6 of 10 sent"], files: [] } };
  r.restart();
  r.run("job_2", item, { at: T0 + 5 * MIN, endReason: "time-limit" });
  await settleDown(r, 60);
  const [wait] = await r.engine.waits();
  await r.engine.answer({ waitId: wait.waitId, holdSeq: wait.holdSeq, choice: "send-rest" });
  assert.match(r.calls("resume")[0][2].prompt, /sent 10 of 10 digests/);
}));

test("row 7: the session is gone and another account is chosen: nothing starts afresh, asked again", () => world({}, async (r) => {
  r.world.remedies = accountRemedies(null);
  r.run("job_1", r.item(), { job: refusedJob });
  await r.pass();
  const [wait] = await r.engine.waits();
  r.world.sessionGone = true;
  await r.engine.answer({ waitId: wait.waitId, holdSeq: wait.holdSeq, choice: "Use the Ronda account" });
  await r.pass(31_000);
  startsNone(r);
  assert.equal(r.calls("resume").length, 0);
  assert.equal((await r.engine.waits()).length, 1);
}));

test("row 8: a known send is not replaced by 'its session can't be read'", () => world({}, async (r) => {
  r.world.answers.set("job_1", DEPLOYED);
  r.run("job_1", r.item(), { at: T0 - 16 * MIN, endReason: "time-limit" });
  r.world.fail.resume = "the box is busy";
  await r.pass();
  r.world.unreadable = true;
  await settleDown(r);
  const [wait] = await r.engine.waits();
  r.did.length = 0;
  await r.engine.answer({ waitId: wait.waitId, holdSeq: wait.holdSeq, answer: "go on" });
  assert.match(r.calls("tellLead")[0][1].text, /deployed v3/);
}));

test("row 8: a typed answer after a later run names what the first run sent", () => world(finishedSend(), async (r) => {
  const item = r.item();
  await sentThenFresh(r, item);
  nothingDone(r);
  r.run("job_2", item, neverStarted);
  await settleDown(r, 60);
  const [wait] = await r.engine.waits();
  await r.engine.answer({ waitId: wait.waitId, holdSeq: wait.holdSeq, answer: "go on" });
  assert.match(r.calls("tellLead")[0][1].text, /sent 10 of 10 digests.*earlier run of this task did \(run job_1\)/);
}));

test("row 9: run 1 was never read, run 2 fails: the lead's message names run 1's sends", () => world({}, async (r) => {
  const item = r.item();
  r.world.answers.set("job_1", DEPLOYED);
  r.run("job_1", item, { job: { error: "provider error 500" } });
  await r.ledger.sweep();
  r.run("job_2", item, { at: T0 + MIN, job: { error: "provider error 500" } });
  await settleDown(r, 3);
  assert.match(r.calls("tellLead")[0][1].text, /deployed v3.*earlier run of this task did \(run job_1\)/);
}));

/** A real tracker dispatcher over the rig's store, its retry gated by the recovery engine as index.mjs wires it. */
async function dispatched(r) {
  const setup = { labels: [{ name: "L1", handlers: ["h1"], next: [], oneAtATime: false }], rules: [] };
  const launches = [];
  let clock = T0;
  const tracker = createTrackerEngine({
    requestStore: r.fx.store, setup: async () => setup, capabilities: async () => [{ slug: "h1", duties: ["handle L1"] }], now: () => clock,
    autoKick: false, hasSeat: async () => true, ensureTrackerSession: async () => "ses_tracker", ask: async () => ({ ok: false, code: "budget" }),
    launch: async (spec) => (launches.push(spec), { ok: true }), jobById: async () => null, projectChoices: async () => [{ slug: "orchard", name: "Orchard" }],
    mayRepeat: (a) => r.engine.mayRepeat(a), recoveryOwnsFailures: true, setTimer: () => ({ unref() {} }), clearTimer: () => {}, log: { warn: () => {} },
  });
  const you = { kind: "you", id: "user", project: "orchard" };
  const item = (await tracker.file(you, { title: "Digest", why: "because" })).item.id;
  await tracker.label(you, { item, add: ["L1"], note: "n" });
  await tracker.dispatchDue();
  const job = { id: launches[0].ids.jobId, status: "failed", endReason: "time-limit", tracker: launches[0].tracker };
  await tracker.jobEnded(job);
  r.run(job.id, item, { at: T0 - MIN, endReason: "never-started", job: { childSessionID: null, submittedAt: null } });
  await r.ledger.jobEnded(r.jobs.at(-1)); // as the box records it at the end
  return { tracker, item, launches, retry: async () => { clock += 5 * HOUR; r.fx.handle.run("UPDATE dispatch SET next_at=0 WHERE state='waiting'"); await tracker.dispatchDue(); } };
}

test("row 10: the dispatcher launches nothing when an earlier run sent, and the next pass asks once", () => world({}, async (r) => {
  const t = await dispatched(r);
  r.world.answers.set("job_0", DEPLOYED);
  r.run("job_0", t.item, { at: T0 - HOUR });
  await t.retry();
  assert.equal(t.launches.length, 1);
  await r.pass();
  await r.pass(MIN);
  assert.deepEqual(await questions(r), ["Digest was cut off while deploying. Some may have gone out. Run it again?"]);
  assert.equal(freshStarts(r), 0);
}));

test("row 10: the dispatcher launches its retry when nothing went out", () => world({}, async (r) => {
  const t = await dispatched(r);
  await t.retry();
  assert.equal(t.launches.length, 2);
}));

test("row 11: closed as queued after 4 h, then the tracker asks: the person is asked, not dropped", () => world(finishedSend(), async (r) => {
  const item = r.item();
  await sentThenFresh(r, item);
  nothingDone(r);
  r.run("job_2", item, neverStarted);
  r.fx.handle.run("INSERT INTO label(id,project_slug,name,handlers,next) VALUES ('l','orchard','build','[]','[]')");
  r.fx.handle.run("INSERT INTO dispatch(id,item_id,label_id,round,handler,state,job_id,session_id,message_id,completion_message_id,next_at) VALUES ('d1',?,'l',1,'dev','waiting','job_next','s','m','c',0)", item);
  r.fx.handle.run("INSERT INTO tracker_wait(dispatch_id,kind,reason,since,last_at) VALUES ('d1','slots','full',?,?)", T0, T0);
  await passes(r, 5 * MIN);
  await passes(r, 5 * HOUR);
  assert.equal(r.row().settled_as, "queued");
  assert.equal(await r.engine.mayRepeat({ jobId: "job_2", how: "retry" }), "ask");
  r.fx.handle.run("UPDATE dispatch SET state='ended'"); // what the dispatcher does with a refused retry
  await passes(r, MIN);
  assert.deepEqual(await questions(r), [SOME_WENT]);
}));

for (const [name, close] of [["dismissed", (r, w) => r.engine.dismiss({ waitId: w.waitId, holdSeq: w.holdSeq })], ["answered \"Don't run it\"", (r, w) => r.engine.answer({ waitId: w.waitId, holdSeq: w.holdSeq, choice: "leave" })]]) {
  test(`row 11: the tracker's waiting retry after the question was ${name}`, () => world(finishedSend(), async (r) => {
    const item = r.item();
    await sentThenFresh(r, item);
    nothingDone(r);
    r.run("job_2", item, neverStarted);
    await settleDown(r, 60);
    const [wait] = await r.engine.waits();
    await close(r, wait);
    assert.equal(await r.engine.mayRepeat({ jobId: "job_2", how: "retry" }), "ask");
  }));
}

test("row 13: signed in again after run 1 sent and run 2 never started: asks", () => world(finishedSend(), async (r) => {
  const item = r.item();
  await sentThenFresh(r, item);
  nothingDone(r);
  r.world.usable = 0;
  r.run("job_2", item, { ...neverStarted, job: { ...neverStarted.job, error: "401 revoked", failure: { status: 401, provider: "anthropic" } } });
  await passes(r, 6 * MIN);
  assert.match((await questions(r))[0], /is signed out/);
  r.world.usable = 1;
  await settleDown(r, 5);
  startsNone(r);
  assert.deepEqual(await questions(r), [SOME_WENT]);
}));

test("writers: one statement writes what was found, and each fresh start has one caller", () => {
  const src = readFileSync(new URL("./engine.mjs", import.meta.url), "utf8");
  const count = (re) => src.match(re)?.length ?? 0;
  assert.equal(count(/SET outside_effect/g), 1);
  assert.equal(count(/run\(SQL\.outside/g), 1);
  assert.equal(count(/actions\.rerunTracked\(/g), 1);
  assert.equal(count(/actions\.handOffAgain\(/g), 1);
  assert.match(src, /await freshStart\(row\);\s*if \(may !== "yes"\) return may;\s*if \(tracked\) await actions\.rerunTracked[^\n]*\n\s*else await actions\.handOffAgain/);
});

test("control: a later round whose earlier step is closed starts by itself", () => world(finishedSend(), async (r) => {
  const item = r.item();
  r.run("job_1", item, { at: T0 - 30 * MIN, job: { error: "provider error 500" } });
  r.fx.handle.run("INSERT OR IGNORE INTO label(id,project_slug,name,handlers,next) VALUES ('lab','orchard','needs build','[]','[]')");
  r.fx.handle.run("INSERT INTO item_label(item_id,label_id,round,added_at,removed_at) VALUES (?,'lab',1,1,2)", item);
  r.fx.handle.run("INSERT INTO item_event(item_id,kind,actor,data,at) VALUES (?,'work-ended','{}',?,?)", item, JSON.stringify({ label: "needs build", round: 1, jobId: "job_1" }), T0);
  r.run("job_2", item, { ...neverStarted, at: T0 });
  await settleDown(r, 20);
  assert.equal(freshStarts(r), 1);
  assert.deepEqual(await questions(r), []);
}));

test("restart: the box killed between any two passes never starts afresh or asks twice", async () => {
  const stories = {
    "row 2a": async (r, pass) => {
      const item = r.item();
      r.run("job_1", item, { job: { error: "provider error 500" } });
      await r.ledger.sweep();
      r.run("job_2", item, { ...neverStarted, at: T0 + MIN });
      for (let i = 0; i < 12; i++) await pass(10 * MIN);
    },
    "row 4": async (r, pass) => {
      r.run("job_1", r.item(), { endReason: "stalled" });
      r.fx.handle.run("UPDATE item_run SET session_id='ses_job_1'");
      await pass(0);
      r.fx.handle.run("UPDATE recovery SET cause='restart'");
      for (let i = 0; i < 3; i++) await pass(10 * MIN);
      const [wait] = await r.engine.waits();
      r.jobs.length = 0;
      await r.engine.answer({ waitId: wait.waitId, holdSeq: wait.holdSeq, choice: "retry" });
      for (let i = 0; i < 6; i++) await pass(MIN);
    },
  };
  for (const [name, story] of Object.entries(stories)) {
    for (let killBefore = 0; killBefore < 12; killBefore++) {
      await world(finishedSend(), async (r) => {
        let n = 0;
        await story(r, async (ms) => {
          if (n++ === killBefore) r.restart();
          await passes(r, ms);
          await passes(r, 0);
        });
        startsNone(r);
        const [question, ...more] = await questions(r);
        assert.equal(more.length, 0, `${name}, killed before pass ${killBefore}`);
        assert.match(question ?? "", CHECK_FAILED_OR_SENT, `${name}, killed before pass ${killBefore}`);
      });
    }
  }
});

// ---- owner review of the guard (docs/reviews/2026-12-25-owner-review-one-sure-fresh-start.md, section 4; its probes) -------------------
const offBoxJob = { place: { on: "machine", key: "job_1:1" } };
const TEN_OF_TEN = { ...finishedSend(), realGate: { ...finishedSend().realGate, answer: { ...finishedSend().realGate.answer, done: 10, total: 10 } } };

test("a run on a machine that had finished its send, cut off later: the resume is told, or it asks", () => world(TEN_OF_TEN, async (r) => {
  r.run("job_1", r.item(), { at: T0 - 16 * MIN, endReason: "time-limit", job: offBoxJob });
  await settleDown(r, 5);
  const resumed = r.calls("resume");
  if (resumed.length) return assert.match(resumed[0][2].prompt ?? "NO NOTE AT ALL", /sent 10 of 10 digests/);
  const [wait, ...more] = await r.engine.waits();
  assert.equal(more.length, 0);
  await r.engine.answer({ waitId: wait.waitId, holdSeq: wait.holdSeq, choice: "retry" });
  assert.match(r.calls("resume")[0][2].prompt, /sent 10 of 10 digests/);
}));

test("a run on a machine that sent nothing is continued by itself", () => world({ realGate: { history: [], answer: null } }, async (r) => {
  r.run("job_1", r.item(), { at: T0 - 16 * MIN, endReason: "time-limit", job: offBoxJob });
  await settleDown(r, 5);
  assert.equal(r.calls("resume").length, 1);
  assert.deepEqual(await questions(r), []);
}));

test("a run on a machine is continued only past the guard: an earlier run that sent asks first", () => world({ gateFor: { job_0: "ask", job_1: "yes" } }, async (r) => {
  const item = r.item();
  r.world.answers.set("job_0", DEPLOYED);
  r.run("job_0", item, { at: T0 - 2 * HOUR });
  r.run("job_1", item, { at: T0 - 16 * MIN, endReason: "time-limit", job: offBoxJob });
  await settleDown(r, 5);
  assert.equal(r.calls("resume").length, 0);
  assert.equal((await questions(r)).length, 1);
}));

/** The tracker's retry of `item` waits, for the step "build" that `jobId` ran. */
const waitingRetry = async (r, item, jobId = "job_1") => {
  r.fx.handle.run("INSERT INTO label(id,project_slug,name,handlers,next) VALUES ('l','orchard','build','[]','[]')");
  r.fx.handle.run("INSERT INTO dispatch(id,item_id,label_id,round,handler,state,job_id,session_id,message_id,completion_message_id,next_at) VALUES ('d1',?,'l',1,'dev','waiting','job_next','s','m','c',?)", item, T0 + 15 * MIN);
  r.fx.handle.run("INSERT INTO item_label(item_id,label_id,round,added_at) VALUES (?,'l',1,1)", item);
  r.fx.handle.run("INSERT INTO item_event(item_id,kind,actor,data,at) VALUES (?,'work-ended','{}',?,?)", item, JSON.stringify({ label: "build", round: 1, jobId, status: "failed" }), T0);
};
/** What the dispatcher does with its retry: asks until the check is over, and ends the row when refused. */
const trackerAsks = async (r, jobId = "job_1") => {
  let verdict;
  for (let i = 0; i < 4 && (verdict = await r.engine.mayRepeat({ jobId, how: "retry" })) === "checking"; i++) await new Promise((done) => setImmediate(done));
  if (verdict !== "yes") r.fx.handle.run("UPDATE dispatch SET state='ended' WHERE id='d1'");
  return verdict;
};
const toldOnce = async (r) => {
  await settleDown(r, 10, 30 * MIN);
  assert.equal((await questions(r)).length, 1, "nobody told");
};

test("an item held for a moment while the retry waits, then let go; the run had sent: the person is asked", () => world({ mayRepeat: "ask" }, async (r) => {
  r.world.answers.set("job_1", DEPLOYED);
  r.at(T0 - HOUR); await r.pass(); r.at(T0);
  const item = r.item();
  r.run("job_1", item, { at: T0 - 1000, endReason: "time-limit" });
  await waitingRetry(r, item);
  await r.pass();
  r.fx.handle.run("UPDATE item SET held='{\"reason\":\"scope\"}' WHERE id=?", item);
  await r.pass(MIN);
  assert.equal(r.row().settled_as, "superseded");
  r.fx.handle.run("UPDATE item SET held=NULL WHERE id=?", item);
  await r.pass(MIN);
  assert.equal(await trackerAsks(r), "ask");
  await toldOnce(r);
}));

for (const [name, firstPass] of [["closed as history", true], ["asked before the first pass", false]]) {
  test(`failed over a day before the switch, retry still waiting, had sent, ${name}: the person is asked`, () => world({ mayRepeat: "ask" }, async (r) => {
    r.world.answers.set("job_1", DEPLOYED);
    r.at(T0 - 31 * HOUR); await r.ledger.sweep();
    const item = r.item();
    r.run("job_1", item, { at: T0 - 30 * HOUR, endReason: "time-limit" });
    await waitingRetry(r, item);
    r.at(T0 - 29 * HOUR); await r.ledger.sweep(); r.at(T0);
    if (firstPass) await r.pass();
    assert.equal(await trackerAsks(r), "ask");
    await toldOnce(r);
  }));
}

test("no record of the failure and an earlier run sent: the tracker's retry does not start, and the person is asked", () => world({ gateFor: { job_0: "ask", job_1: "yes" } }, async (r) => {
  const item = r.item();
  r.world.answers.set("job_0", DEPLOYED);
  r.run("job_0", item, { at: T0 - 50 * HOUR });
  r.run("job_1", item, { at: T0 - 49 * HOUR, endReason: "never-started" });
  await waitingRetry(r, item);
  assert.equal(await trackerAsks(r), "ask");
  await toldOnce(r);
}));

/** job_0 had sent; the retry of job_1 is refused while another step of the item is pending. */
async function refusedBesideAnotherStep(r, kind) {
  r.world.answers.set("job_0", DEPLOYED);
  r.at(T0 - 3 * HOUR); await r.pass(); r.at(T0);
  const item = r.item();
  r.run("job_0", item, { at: T0 - 2 * HOUR, endReason: "time-limit" });
  r.run("job_1", item, { at: T0 - 1000, endReason: "never-started" });
  await waitingRetry(r, item);
  r.fx.handle.run("INSERT INTO label(id,project_slug,name,handlers,next) VALUES ('l2','orchard','review','[]','[]')");
  r.fx.handle.run("INSERT INTO dispatch(id,item_id,label_id,round,handler,state,job_id,session_id,message_id,completion_message_id,next_at) VALUES ('d2',?,'l2',1,'rev',?,'job_other','s2','m2','c2',0)", item, kind ? "waiting" : "launched");
  if (kind) r.fx.handle.run("INSERT INTO tracker_wait(dispatch_id,kind,reason,since,last_at) VALUES ('d2',?,'full',?,?)", kind, T0, T0);
  await r.pass();
}
for (const [kind, name] of [["slots", "a full box"], ["limit", "a plan limit"], [null, "a running step"]]) {
  test(`marked while another step waits behind ${name}: asked at once, not after that step`, () => world({ gateFor: { job_0: "ask", job_1: "yes" } }, async (r) => {
    await refusedBesideAnotherStep(r, kind);
    assert.equal(await trackerAsks(r), "ask");
    await r.pass(MIN);
    assert.equal((await questions(r)).length, 1, "nobody told");
    startsNone(r);
  }));
}

test("marked, box restarted, the retry of its own step still to be launched: not asked before the dispatcher has judged it", () => world({ mayRepeat: "ask" }, async (r) => {
  r.world.answers.set("job_1", DEPLOYED);
  r.at(T0 - HOUR); await r.pass(); r.at(T0);
  const item = r.item();
  r.run("job_1", item, { at: T0 - 1000, endReason: "time-limit" });
  await waitingRetry(r, item);
  await r.pass();
  assert.equal(await r.engine.mayRepeat({ jobId: "job_1", how: "retry" }), "ask"); // the dispatcher hasn't ended its row yet
  r.restart();
  r.world.verdicts.clear(); // as the real gate's are by a restart
  await r.pass(MIN);
  assert.deepEqual(await questions(r), []);
}));

test("a run on a machine whose verified counts show it all went out is settled, not run or asked", () => world(TEN_OF_TEN, async (r) => {
  r.run("job_1", r.item(), { at: T0 - 16 * MIN, endReason: "time-limit", job: { ...offBoxJob, prompt: "Send 10 digests" } });
  await settleDown(r, 5);
  assert.equal(r.row().settled_as, "already-done");
  assert.equal(r.calls("resume").length, 0);
  assert.deepEqual(await questions(r), []);
}));

test("a run on a machine that had sent is asked about at once: the lead isn't told to look into it first", () => world(finishedSend(), async (r) => {
  r.run("job_1", r.item(), { job: { ...offBoxJob, error: "provider error 500" } });
  await settleDown(r, 3);
  assert.equal(r.calls("tellLead").length, 0);
  assert.equal((await questions(r)).length, 1);
}));

// ---- a retry with no row (the newest run is stopped, lost or running, so the ledger makes none) ---------------------------------------------
for (const status of ["stopped", "lost", "running"]) {
  const retryWithNoRow = async (r) => {
    const item = r.item();
    r.run("job_1", item, { at: T0 - 10 * MIN, job: { error: "provider error 500" } });
    r.run("job_2", item, { at: T0 - MIN, status, job: { childSessionID: null, submittedAt: null } });
    let verdict = "checking";
    for (let i = 0; i < 5 && verdict === "checking"; i++) {
      verdict = await r.engine.mayRepeat({ jobId: "job_1", how: "retry" });
      await new Promise(setImmediate);
    }
    assert.deepEqual(r.rows(), [], "the ledger made no row");
    return verdict;
  };

  test(`no row, newest run ${status}: an earlier run that sent holds the retry`, () => world(finishedSend(), async (r) => {
    assert.equal(await retryWithNoRow(r), "hold");
  }));

  test(`no row, newest run ${status}: earlier runs that sent nothing let it start`, () => world({ realGate: FINDS_NOTHING }, async (r) => {
    assert.equal(await retryWithNoRow(r), "yes");
  }));
}

// ---- why a failure question is asked: `needs:context` (the design's "What led here" and "If it waits") --------------------------------------
// T0 is Fri 15 Jan 2027 08:00 UTC; the lines are worded in the box's time zone.
const inUtc = (fn) => async () => {
  const before = process.env.TZ;
  process.env.TZ = "UTC";
  try { await fn(); } finally { if (before === undefined) delete process.env.TZ; else process.env.TZ = before; }
};
const why = (r, wait) => buildContextHandlers(null, { failures: r.engine })["needs:context"]({ key: wait.contextKey });
const lines = (got) => got.text.ledHere.map((l) => `${l.at}: ${l.text}`);
const PENDING = { state: "pending", text: null, sources: [], writtenAt: null, stale: false };

test("why: routines whose folder is gone", inUtc(() => world({}, async (r) => {
  for (let i = 1; i <= 7; i++) r.run(`job_${i}`, r.item(), { routine: `rtn_${i}`, job: { error: GONE } });
  await r.pass();
  const [wait] = await r.engine.waits();
  assert.equal(wait.contextKey, `q:failure:${wait.waitId}`);
  const got = await why(r, wait);
  assert.deepEqual([got.state, got.sources, got.writtenAt, got.stale], ["written", [], null, false]);
  assert.equal(got.text.ledHere.length, 7);
  assert.deepEqual(lines(got).slice(0, 2), [
    "Fri 15 Jan 07:59: #1 Digest: Its folder had been deleted.",
    "Fri 15 Jan 07:59: #2 Digest: Its folder had been deleted. It was added to this question.",
  ]);
  assert.doesNotMatch(JSON.stringify(got), /\/srv\/|could not start/);
  assert.deepEqual(got.text.options, [{ label: "Pause the 7 routines", effect: "Nothing starts until you turn them on again in Routines.", recommended: true }]);
  assert.equal(got.text.ifItWaits, "The 7 routines don't run.");
})));

test("why: blocked twice by the provider's safeguards", inUtc(() => world({}, async (r) => {
  const item = r.item();
  r.world.remedies = accountRemedies({ provider: "claude", seatId: "seat-a" });
  r.run("job_1", item, { job: refusedJob });
  await r.pass();
  await r.pass(31_000);
  r.run("job_2", item, { at: T0 + MIN, job: refusedJob });
  r.world.remedies = accountRemedies(null);
  await r.pass(MIN);
  const [wait] = await r.engine.waits();
  const got = await why(r, wait);
  assert.deepEqual(lines(got), [
    "Fri 15 Jan 07:59: Claude's safeguards blocked it. Manta checked the steps that were cut off: nothing had gone out.",
    "Fri 15 Jan 08:00: Another try was made.",
    "Fri 15 Jan 08:01: Claude's safeguards blocked it. Manta checked the steps that were cut off: nothing had gone out.",
  ]);
  assert.deepEqual(got.text.options.map((o) => [o.label, o.recommended]), [["Use the Ronda account", true], ["Use gpt-large", false], ["Drop it", false]]);
  assert.equal(got.text.options[0].effect, "It starts again on the Ronda account.");
  assert.equal(got.text.ifItWaits, "The task doesn't run.");
})));

test("why: cut off while sending", inUtc(() => world({ mayRepeat: "ask", nextRun: T0 + 23 * HOUR }, async (r) => {
  r.world.answers.set("job_1", { effect: "some", kind: "send", done: 6, total: 10, evidence: ["sent with /srv/work/send.sh"] });
  r.run("job_1", r.item(), { at: T0 - 16 * MIN, endReason: "time-limit", routine: "rtn_1" });
  await r.pass();
  const [wait] = await r.engine.waits();
  const got = await why(r, wait);
  assert.deepEqual(lines(got), ["Fri 15 Jan 07:44: It ran out of time. Manta checked without repeating anything: 6 of 10 went out. For the other 4 there is no record either way."]);
  assert.equal(got.text.ifItWaits, "Nothing is sent. The next run starts Sat 16 Jan 07:00 as usual.");
})));

test("why: one question for two projects names both tasks", inUtc(() => world({ usable: 0 }, async (r) => {
  const signedOut = { error: "401 revoked", failure: { status: 401, provider: "anthropic" } };
  r.run("job_1", r.item(), { job: signedOut });
  r.run("job_2", r.item({ project: "envie" }), { at: T0 - 30_000, project: "envie", job: signedOut });
  await r.pass();
  const [wait, ...more] = await r.engine.waits();
  assert.equal(more.length, 0);
  assert.deepEqual(wait.failure.projects, ["orchard", "envie"]);
  const got = await why(r, wait);
  assert.deepEqual(lines(got), [
    "Fri 15 Jan 07:59: #1 Digest: Claude was signed out.",
    "Fri 15 Jan 07:59: #2 Digest: Claude was signed out. It was added to this question.",
  ]);
  assert.equal(got.text.ifItWaits, "The 2 tasks don't run.");
})));

test("why: the run records were cleaned up: what the recovery record holds is said, and no more", inUtc(() => world({}, async (r) => {
  const { wait } = await askedAfterTime(r);
  r.jobs.length = 0;
  r.fx.handle.run("DELETE FROM item_run");
  const got = await why(r, wait);
  assert.deepEqual(lines(got), ["Fri 15 Jan 07:59: It stalled."]);
  assert.equal(got.text.ifItWaits, "The task doesn't run.");
})));

test("why: a settled or unknown question, or recovery off, answers as not written", () => world({}, async (r) => {
  const { wait } = await askedAfterTime(r);
  const off = buildContextHandlers({ read: () => assert.fail("a failure key is not the context writer's") }, { failures: null })["needs:context"];
  assert.deepEqual(await off({ key: wait.contextKey }), PENDING);
  assert.deepEqual(await why(r, { contextKey: "q:failure:fq_nothing" }), PENDING);
  await r.engine.dismiss({ waitId: wait.waitId, holdSeq: wait.holdSeq });
  assert.deepEqual(await why(r, wait), PENDING);
}));

// ---- "Send the rest" for a routine: its run's own session goes on, the routine is never run again (owner review, failure question context) -----
/** A routine run (or with `routine: null` a task) that was cut off after 6 of 10 sends, and the question about it. */
async function cutRoutine(r, { routine = "rtn_1", job = {} } = {}) {
  r.world.mayRepeat = "ask";
  r.world.answers.set("job_1", SIX_OF_TEN);
  const item = r.item();
  r.run("job_1", item, { at: T0 - 16 * MIN, endReason: "time-limit", routine, job });
  await r.pass();
  const [wait] = await r.engine.waits();
  return { item, wait };
}
const sendRest = (r, wait) => r.engine.answer({ waitId: wait.waitId, holdSeq: wait.holdSeq, choice: "send-rest" });
/** The task the box continues a run with: the same session and item, no longer a routine run. */
function continued(r, item, { status = "running", at, endReason = null }) {
  r.run("job_2", item, { status, at, endReason, job: { rootJobId: "job_1", continues: "job_1", childSessionID: "ses_job_1" } });
  r.fx.handle.run("UPDATE item_run SET continues='job_1' WHERE job_id='job_2'");
}

test("a routine cut off while sending offers the rest; choosing it continues the run's own task, never the routine", () => world({}, async (r) => {
  const { wait } = await cutRoutine(r);
  assert.deepEqual(wait.options, ["Don't send them", "Send the 4"]);
  assert.deepEqual(await sendRest(r, wait), { ok: true, route: "apply" });
  await r.pass(MIN);
  const [[, job, { prompt }], ...more] = r.calls("resume");
  assert.deepEqual([job.id, more.length, r.calls("runRoutine").length], ["job_1", 0, 0]);
  assert.match(prompt, /had already gone out, don't repeat it: 6 sent\./);
}));

test("a routine whose session is gone is not offered the rest", () => world({ sessionGone: true }, async (r) => {
  assert.deepEqual((await cutRoutine(r)).wait.options, ["Don't send them"]);
}));

test("a routine whose session can't be read is not offered the rest", () => world({ unreadable: true }, async (r) => {
  await cutRoutine(r);
  await r.pass(11 * MIN);
  const [wait] = await r.engine.waits();
  assert.deepEqual(wait.options, ["Don't send them"]);
}));

test("a routine whose counts aren't known is not offered the rest, and its question doesn't wait for the session", () => world({ mayRepeat: "ask", unreadable: true }, async (r) => {
  r.world.answers.set("job_1", { effect: "some", kind: "send", done: null, total: null, evidence: ["sent"] });
  r.run("job_1", r.item(), { at: T0 - 16 * MIN, endReason: "time-limit", routine: "rtn_1" });
  await r.pass();
  assert.deepEqual((await r.engine.waits()).map((w) => w.options), [["Don't run it", "Run it again"]]);
}));

test("a routine's rest that the box won't continue is asked again without it, and the routine isn't run", () => world({ fail: { resume: "the box wouldn't continue it" } }, async (r) => {
  const { wait } = await cutRoutine(r);
  await sendRest(r, wait);
  await r.pass(MIN);
  const [again, ...more] = await r.engine.waits();
  assert.deepEqual([again.options, more.length, r.calls("runRoutine").length], [["Don't send them"], 0, 0]);
}));

test("killed right after a routine's run was continued: not continued twice, and not asked again", () => world({}, async (r) => {
  const { item, wait } = await cutRoutine(r);
  r.world.hold = new Promise(() => {}); // the box dies before it can note that the task started
  void sendRest(r, wait);
  await new Promise(setImmediate);
  continued(r, item, { at: T0 + 1000 });
  r.world.hold = undefined;
  r.restart();
  for (let i = 0; i < 20; i++) await r.pass(MIN);
  assert.deepEqual([r.calls("resume").length, r.calls("runRoutine").length, await r.engine.waits()], [1, 0, []]);
}));

test("a routine's continued task that fails with its session gone: nothing is started afresh, the person is asked", () => world({}, async (r) => {
  const { item, wait } = await cutRoutine(r);
  await sendRest(r, wait);
  r.world.gateFor = { job_2: "yes" }; // its own record shows nothing: only the routine run sent
  r.world.sessionGone = true;
  continued(r, item, { status: "failed", at: T0 + 20 * MIN, endReason: "stalled" });
  for (let i = 0; i < 60; i++) await r.pass(10 * MIN);
  assert.equal(r.calls("handOffAgain").length + r.calls("rerunTracked").length + r.calls("runRoutine").length, 0);
  assert.equal(r.calls("resume").length, 1);
  assert.deepEqual((await r.engine.waits()).map((w) => w.question), [SOME_WENT]);
}));

test("two answers at once to a routine's question: one continue", () => world({}, async (r) => {
  const { wait } = await cutRoutine(r);
  const [a, b] = await Promise.all([sendRest(r, wait), sendRest(r, wait)]);
  assert.deepEqual([a.ok, b.ok, r.calls("resume").length, r.calls("runRoutine").length], [true, false, 1, 0]);
}));

// Going on from another computer can land in a new conversation, and the saved quotes don't say who got one: "only the rest" can't be followed.
for (const [kind, routine] of [["task", null], ["routine", "rtn_1"]]) {
  test(`a ${kind} cut off on another computer is not offered the rest; asking for it in words goes to the lead with what went out`, () => world({}, async (r) => {
    const { wait } = await cutRoutine(r, { routine, job: offBoxJob });
    assert.match(wait.question, / was cut off while sending\. 6 of 10 went out; the other 4 may have too\. Send those 4\?$/);
    assert.deepEqual(wait.options, ["Don't send them"]);
    await r.engine.answer({ waitId: wait.waitId, holdSeq: wait.holdSeq, answer: "Send the 4" });
    await r.pass(MIN);
    const [[, { text }], ...more] = r.calls("tellLead");
    assert.match(text, /They answered: “Send the 4”\. Known to have already gone out, don't repeat it: 6 sent\. 6 of 10 are confirmed/);
    assert.match(text, /never repeat what did go out\. First find in the run's record exactly what was done and for whom\. If you can't tell, repeat nothing and ask the user/);
    assert.deepEqual([more.length, r.calls("resume").length, r.calls("runRoutine").length], [0, 0, 0]);
  }));

  test(`a ${kind} cut off on the box's own worker is offered the rest, and continues once`, () => world({}, async (r) => {
    const { wait } = await cutRoutine(r, { routine, job: { place: { ...offBoxJob.place, local: true } } });
    assert.deepEqual(wait.options, ["Don't send them", "Send the 4"]);
    await sendRest(r, wait);
    await r.pass(MIN);
    assert.deepEqual([r.calls("resume").length, r.calls("runRoutine").length], [1, 0]);
  }));
}

test("the earlier runs of a task are read through the item's index only", () => world({}, async (r) => {
  const reads = planOf(r.fx.handle, SQL.taskRuns).filter((step) => /^(SEARCH|SCAN) /.test(step));
  assert.equal(reads.length, 3, reads.join(" | "));
  for (const step of reads) assert.match(step, /^SEARCH \S+( EXISTS)? USING (COVERING )?INDEX item_run_item \(item_id=\?/);
}));

test("why: an earlier try with no confirmed cause only says it failed", inUtc(() => world({}, async (r) => {
  const item = r.item();
  r.run("job_1", item, { at: T0 - HOUR, job: { error: "provider error 500" } });
  await r.pass();
  r.run("job_2", item, { at: T0 - MIN, endReason: "stalled" });
  await r.pass();
  await r.pass(5 * HOUR);
  const [wait] = await r.engine.waits();
  assert.deepEqual(lines(await why(r, wait)).map((l) => l.replace(/ Manta checked.*$/, "")), ["Fri 15 Jan 07:00: It failed.", "Fri 15 Jan 07:58: Another try was made.", "Fri 15 Jan 07:59: It stalled."]);
})));

// The chat that started a task has its result and may be doing the work itself (29 questions in 3 days, 19 of them moot).
const byChat = { parentSessionID: "ses_chat", completionDelivery: "delivered" };
const quiet = (r) => [r.calls("resume").length, r.calls("tellLead").length, r.rows().filter((x) => x.state === "asking").length];

test("while the chat that started a failed task is at work, nothing is repeated or asked, past the deadline too; then recovery goes on", () => world({ atWork: true }, async (r) => {
  r.run("job_1", r.item(), { at: T0, endReason: "time-limit", job: byChat });
  for (let h = 0; h < 10; h++) await r.pass(HOUR);
  assert.deepEqual(quiet(r), [0, 0, 0]);
  assert.equal(r.world.asked, "ses_chat");
  r.world.atWork = false;
  await r.pass(MIN);
  assert.equal(r.calls("resume").length, 1);
}));

test("when it can't be told whether that chat is at work, that pass does nothing", () => world({ atWork: null }, async (r) => {
  r.run("job_1", r.item(), { at: T0, endReason: "time-limit", job: byChat });
  await r.pass(HOUR);
  assert.deepEqual(quiet(r), [0, 0, 0]);
  r.world.atWork = false;
  await r.pass(MIN);
  assert.equal(r.calls("resume").length, 1);
}));

test("another task the chat started for the same item, still running, holds recovery too", () => world({}, async (r) => {
  const item = r.item();
  r.run("job_2", item, { status: "running", at: T0 - HOUR, job: byChat });
  r.run("job_1", item, { at: T0, endReason: "time-limit", job: byChat });
  await r.pass(HOUR);
  assert.deepEqual(quiet(r), [0, 0, 0]);
}));

test("a result that hasn't reached the chat, or a task no chat started, is recovered as before", () => world({ atWork: true }, async (r) => {
  r.run("job_1", r.item(), { at: T0, endReason: "time-limit", job: { ...byChat, completionDelivery: "pending" } });
  r.run("job_2", r.item({ number: 2 }), { at: T0, endReason: "time-limit" });
  await r.pass(HOUR);
  assert.equal(r.calls("resume").length, 2);
}));
