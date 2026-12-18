// A background job whose agent puts a long shell command in the background (`background: true`, or ctrl+b) and ends its turn
// must not finish while that command runs: opencode wakes the session with the command's result, and the job reports from
// THAT turn (tracker #9; docs/reviews/2026-12-09-fix-design-background-shell-in-jobs.md). Every opencode / tmux / git call is a
// fake; nothing live.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  settleV2Job,
  stopJob,
  finishV2Job,
  sweepDelegateJobs,
  buildJobPrompt,
  LOST_RUN_GRACE_MS,
  _resetLostRuns,
  _resetLostShells,
} from "./delegate.mjs";
import { createJobLiveness, STALL_WINDOW_MS } from "./jobLiveness.mjs";

const T0 = 1_700_000_000_000;
const PARENT = "ses_parent";
const CHILD = "ses_child0000000000000000000000000000";
const GRACE = LOST_RUN_GRACE_MS;

beforeEach(() => {
  _resetLostRuns();
  _resetLostShells();
});

// the tool block of a shell the agent started with `background: true`
const bgBlock = (id, command = "npm test") => ({
  type: "tool",
  state: { status: "completed", input: { command, background: true }, metadata: { shellID: id, status: "running" }, time: { start: T0 } },
});
// a foreground shell the user (ctrl+b) moved to the background: no `input.background`, but the same "moved" result
const movedBlock = (id, command = "npm test") => ({
  type: "tool",
  state: { status: "completed", input: { command }, metadata: { shellID: id, status: "running" }, time: { start: T0 } },
});
// an ordinary foreground shell that ran to its end
const foregroundBlock = (id) => ({ type: "tool", state: { status: "completed", input: { command: "ls" }, metadata: { shellID: id }, time: { start: T0 } } });
const shellResult = (id, at, state = "completed") => ({ type: "synthetic", id: `msg_${id}`, time: { created: at }, metadata: { source: "shell", shellID: id, state } });
const said = (text) => [{ info: { role: "assistant" }, parts: [{ type: "text", text }] }];

function world(jobOver = {}) {
  const job = {
    id: "aaaa1111",
    name: "run-the-suite",
    prompt: "Run the suite",
    parentSessionID: PARENT,
    parentDirectory: "/repo",
    executionDirectory: "/repo",
    childSessionID: CHILD,
    tmuxSession: "proj",
    windowIndex: null,
    worktree: null,
    branch: null,
    origin: "delegate",
    actor: "user",
    correlation: null,
    status: "running",
    createdAt: T0,
    startedAt: T0,
    finishedAt: null,
    result: null,
    error: null,
    engine: "v2",
    completionOwner: "manta",
    attempt: 1,
    launchState: "running",
    submittedAt: T0,
    completionMessageId: null,
    completionDelivery: null,
    launch: { text: "Run the suite", model: null, messageId: "msg_open" },
    cleanedUp: null,
    ...jobOver,
  };
  const jobs = [job];
  const sessions = new Map([[CHILD, { id: CHILD, parentID: PARENT, directory: "/repo", time: { created: T0, updated: T0 + 10 } }]]);
  const active = new Set();
  const w = {
    jobs,
    sessions,
    active,
    now: T0 + 1000,
    assistant: [], // the child's assistant records
    synthetic: [], // the child's synthetic records
    inbox: [],
    shells: [], // what opencode lists as running: { id, status, command, sessionID }
    text: [],
    removed: [],
    calls: { synth: [], abort: [], output: [] },
    fail: { listShells: null, output: null },
    outputs: {}, // shell id -> { output, cursor }
  };
  const liveness = createJobLiveness({ now: () => w.now });
  w.liveness = liveness;
  w.deps = {
    load: async () => jobs.map((j) => structuredClone(j)),
    save: async (next) => {
      jobs.splice(0, jobs.length, ...next.map((j) => structuredClone(j)));
    },
    publish: () => {},
    now: () => w.now,
    liveness,
    readSession: async (sid) => {
      const s = sessions.get(sid);
      return s ? { state: "found", session: structuredClone(s) } : { state: "missing" };
    },
    listActiveIds: async () => [...active],
    listChildSessions: async (sid) => [...sessions.values()].filter((s) => s.parentID === sid).map((s) => structuredClone(s)),
    listPermissions: async () => [],
    listQuestions: async () => [],
    listRawTimeline: async (sid, { type } = {}) => {
      if (sid !== CHILD) return [];
      if (type === "user") return [{ type: "user", id: "msg_open" }];
      if (type === "assistant") return [{ type: "assistant", content: w.assistant }];
      if (type === "synthetic") return w.synthetic;
      return [];
    },
    listInbox: async () => w.inbox,
    listShells: async () => {
      if (w.fail.listShells) throw w.fail.listShells;
      return w.shells.map((s) => ({ ...s }));
    },
    removeShell: async ({ shellID }) => {
      w.removed.push(shellID);
      w.shells = w.shells.filter((s) => s.id !== shellID);
    },
    readShellOutput: async ({ shellID, cursor }) => {
      w.calls.output.push({ shellID, cursor });
      if (w.fail.output) throw w.fail.output;
      return w.outputs[shellID] ?? null;
    },
    listMessages: async () => w.text,
    clearProgress: async () => {},
    postSynthetic: async (sid, body) => {
      w.calls.synth.push({ sid, body });
    },
    abortSession: async (sid) => {
      w.calls.abort.push(sid);
    },
    deliver: async () => ({ delivered: true }),
    isCtoConversationSession: async () => false,
    openCommandWindows: () => [],
    listProjects: async () => [],
    killWindow: async () => {},
    replacementChain: (sid) => [sid],
    sessionExists: async () => true,
    oc: {},
  };
  w.job = () => jobs[0];
  w.settle = () => settleV2Job(jobs[0], w.deps);
  // the turn ends (the agent's own `outcome`, idle at `at`)
  w.endTurn = (at = w.now, outcome = "succeeded") => {
    const s = sessions.get(CHILD);
    s.outcome = outcome;
    s.time = { ...s.time, idle: at };
    active.delete(CHILD);
  };
  // opencode wakes the session: a turn is running
  w.wake = () => {
    active.add(CHILD);
  };
  w.runningShell = (id, command = "npm test") => w.shells.push({ id, status: "running", command, sessionID: CHILD });
  return w;
}

test("a backgrounded command keeps the job running; its result and the woken turn finish it with the LATER turn's text", async () => {
  const w = world();
  w.assistant = [bgBlock("shl_1")];
  w.runningShell("shl_1");
  w.text = said("running on the VM, I'll report");
  w.endTurn(T0 + 100);

  const first = await w.settle();
  assert.deepEqual(first, { settled: false, reason: "background-shell" });
  assert.equal(w.job().status, "running");
  assert.equal(w.calls.synth.length, 0, "no result is reported to the parent yet");

  // the command ends: opencode removes it from its list, posts the result and wakes the session
  w.shells = [];
  w.synthetic = [shellResult("shl_1", T0 + 500)];
  w.wake();
  assert.deepEqual(await w.settle(), { settled: false, reason: "active" });

  // the woken turn ends, newer than the result
  w.text = said("The suite passed: 412 tests, 0 failures.");
  w.endTurn(T0 + 600);
  const res = await w.settle();
  assert.equal(res.settled, true);
  assert.equal(w.job().status, "done");
  assert.equal(w.job().result, "The suite passed: 412 tests, 0 failures.");
  assert.equal(w.calls.synth.length, 1, "exactly one result reaches the parent");
});

test("the result is in but the session has not replied to it yet: reply-pending, not finished", async () => {
  const w = world();
  w.assistant = [bgBlock("shl_1")];
  w.synthetic = [shellResult("shl_1", T0 + 500)];
  w.endTurn(T0 + 100); // the turn that started the command ended BEFORE the result
  assert.deepEqual(await w.settle(), { settled: false, reason: "reply-pending" });
  assert.equal(w.job().status, "running");
  w.endTurn(T0 + 600);
  assert.equal((await w.settle()).settled, true);
});

test("a command the user moved to the background (ctrl+b) holds the job the same way", async () => {
  const w = world();
  w.assistant = [movedBlock("shl_1")];
  w.runningShell("shl_1");
  w.endTurn(T0 + 100);
  assert.deepEqual(await w.settle(), { settled: false, reason: "background-shell" });
  assert.equal(w.job().status, "running");
});

test("two background commands: one reported is not enough; both reported and answered finishes", async () => {
  const w = world();
  w.assistant = [bgBlock("shl_1", "npm test"), bgBlock("shl_2", "npm run build")];
  w.runningShell("shl_2", "npm run build");
  w.synthetic = [shellResult("shl_1", T0 + 300)];
  w.endTurn(T0 + 400); // the job replied to the first result, the second command still runs
  assert.deepEqual(await w.settle(), { settled: false, reason: "background-shell" });

  w.shells = [];
  w.synthetic.push(shellResult("shl_2", T0 + 800));
  assert.deepEqual(await w.settle(), { settled: false, reason: "reply-pending" }, "the reply to the second result is still owed");
  w.endTurn(T0 + 900);
  w.text = said("both done");
  assert.equal((await w.settle()).settled, true);
  assert.equal(w.job().result, "both done");
});

test("a result still queued in the session's inbox holds the job (another turn is about to run)", async () => {
  const w = world();
  w.assistant = [bgBlock("shl_1")];
  w.inbox = [{ id: "msg_q", type: "synthetic" }];
  w.endTurn(T0 + 100);
  assert.deepEqual(await w.settle(), { settled: false, reason: "background-shell" });
  w.inbox = [];
  w.synthetic = [shellResult("shl_1", T0 + 50)];
  assert.equal((await w.settle()).settled, true);
});

test("a command that ended without ever posting its result (cut off) ends the job after the grace, with a note; it never hangs", async () => {
  const w = world();
  w.assistant = [bgBlock("shl_1", "npm test --long")];
  w.text = said("started it in the background");
  w.endTurn(T0 + 100);
  // not listed, no result: first look is inside the grace
  assert.deepEqual(await w.settle(), { settled: false, reason: "background-shell" });
  w.now += GRACE - 1;
  assert.deepEqual(await w.settle(), { settled: false, reason: "background-shell" }, "not before the grace");
  w.now += 1;
  const res = await w.settle();
  assert.equal(res.settled, true);
  assert.equal(w.job().status, "done");
  assert.match(w.job().result, /started it in the background/);
  assert.match(w.job().result, /Its background command "npm test --long" was cut off before it finished\./);
});

test("a restart's `cancelled` result (it does not wake the session) ends the job after the grace with the note", async () => {
  const w = world();
  w.assistant = [bgBlock("shl_1", "make all")];
  w.synthetic = [shellResult("shl_1", T0 + 500, "cancelled")];
  w.text = said("kicked it off");
  w.endTurn(T0 + 100);
  assert.deepEqual(await w.settle(), { settled: false, reason: "background-shell" });
  w.now += GRACE;
  const res = await w.settle();
  assert.equal(res.settled, true);
  assert.match(w.job().result, /kicked it off/);
  assert.match(w.job().result, /Its background command "make all" was cut off before it finished\./);
});

test("a result that lands during the grace cancels the cut-off verdict", async () => {
  const w = world();
  w.assistant = [bgBlock("shl_1")];
  w.endTurn(T0 + 100);
  assert.equal((await w.settle()).reason, "background-shell");
  w.synthetic = [shellResult("shl_1", T0 + 200)];
  w.wake(); // opencode woke the session for the result
  assert.equal((await w.settle()).reason, "active");
  w.now += GRACE * 2;
  w.endTurn(T0 + 300);
  w.text = said("all green");
  const res = await w.settle();
  assert.equal(res.settled, true);
  assert.equal(w.job().result, "all green", "no cut-off note: the result arrived");
});

test("an unreadable shell list is 'unknown', never 'finished'", async () => {
  const w = world();
  w.assistant = [bgBlock("shl_1")];
  w.endTurn(T0 + 100);
  w.fail.listShells = new Error("opencode down");
  assert.deepEqual(await w.settle(), { settled: false, reason: "unknown" });
  assert.equal(w.job().status, "running");
});

test("no regression: a foreground shell, or no shell at all, finishes the job exactly as before (no shell list read)", async () => {
  const w = world();
  w.assistant = [foregroundBlock("shl_9")];
  w.deps.listShells = async () => {
    throw new Error("must not be read");
  };
  w.text = said("done");
  w.endTurn(T0 + 100);
  assert.equal((await w.settle()).settled, true);
  assert.equal(w.job().status, "done");
});

test("a failed turn with its command already reported is not held", async () => {
  const w = world();
  w.assistant = [bgBlock("shl_1")];
  w.synthetic = [shellResult("shl_1", T0 + 50)];
  w.endTurn(T0 + 100, "failed");
  const res = await w.settle();
  assert.equal(res.settled, true);
  assert.equal(w.job().status, "failed");
});

test("liveness: a waiting job's command is registered, so the 15-minute stall rule does not end it; reported, it is dropped", async () => {
  const w = world();
  w.liveness.ensure(w.job());
  w.liveness.applyReconstruction(w.job().id, w.liveness.get(w.job().id).generation, {});
  w.assistant = [bgBlock("shl_1")];
  w.runningShell("shl_1");
  w.endTurn(T0 + 100);
  await w.settle();
  assert.equal(w.liveness.backgroundShells(w.job().id).length, 1);
  const quiet = w.now + STALL_WINDOW_MS + 60_000;
  assert.equal(w.liveness.judgeStall(w.job().id, quiet).stalled, false);

  w.shells = [];
  w.synthetic = [shellResult("shl_1", T0 + 500)];
  w.endTurn(T0 + 600);
  assert.equal((await w.settle()).settled, true);
  assert.equal(w.liveness.backgroundShells(w.job().id).length, 0);
});

test("the sweep reads a waiting job's command output by cursor; growth counts as progress, a failed read changes nothing", async () => {
  const w = world();
  w.liveness.ensure(w.job());
  const jobId = w.job().id;
  w.liveness.applyReconstruction(jobId, w.liveness.get(jobId).generation, {});
  w.assistant = [bgBlock("shl_1")];
  w.runningShell("shl_1");
  w.endTurn(T0 + 100);
  await w.settle();

  w.outputs.shl_1 = { output: "ok 1\nok 2\n", cursor: 10, truncated: false };
  w.now += 50 * 60_000;
  await sweepDelegateJobs(w.deps);
  assert.deepEqual(w.calls.output[0], { shellID: "shl_1", cursor: 0 });
  assert.equal(w.liveness.backgroundShells(jobId)[0].cursor, 10);
  assert.equal(w.job().status, "running");

  // 59 minutes later: still inside 60 min of the last output
  w.now += 59 * 60_000;
  w.fail.output = new Error("boom");
  await sweepDelegateJobs(w.deps);
  assert.deepEqual(w.calls.output.at(-1), { shellID: "shl_1", cursor: 10 });
  assert.equal(w.job().status, "running", "a failed read is not a stall verdict");
});

test("Stop while a background command runs terminates it (only the job's own); the job is stopped", async () => {
  const w = world();
  w.assistant = [bgBlock("shl_1")];
  w.runningShell("shl_1");
  w.shells.push({ id: "shl_other", status: "running", command: "someone else's", sessionID: "ses_other" });
  w.endTurn(T0 + 100);
  const res = await stopJob(w.job().id, w.deps);
  assert.equal(res.ok, true);
  assert.equal(w.job().status, "stopped");
  assert.deepEqual(w.removed, ["shl_1"]);
});

test("a job ended by the sweep (stalled / time limit) terminates its background command too; a finished job reads no shell list", async () => {
  const w = world();
  w.runningShell("shl_1");
  const res = await finishV2Job(w.job(), "failed", "reached its time limit of 4h", w.deps, { endReason: "time-limit" });
  assert.equal(res.ok, true);
  assert.deepEqual(w.removed, ["shl_1"]);

  const done = world();
  done.deps.listShells = async () => {
    throw new Error("must not be read");
  };
  await finishV2Job(done.job(), "done", null, done.deps);
  assert.equal(done.job().status, "done");
});

test("a failure ending a command is logged, never thrown: the stop still completes", async () => {
  const w = world();
  w.runningShell("shl_1");
  w.deps.removeShell = async () => {
    throw new Error("opencode refused");
  };
  const warn = console.warn;
  const logged = [];
  console.warn = (...a) => logged.push(a.join(" "));
  try {
    assert.equal((await stopJob(w.job().id, w.deps)).ok, true);
  } finally {
    console.warn = warn;
  }
  assert.equal(w.job().status, "stopped");
  assert.ok(logged.some((l) => /ending the background command shl_1/.test(l)));
});

test("the job brief tells an agent a background command is fine, to end its turn, and not to report a result it hasn't seen", () => {
  const prompt = buildJobPrompt({ prompt: "x", worktree: "/wt", branch: "job/x", ceilingMs: 3_600_000 });
  assert.match(prompt, /Long commands: a command may run in the background\. If you start one, end your turn/);
  assert.match(prompt, /Never report a result you haven't seen\./);
  const readOnly = buildJobPrompt({ prompt: "x", worktree: null, readOnly: true });
  assert.doesNotMatch(readOnly, /Long commands/, "a read-only job runs no commands");
});
