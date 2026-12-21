// "Resume" on a failed task a conversation handed over (`work/handedActions.mjs`) runs the engine's own follow-up round (`continueJob`): the same record's session, branch and worktree, nothing made
// new, the prompt a message to the agent's own session. This is that, end to end over the real engine with every opencode / tmux / git call a fake over one in-memory world.
import { test } from "node:test";
import assert from "node:assert/strict";
import { jobStoreFakes, listProjectsFake, windowFakes, timelineFakes, worldMaps } from "./fixtures/delegateWorldFakes.mjs";
import { continueJob } from "./delegate.mjs";
import { createHandedActions, resumePrompt } from "./work/handedActions.mjs";

const T0 = 1_700_000_000_000;
const PARENT = "ses_parent";
const REPO = "/repo";
const CHILD = "ses_failed_child".padEnd(36, "0");

/** A handed-over task whose run was cut off: failed after it started, its worktree kept. */
const failedTask = (over = {}) => ({
  id: "fail0001", name: "fix-the-parser", title: "Fix the parser", prompt: "Fix the parser", parentSessionID: PARENT, parentDirectory: REPO, childSessionID: CHILD,
  origin: "delegate", status: "failed", createdAt: T0 - 5000, startedAt: T0 - 5000, finishedAt: T0 - 500, error: "the run was cut off — opencode stopped before it finished", endReason: null,
  engine: "v2", completionOwner: "manta", attempt: 1, launchState: "running", submittedAt: T0 - 5000, completionMessageId: "msg_done_".padEnd(30, "0"), completionDelivery: "delivered",
  launch: { text: "Fix the parser", model: null, messageId: "msg_open_".padEnd(30, "0") },
  agent: "agent-dev", isolation: "worktree", requestedBy: "manta", worktree: "/wt/fix-the-parser", branch: "job/fix-the-parser", executionDirectory: "/wt/fix-the-parser",
  tmuxSession: "proj", windowIndex: null, cleanedUp: false, ...over,
});

function world(over = {}) {
  const jobs = [failedTask(over)];
  const calls = { create: [], send: [], window: [], addWorktree: [], stamp: [], kill: [] };
  const { sessions, active, inboxes, timelines, windows } = worldMaps({ parent: PARENT, repo: REPO });
  sessions.set(CHILD, { id: CHILD, parentID: PARENT, directory: "/wt/fix-the-parser", agent: "build" });
  const state = { now: T0 };
  const folders = new Set(["/wt/fix-the-parser"]);
  const deps = {
    getWindowOption: async () => "job", sleep: async () => {}, ...jobStoreFakes({ jobs, state }),
    listProjects: listProjectsFake({ windows, cwd: REPO }),
    newWindow: async (i) => { calls.window.push(i); windows.push({ index: 7, opencodeSessionId: i.existingSessionId, paneCurrentPath: i.cwd }); return { sessionId: i.existingSessionId, windowIndex: 7 }; },
    ...windowFakes({ calls, windows }),
    gitAddWorktree: async ({ name }) => (calls.addWorktree.push(name), { path: `/wt/${name}`, branch: `job/${name}` }),
    gitRemoveWorktree: async () => ({ removed: true }),
    gitRun: async () => ({ stdout: "" }),
    pathExists: async (p) => folders.has(p),
    readSession: async (sid) => { const s = sessions.get(sid); return s ? { state: "found", session: structuredClone(s) } : { state: "missing" }; },
    listActiveIds: async () => [...active],
    listChildSessions: async () => [],
    ...timelineFakes({ timelines, inboxes }),
    createChildSession: async (input) => (calls.create.push(input), { id: input.id }),
    sendChildPrompt: async (input) => { calls.send.push(input); timelines.set(input.sessionId, [{ type: "user", id: input.messageID }]); active.add(input.sessionId); },
    postSynthetic: async () => {}, listMessages: async () => [], clearProgress: async () => {}, openCommandWindows: () => [], abortSession: async () => {}, sessionExists: async () => true, oc: {},
  };
  return { deps, jobs, calls, sessions, folders, job: (id) => jobs.find((j) => j.id === id) };
}

/** The box's handed-over actions over this world's real `continueJob`. */
const actionsOf = (w) => createHandedActions({
  jobOf: async (id) => w.job(id) ?? null,
  sessionState: async (sid) => (await w.deps.readSession(sid)).state,
  pathExists: (p) => w.folders.has(p),
  continueJob: (id, input) => continueJob(id, input, w.deps),
  canRedispatch: () => false,
  redispatch: async () => assert.fail("Resume never starts a new run"),
}, { warn: () => {} });

test("Resume continues the failed job: a new round in the SAME session, branch and worktree; no session, worktree or branch is made, and the prompt says it was interrupted", async () => {
  const w = world();
  const before = w.job("fail0001");
  assert.deepEqual(await actionsOf(w).resume("fail0001"), { queued: false });
  const round = w.jobs.find((j) => j.id !== "fail0001");
  assert.equal(round.continues, "fail0001");
  assert.deepEqual([round.childSessionID, round.branch, round.worktree], [before.childSessionID, "job/fix-the-parser", "/wt/fix-the-parser"], "the same session, branch and worktree");
  assert.equal(round.attempt, 2);
  assert.equal(round.status, "running");
  assert.equal(w.job("fail0001").supersededBy, round.id, "the task is listed once, by its newest round");
  assert.equal(w.calls.create.length, 0, "no new session");
  assert.equal(w.calls.addWorktree.length, 0, "no new worktree or branch");
  assert.equal(w.calls.send.length, 1);
  assert.equal(w.calls.send[0].sessionId, CHILD, "the message goes into the job's own session");
  assert.match(w.calls.send[0].text, /interrupted before you finished/);
  assert.match(w.calls.send[0].text, /the run was cut off/);
  assert.match(w.calls.send[0].text, /pick up where you left off/i);
  assert.equal(resumePrompt(before).includes("the run was cut off"), true);
  assert.equal(round.requestedBy, "manta", "its result comes back to the chat that handed it over");
});

test("Resume is refused, and nothing is sent, when the job's session or worktree is gone or the run never started", async () => {
  for (const [name, change, sentence] of [
    ["session gone", (w) => w.sessions.delete(CHILD), /session is gone/],
    ["worktree gone", (w) => w.folders.clear(), /working folder is gone/],
  ]) {
    const w = world();
    change(w);
    await assert.rejects(actionsOf(w).resume("fail0001"), (e) => sentence.test(e.message) && e.rpcStatus === 409, name);
    assert.equal(w.calls.send.length, 0, name);
    assert.equal(w.jobs.length, 1, name);
  }
  const never = world({ launchState: "never_started", endReason: "never-started", submittedAt: null });
  await assert.rejects(actionsOf(never).resume("fail0001"), /never started/);
  assert.equal(never.calls.send.length, 0);
});

test("a round already started is not started twice: the second Resume finds the task superseded and sends nothing more", async () => {
  const w = world();
  const actions = actionsOf(w);
  await actions.resume("fail0001");
  await assert.rejects(actions.resume("fail0001"), /newer run|still working|busy/i);
  assert.equal(w.calls.send.length, 1);
});
