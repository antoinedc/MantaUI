// A handed-over task cut off because opencode stopped is resumed once, by the box (failed-tasks design, brief 3): the real lost-run judge, terminal
// write, continuation, queue and `handedActions` (Resume). Only opencode, tmux and git are fakes. The transcript shapes are opencode 2.0.30's own.
import { DEFAULT_MAX_RUNNING_JOBS } from "../shared/jobLimit.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { roundWorld, handedActionsOf, failedTask, CHILD, T0 } from "./fixtures/delegateRoundWorld.mjs";
import {
  settleV2Job, stopJob, continueJob, sweepDelegateJobs, _resetLostRuns, LOST_RUN_GRACE_MS, LOST_RUN_MESSAGE, UNCERTAIN_RESEND_UNTIL_MS,
} from "./delegate.mjs";

beforeEach(() => _resetLostRuns());

const shell = (id, input, state, time = { created: T0, ran: T0, completed: T0 }) => ({ type: "tool", id, name: "shell", time, state: { input, ...state } });
/** An assistant step; `finish: "error"` (or none) is one the restart cut. */
const step = (at, content, finish = "tool-calls") => ({ type: "assistant", time: { created: T0 + at }, ...(finish ? { finish } : {}), content });
const DONE = { status: "completed", metadata: { status: "completed", exit: 0 } };
const BACKGROUNDED = (shellID) => ({ status: "completed", metadata: { status: "running", shellID } });
const ABORTED = { status: "error", error: { type: "aborted", message: "Tool execution interrupted" } };
/** How opencode 2.0.30 records a command a restart killed: these four (read off the box's own history) and "running". */
const KILLED = {
  "ended by a signal": { status: "completed", metadata: { status: "completed", signal: "SIGTERM" } },
  cancelled: { status: "error", error: { type: "unknown", message: "Command cancelled" }, metadata: { shellID: "sh_x" } },
  "shell not found": { status: "error", error: { type: "unknown", message: "Shell.NotFoundError" }, metadata: { shellID: "sh_x" } },
  aborted: ABORTED,
  "still running": { status: "running", metadata: {} },
};
const result = (shellID, at, extra = { exit: 0 }) => ({ type: "synthetic", time: { created: T0 + at }, metadata: { source: "shell", shellID, state: "completed", ...extra } });
/** The round's transcript after a restart: finished and failed commands, an old interrupted one, background commands, and a last step with a cut command. */
const HISTORY = [
  { type: "user", id: "msg_open_".padEnd(30, "0") },
  step(1, [shell("t1", { command: "echo finished" }, DONE), shell("t2", { command: "exit 3" }, { status: "completed", metadata: { status: "completed", exit: 3 } }), shell("t7", { command: "old-interrupted" }, ABORTED)]),
  step(2, [shell("t3", { command: "npm run build", background: true }, BACKGROUNDED("sh_done")), shell("t4", { command: "npm run watch-logs", background: true }, BACKGROUNDED("sh_cut"))]),
  result("sh_done", 3),
  step(4, [shell("t5", { command: "deploy --token=hunter2secret prod" }, KILLED["ended by a signal"]), shell("t8", { command: "echo ran-fine" }, DONE)]),
  step(5, [shell("t6", { command: "never-ran" }, ABORTED, { created: T0, completed: T0 })], "error"),
];
/** The commands the resume lists for a history. */
const listed = async (history, inbox) => {
  _resetLostRuns();
  const w = cutWorld();
  w.history = history;
  if (inbox) w.deps.listInbox = async () => inbox;
  await cutOff(w);
  return w.calls.send[0].text.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2));
};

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
  const actions = handedActionsOf(w);
  w.deps.autoResume = (job, facts) => (w.cuts.push(facts.cut), actions.resumeAfterRestart(job.id, facts.cut, facts.sent));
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
  assert.doesNotMatch(text, /hunter2secret|echo finished|exit 3|npm run build|never-ran|old-interrupted|ran-fine/);
  assert.match(text, /Before running a command again[\s\S]*partial output[\s\S]*sends, publishes or deploys[\s\S]*took effect/);
});

for (const [name, state] of Object.entries(KILLED)) {
  test(`a command of the last step recorded as ${name} is listed`, async () => {
    assert.deepEqual(await listed([step(1, [shell("t1", { command: "npm run e2e" }, state, { created: T0, ran: T0 })], "error")]), ["npm run e2e"]);
  });
}

test("an ordinary failure or a refused permission is not a killed command", async () => {
  assert.deepEqual(await listed([step(1, [
    shell("t1", { command: "a" }, { status: "error", error: { type: "unknown", message: "Working directory does not exist: /x" } }),
    shell("t2", { command: "b" }, { status: "error", error: { type: "permission.rejected", message: "Permission denied: shell" } }),
  ])]), []);
});

test("a background result still waiting in the inbox is not a killed command; a kill result the agent had no turn about is", async () => {
  const history = [HISTORY[0], HISTORY[2], result("sh_cut", 3, { signal: "SIGTERM" }), step(4, [], "error")];
  const inbox = [{ type: "synthetic", payload: { metadata: { source: "shell", shellID: "sh_done", state: "completed", exit: 0 } } }];
  assert.deepEqual(await listed(history, inbox), ["npm run watch-logs"]);
  assert.deepEqual(await listed(history.filter((r) => r.type !== "synthetic"), [...inbox, { type: "synthetic", payload: result("sh_cut", 3, { signal: "SIGTERM" }) }]), ["npm run watch-logs"]);
});

test("a background kill the agent already had a turn about is not listed", async () => {
  assert.deepEqual(await listed([HISTORY[0], HISTORY[2], result("sh_done", 3), result("sh_cut", 3, { signal: "SIGTERM" }), step(4, [{ type: "text", text: "noted" }], "stop")]), []);
});

test("with no killed command found, the resume says to check the last command and never that none was killed", async () => {
  const w = cutWorld();
  w.history = [step(1, [shell("t1", { command: "echo ok" }, DONE)])];
  await cutOff(w);
  const text = w.calls.send[0].text;
  assert.match(text, /found no command of yours that was killed, but it can miss one/);
  assert.match(text, /check what your last command did/i);
  assert.doesNotMatch(text, /none of your|nothing (was|is)|no command (was|is)|on record as killed/i);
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

/** The cut run's idle session, as the judge sees it again. */
const idleNow = (w) => { w.deps.listActiveIds = async () => []; w.sessions.get(CHILD).time = { updated: w.clock }; };
/** The lead sends a fix round to the finished task, and opencode stops during it. */
async function fixRoundCut(w, done) {
  Object.assign(w.job(done), { status: "done", completionDelivery: "delivered", finishedAt: w.clock });
  idleNow(w);
  const { job } = await continueJob(done, { prompt: "Fix round", sessionID: "ses_parent" }, w.deps);
  idleNow(w);
  const before = w.rounds().length;
  await cutOff(w, job.id);
  return { round: job.id, resumed: w.rounds().length - before };
}

test("a fix round asked for after a resumed one finished is resumed once when cut; its own resume cut again is not", async () => {
  const w = cutWorld();
  await cutOff(w);
  const { round, resumed } = await fixRoundCut(w, w.rounds()[0].id);
  assert.equal(resumed, 1);
  const again = w.job(w.job(round).supersededBy);
  idleNow(w);
  await cutOff(w, again.id);
  assert.equal(w.job(again.id).supersededBy, undefined);
  assert.equal(w.posted.length, 1);
});

test("a Stop that failed in an earlier round doesn't keep a later round from being resumed or end it as stopped", async () => {
  const w = cutWorld();
  const abort = w.deps.abortSession;
  w.deps.abortSession = async () => { throw new Error("timeout"); };
  await stopJob("fail0001", w.deps);
  w.deps.abortSession = abort;
  assert.equal((await fixRoundCut(w, "fail0001")).resumed, 1);
});

for (const [name, over] of [
  ["a tracker task", { tracker: { itemId: "itm_1", labelId: "l", label: "needs build", round: 1, dispatchId: "d", project: "p" } }],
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

test("a Stop pressed while opencode was down stands: the task ends stopped, the chat is told the user stopped it, nothing is resumed", async () => {
  const w = cutWorld();
  w.deps.abortSession = async () => { throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }); };
  assert.equal((await stopJob("fail0001", w.deps)).ok, false);
  await cutOff(w);
  assert.equal(w.job("fail0001").status, "stopped");
  assert.equal(w.job("fail0001").error, "stopped by user");
  assert.equal(w.rounds().length, 0);
  assert.equal(w.posted.length, 1);
  assert.match(w.posted[0].body.text, /^\[background job "[^"]*" stopped\][\s\S]*Error: stopped by user/);
  assert.doesNotMatch(w.posted[0].body.text, /cut off|continue this job/);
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
  w.jobs.push(...Array.from({ length: DEFAULT_MAX_RUNNING_JOBS }, (_, i) => failedTask({ id: `busy${i}`, childSessionID: `ses_busy${i}`, status: "running", worktree: null, branch: null })));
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
  w.jobs.push(...Array.from({ length: DEFAULT_MAX_RUNNING_JOBS }, (_, i) => failedTask({ id: `busy${i}`, childSessionID: `ses_busy${i}`, status: "running", worktree: null, branch: null })));
  await diesAfterResuming(w);
  await stopJob(w.rounds()[0].id, w.deps);
  await w.sweep();
  assert.equal(w.rounds().length, 0);
  assert.equal(w.job("fail0001").completionDelivery, "not-needed");
});

// ---- nothing that may have gone out is repeated (failed-tasks design, brief 3): the gate in front of the resume ----

test("while the check runs the cut-off round waits; once it says yes it is resumed, told what already went out", async () => {
  const w = cutWorld();
  const asked = [];
  let verdict = "checking";
  w.deps.mayRepeat = async (a) => (asked.push(a), verdict);
  w.deps.sentBy = async () => "The box checked: it all went out.";
  await cutOff(w);
  assert.deepEqual(asked[0], { jobId: "fail0001", how: "resume" });
  assert.equal(w.rounds().length, 0);
  assert.equal(w.posted.length, 0);
  assert.equal(w.job("fail0001").completionDelivery, "deferred");
  verdict = "yes";
  await w.sweep();
  assert.equal(w.rounds().length, 1);
  assert.match(w.calls.send[0].text, /The box checked: it all went out\./);
});

test("when the gate says ask, nothing is resumed and the chat is told as for any failure", async () => {
  const w = cutWorld();
  w.deps.mayRepeat = async () => "ask";
  await cutOff(w);
  await w.sweep();
  assert.equal(w.rounds().length, 0);
  assert.equal(w.calls.send.length, 0);
  assert.equal(w.posted.length, 1);
});

const ROUTINE = { routineId: "r1", runId: "run1" };

test("a cut-off routine run's task is resumed once: the round is still the run's, with a new 30 minutes", async () => {
  const w = cutWorld({ routine: ROUTINE, baseCeilingMs: 30 * 60_000, ceilingMs: 30 * 60_000 });
  w.deps.routineResumes = async () => true;
  await cutOff(w);
  const [round] = w.rounds();
  assert.deepEqual([round.routine, round.childSessionID, round.ceilingMs, round.startedAt], [ROUTINE, CHILD, 30 * 60_000, w.clock]);
  assert.equal(w.posted.length, 0);
  await cutOff(w, round.id);
  assert.equal(w.rounds().length, 1, "a second cut is not resumed");
});

test("a routine run another run stands for is not resumed", async () => {
  const w = cutWorld({ routine: ROUTINE });
  w.deps.routineResumes = async () => false;
  await cutOff(w);
  assert.equal(w.rounds().length, 0);
  assert.equal(w.calls.send.length, 0);
  assert.notEqual(w.job("fail0001").completionDelivery, "deferred");
});

test("a process the task started may still be sending: the resume says to read its log first", async () => {
  const w = cutWorld();
  w.history = [step(1, [shell("t1", { command: "nohup python3 campaign.py run > send.log 2>&1 &" }, DONE)])];
  await cutOff(w);
  assert.match(w.calls.send[0].text, /process you started may still be running: read its log before you send, publish or deploy/);
});
