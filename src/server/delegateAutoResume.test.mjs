// A handed-over task cut off because opencode stopped is resumed once, by the box (failed-tasks design, brief 3): the real lost-run judge, terminal
// write, continuation, queue and `handedActions` (Resume). Only opencode, tmux and git are fakes. The transcript shapes are opencode 2.0.30's own.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { roundWorld, failedTask, CHILD, T0 } from "./fixtures/delegateRoundWorld.mjs";
import {
  settleV2Job, continueJob, stopJob, sweepDelegateJobs, startSweeper, saveJobs, loadJobs, _resetLostRuns, LOST_RUN_GRACE_MS, LOST_RUN_MESSAGE, MAX_RUNNING_JOBS, UNCERTAIN_RESEND_UNTIL_MS,
} from "./delegate.mjs";
import { createHandedActions } from "./work/handedActions.mjs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

beforeEach(() => _resetLostRuns());

const shell = (id, input, state) => ({ type: "tool", id, name: "shell", time: { created: T0, ran: T0 }, state: { input, ...state } });
const DONE = { status: "completed", metadata: { status: "completed", exit: 0 } };
const BACKGROUNDED = (shellID) => ({ status: "completed", metadata: { status: "running", shellID } });
/** The round's transcript as opencode 2.0.30 leaves it after a restart: one finished, one failed and one cut command, one background command whose result arrived, one whose never did. */
const HISTORY = [
  { type: "user", id: "msg_open_".padEnd(30, "0") },
  { type: "assistant", content: [shell("t1", { command: "echo finished" }, DONE), shell("t2", { command: "exit 3" }, { status: "completed", metadata: { status: "completed", exit: 3 } })] },
  { type: "assistant", content: [shell("t3", { command: "npm run build", background: true }, BACKGROUNDED("sh_done")), shell("t4", { command: "npm run watch-logs", background: true }, BACKGROUNDED("sh_cut"))] },
  { type: "synthetic", metadata: { source: "shell", shellID: "sh_done", state: "completed", exit: 0 } },
  { type: "assistant", content: [{ type: "tool", id: "t6", name: "shell", time: { created: T0 }, state: { status: "error", input: { command: "never-ran" }, error: { type: "aborted" } } }] },
  { type: "assistant", content: [shell("t5", { command: "deploy --token=hunter2secret prod" }, { status: "error", error: { type: "aborted", message: "Tool execution interrupted" } })] },
];

/** A handed-over task running when opencode stopped: its session idle, no outcome, unchanged. `refuse` makes the sweep's judge see it. */
function cutWorld(over = {}, opts = {}) {
  const w = roundWorld({ status: "running", finishedAt: null, error: null, completionDelivery: null, completionMessageId: null, ...over }, opts);
  w.posted = [];
  w.cuts = [];
  w.clock = T0;
  w.sessions.get(CHILD).time = { updated: T0 };
  w.deps.now = () => w.clock;
  w.deps.postSynthetic = async (sid, body) => { w.posted.push({ sid, body }); };
  w.history = HISTORY;
  w.deps.listRawTimeline = async (sid, { type } = {}) => (sid === CHILD ? w.history.filter((r) => !type || r.type === type) : []);
  w.deps.redactText = async (text) => text;
  const actions = createHandedActions({
    jobOf: async (id) => w.job(id) ?? null,
    readSession: async (sid) => { const r = await w.deps.readSession(sid); return { state: r.state, directory: r.session?.directory }; },
    pathExists: (p) => w.folders.has(p),
    samePath: (a, b) => a === b,
    branchOf: async () => "job/fix-the-parser",
    continueJob: (id, input) => continueJob(id, input, w.deps),
    canRedispatch: () => false,
    redispatch: async () => assert.fail("never a new run"),
  }, { warn: () => {} });
  w.actions = actions;
  w.deps.autoResume = (job, facts) => (w.cuts.push(facts.cut), actions.resumeAfterRestart(job.id, facts.cut));
  w.rounds = () => w.jobs.filter((j) => j.continues);
  w.sweep = () => sweepDelegateJobs(w.deps, { settle: false });
  return w;
}

/** Two sweeps a grace apart: the run is judged cut off. */
async function cutOff(w, id = "fail0001") {
  await settleV2Job(w.job(id), w.deps);
  w.clock += LOST_RUN_GRACE_MS;
  await settleV2Job(w.job(id), w.deps);
}

test("a cut-off handed-over task is resumed once in the same session, branch and worktree; its failed round posts nothing", async () => {
  const w = cutWorld();
  await cutOff(w);
  const old = w.job("fail0001");
  assert.equal(old.status, "failed");
  assert.equal(old.error, LOST_RUN_MESSAGE);
  assert.equal(old.completionDelivery, "not-needed");
  assert.equal(w.rounds().length, 1);
  const [round] = w.rounds();
  assert.equal(old.supersededBy, round.id);
  assert.deepEqual([round.childSessionID, round.branch, round.worktree, round.status], [CHILD, "job/fix-the-parser", "/wt/fix-the-parser", "running"]);
  assert.equal(w.calls.send.length, 1);
  assert.equal(w.posted.length, 0, "the chat hears of the resumed round's end, not of this one");
  assert.equal(w.calls.create.length, 0, "no new session");
});

test("the resume says opencode restarted, lists the killed commands redacted, and says to check before running them again", async () => {
  const w = cutWorld();
  await cutOff(w);
  const text = w.calls.send[0].text;
  assert.match(text, /OpenCode restarted/);
  assert.match(text, /- npm run watch-logs/);
  assert.match(text, /- deploy --token=\[REDACTED\] prod/);
  assert.doesNotMatch(text, /hunter2secret|echo finished|exit 3|npm run build|never-ran/);
  assert.match(text, /Before running any of them again[\s\S]*partial output[\s\S]*sends, publishes or deploys[\s\S]*took effect/);
});

test("a background result still waiting in the inbox is not a killed command; one ended by a signal is", async () => {
  const w = cutWorld();
  w.history = HISTORY.filter((r) => r.type !== "synthetic").concat({ type: "synthetic", metadata: { source: "shell", shellID: "sh_cut", state: "completed", signal: "SIGTERM" } });
  w.deps.listInbox = async () => [{ type: "synthetic", payload: { metadata: { source: "shell", shellID: "sh_done", state: "completed", exit: 0 } } }];
  await cutOff(w);
  assert.match(w.calls.send[0].text, /- npm run watch-logs/);
  assert.doesNotMatch(w.calls.send[0].text, /npm run build/);
});

test("an unreadable history is said, and the task is still resumed", async () => {
  const w = cutWorld();
  w.deps.listInbox = async () => { throw new Error("boom"); };
  await cutOff(w);
  assert.equal(w.rounds().length, 1);
  assert.match(w.calls.send[0].text, /couldn't read which of your commands were killed/);
});

test("a second cut fails as before and tells the chat; no third round", async () => {
  const w = cutWorld();
  await cutOff(w);
  const [round] = w.rounds();
  w.deps.listActiveIds = async () => [];
  w.sessions.get(CHILD).time = { updated: w.clock };
  await cutOff(w, round.id);
  assert.equal(w.job(round.id).status, "failed");
  assert.equal(w.rounds().length, 1);
  assert.equal(w.posted.length, 1);
  assert.match(w.posted[0].body.text, /cut off/);
  assert.equal(w.job(round.id).completionDelivery, "delivered");
});

for (const [name, over] of [
  ["a tracker task", { tracker: { itemId: "itm_1", labelId: "l", label: "needs build", round: 1, dispatchId: "d", project: "p" } }],
  ["a routine run", { routine: { routineId: "r1", runId: "run1" } }],
  ["a scheduled refresh", { deliverResult: false }],
  ["the Architect", { architect: { rootJobId: "fail0001", attempt: 1, mode: "unknown" } }],
  ["a background command", { origin: "command" }],
]) {
  test(`never for ${name}`, async () => {
    const w = cutWorld(over);
    await cutOff(w);
    assert.equal(w.job("fail0001").status, "failed");
    assert.equal(w.rounds().length, 0);
    assert.equal(w.calls.send.length, 0);
    assert.equal(w.cuts.length, 0);
  });
}

test("never for a task the user tried to stop while opencode was down", async () => {
  const w = cutWorld();
  w.deps.abortSession = async () => { throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }); };
  assert.equal((await stopJob("fail0001", w.deps)).ok, false);
  await cutOff(w);
  assert.equal(w.job("fail0001").status, "failed");
  assert.equal(w.rounds().length, 0);
  assert.equal(w.posted.length, 1);
});

test("a task the user stopped or paused is never resumed", async () => {
  for (const [over, status] of [[{ stopRequested: true }, "stopped"], [{ pauseRequested: true }, "paused"]]) {
    _resetLostRuns();
    const w = cutWorld(over);
    await cutOff(w);
    assert.equal(w.job("fail0001").status, status);
    assert.equal(w.rounds().length, 0);
    assert.equal(w.calls.send.length, 0);
  }
});

test("a refused resume posts the failed result, so the chat and the buttons take over", async () => {
  const w = cutWorld();
  w.sessions.get(CHILD).directory = "/somewhere/else";
  await cutOff(w);
  assert.equal(w.rounds().length, 0);
  assert.equal(w.posted.length, 1);
  assert.equal(w.job("fail0001").completionDelivery, "delivered");
});

test("a worktree that is gone is not a refusal: the continuation puts it back", async () => {
  const w = cutWorld();
  w.folders.clear();
  w.deps.gitRun = async (args) => { if (args.includes("add")) w.folders.add("/wt/fix-the-parser"); return { stdout: "" }; };
  await cutOff(w);
  assert.equal(w.rounds().length, 1);
  assert.equal(w.posted.length, 0);
});

test("a resume that could not be decided is tried again by the sweep, and given up after 30 minutes", async () => {
  for (const late of [false, true]) {
    _resetLostRuns();
    const w = cutWorld();
    const list = w.deps.listActiveIds;
    let down = false;
    w.deps.listActiveIds = async () => { if (down) throw new Error("down"); return list(); };
    const resume = w.deps.autoResume;
    w.deps.autoResume = async (...a) => { down = true; try { return await resume(...a); } finally { down = false; } };
    await cutOff(w);
    assert.equal(w.job("fail0001").completionDelivery, "deferred");
    assert.equal(w.posted.length, 0);
    if (late) w.clock += UNCERTAIN_RESEND_UNTIL_MS;
    else w.deps.autoResume = resume;
    await w.sweep();
    assert.equal(w.rounds().length, late ? 0 : 1);
    assert.equal(w.posted.length, late ? 1 : 0);
  }
});

test("a box restart between the end and the resume: the sweep resumes exactly once", async () => {
  const w = cutWorld();
  const resume = w.deps.autoResume;
  // the box dies right after the terminal write: the resume never gets going
  w.deps.autoResume = () => new Promise(() => {});
  await settleV2Job(w.job("fail0001"), w.deps);
  w.clock += LOST_RUN_GRACE_MS;
  void settleV2Job(w.job("fail0001"), w.deps);
  while (w.job("fail0001").status !== "failed") await new Promise((r) => setImmediate(r));
  assert.equal(w.job("fail0001").completionDelivery, "deferred");
  assert.equal(w.job("fail0001").autoResumedFrom, "fail0001");
  _resetLostRuns(); // (what the box keeps in memory is gone)
  w.deps.autoResume = resume;
  await w.sweep();
  await w.sweep();
  assert.equal(w.rounds().length, 1);
  assert.equal(w.calls.send.length, 1);
  assert.equal(w.posted.length, 0);
});

test("a full box queues the resume; a queued resume the user cancels stays cancelled and leaves the failure", async () => {
  const w = cutWorld();
  w.jobs.push(...Array.from({ length: MAX_RUNNING_JOBS }, (_, i) => failedTask({ id: `busy${i}`, childSessionID: `ses_busy${i}`, status: "running", worktree: null, branch: null })));
  await cutOff(w);
  const [queued] = w.rounds();
  assert.equal(queued.status, "queued");
  assert.equal(w.posted.length, 0);
  assert.deepEqual(await stopJob(queued.id, w.deps), { ok: true, queued: true });
  await w.sweep();
  assert.equal(w.rounds().length, 0);
  assert.equal(w.job("fail0001").status, "failed");
  assert.equal(w.job("fail0001").supersededBy, undefined);
  assert.equal(w.calls.send.length, 0);
});

/** The box dies once the resume is under way: the continuation is made, the old round is left `deferred`. */
async function diesAfterResuming(w) {
  const resume = w.deps.autoResume;
  let made = false;
  w.deps.autoResume = async (...a) => { await resume(...a); made = true; return new Promise(() => {}); };
  await settleV2Job(w.job("fail0001"), w.deps);
  w.clock += LOST_RUN_GRACE_MS;
  void settleV2Job(w.job("fail0001"), w.deps);
  while (!made) await new Promise((r) => setImmediate(r));
  _resetLostRuns();
  w.deps.autoResume = resume;
}

test("a box restart after the continuation was made: no second one", async () => {
  const w = cutWorld();
  await diesAfterResuming(w);
  await w.sweep();
  assert.equal(w.rounds().length, 1);
  assert.equal(w.calls.send.length, 1);
  assert.equal(w.job("fail0001").completionDelivery, "not-needed");
  assert.equal(w.posted.length, 0);
});

test("a queued resume cancelled right after a box restart stays cancelled", async () => {
  const w = cutWorld();
  w.jobs.push(...Array.from({ length: MAX_RUNNING_JOBS }, (_, i) => failedTask({ id: `busy${i}`, childSessionID: `ses_busy${i}`, status: "running", worktree: null, branch: null })));
  await diesAfterResuming(w);
  await stopJob(w.rounds()[0].id, w.deps);
  await w.sweep();
  assert.equal(w.rounds().length, 0);
  assert.equal(w.job("fail0001").completionDelivery, "not-needed");
});

test("a box whose Resume is not connected yet leaves a cut-off round waiting", async () => {
  const w = cutWorld();
  const resume = w.deps.autoResume;
  w.deps.autoResume = () => new Promise(() => {});
  await settleV2Job(w.job("fail0001"), w.deps);
  w.clock += LOST_RUN_GRACE_MS;
  void settleV2Job(w.job("fail0001"), w.deps);
  while (w.job("fail0001").status !== "failed") await new Promise((r) => setImmediate(r));
  _resetLostRuns();
  w.deps.autoResume = undefined;
  w.clock += UNCERTAIN_RESEND_UNTIL_MS; // however late the Resume is connected
  await w.sweep();
  assert.equal(w.job("fail0001").completionDelivery, "deferred");
  assert.equal(w.posted.length, 0);
  w.deps.autoResume = resume;
  await w.sweep();
  assert.equal(w.rounds().length, 1);
});

test("a Resume connected after the sweeper started (as the box does at boot) still resumes what the sweeper finds cut off", async (t) => {
  const w = cutWorld();
  const dir = await mkdtemp(join(tmpdir(), "auto-resume-"));
  const storePath = join(dir, "jobs.json");
  await saveJobs(w.jobs, storePath);
  const resume = w.deps.autoResume;
  const deps = { ...w.deps, storePath, autoResume: undefined };
  const sweeper = startSweeper(deps, { intervalMs: 60_000, settleIntervalMs: 20 });
  t.after(async () => { sweeper.stop(); await rm(dir, { recursive: true, force: true }); });
  let asked = 0;
  deps.autoResume = async (job, facts) => { asked += 1; w.jobs.splice(0, w.jobs.length, ...(await loadJobs(storePath))); return resume(job, facts); };
  await new Promise((r) => setTimeout(r, 100)); // first sight of the idle run
  w.clock += LOST_RUN_GRACE_MS;
  for (let i = 0; i < 100 && !asked; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(asked, 1);
});
