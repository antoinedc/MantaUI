// A launch a chat asked for that finds the box full is QUEUED, not refused (spec docs/reviews/2026-12-14-slots-queue-needs-you-topics.md §C / Brief C):
//  - the record is `queued` (no child, worktree or window, no slot) and the tool answer carries its place in line;
//  - a slot freeing starts the oldest one through the ordinary launch, with the ids it was given, and its result goes to the asking chat once;
//  - the same brief asked again is the same record; stopping one removes it and posts nothing;
//  - it survives a restart, waits on the budget, fails after 24 h with one result, and a request-bound one keeps its reservation;
//  - the tracker may hold at most 8 slots and never takes a slot a queued chat task waits for.
// Every opencode / tmux / git call is a fake over one in-memory world; nothing live.
import { roundWorld } from "./fixtures/delegateRoundWorld.mjs";
import { DEFAULT_MAX_RUNNING_JOBS } from "../shared/jobLimit.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { jobStoreFakes, listProjectsFake, windowFakes, sayAndFinish, sinkFakes, worldMaps, quietReadFakes } from "./fixtures/delegateWorldFakes.mjs";
import { forgeLaunch, startJob, startCommandJob, startQueued, reconcileV2Jobs, retryPendingDeliveries, continueJob, resumeJob, startSweeper, sweepDelegateJobs, deleteJob, loadJobs, saveJobs, stopJob, stopOwnedJob, createDelegateEngine, listJobs, CAP_ERROR, QUEUE_MAX_WAIT_MS, queuePositionOf, countsTowardCap } from "./delegate.mjs";
import { takesBoxSlot } from "../shared/jobLimit.mjs";
import { createRequestStore } from "./requests/store.mjs";
import { createRequestDelivery } from "./requests/delivery.mjs";
import { MODES } from "../shared/autonomyShared.mjs";
import { policyKey, normalizePolicy } from "./autonomy.mjs";
import { readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { maxRunningJobs, trackerMaxRunning } from "./jobLimit.mjs";
import * as local from "./local.mjs";
import { statePath } from "../shared/paths.mjs";
import { delegateStopResponse } from "./delegateRoute.mjs";
import { waitingWords, ordinal } from "../shared/jobQueue.mjs";
import { causeOf } from "../shared/failureCause.mjs";

/** The tracker's share of a box that sets no limit. */
const TRACKER_SHARE = DEFAULT_MAX_RUNNING_JOBS - 2;
const T0 = 1_700_000_000_000;
const PARENT = "ses_parent";
const OTHER = "ses_other";
const REPO = "/repo";

const until = async (pred, ms = 3000) => {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error("condition not reached in time");
    await new Promise((r) => setTimeout(r, 2));
  }
};
const raw = (type, sid) => ({ type, data: { sessionID: sid } });

/** `running` jobs of other chats already hold slots (`tracker` ones are the tracker's). */
function runningJob(n, over = {}) {
  return {
    id: `run${String(n).padStart(5, "0")}`.slice(0, 8),
    name: `running-${n}`,
    prompt: "work",
    parentSessionID: OTHER,
    parentDirectory: REPO,
    childSessionID: `ses_run${n}`.padEnd(36, "0"),
    origin: "delegate",
    status: "running",
    createdAt: T0 - 1000,
    startedAt: T0 - 1000,
    finishedAt: null,
    engine: "v2",
    completionOwner: "manta",
    attempt: 1,
    launchState: "running",
    submittedAt: T0 - 1000,
    completionMessageId: `msg_run${n}`.padEnd(30, "0"),
    completionDelivery: null,
    launch: { text: "work", model: null, messageId: `msg_open${n}`.padEnd(30, "0") },
    ...over,
  };
}

function world({ running = 0, tracker = 0, requestDelivery = null, extra = {} } = {}) {
  const jobs = [
    ...Array.from({ length: running }, (_, i) => runningJob(i)),
    ...Array.from({ length: tracker }, (_, i) => runningJob(100 + i, { tracker: { itemId: "itm_1", labelId: "lbl_1", label: "needs review", round: 1, dispatchId: `dsp_${i}`, project: "p" } })),
  ];
  const calls = { create: [], move: [], send: [], window: [], synth: [], abort: [], addWorktree: [], stamp: [], kill: [], del: [], gate: [] };
  const { sessions, active, inboxes, timelines, messages, windows } = worldMaps({ parent: PARENT, repo: REPO });
  for (const j of jobs) {
    // the seeded jobs are really going: their sessions are busy, so a settle pass leaves them running
    sessions.set(j.childSessionID, { id: j.childSessionID, parentID: OTHER, directory: REPO, agent: "build" });
    active.add(j.childSessionID);
  }
  const state = { now: T0, nextWindow: 5, git: true };
  const published = [];
  const deps = {
    configGet: async () => ({ defaultModel: { providerID: "anthropic", modelID: "claude-haiku-4-5" } }),
    getWindowOption: async () => "job",
    sleep: async () => {},
    ...jobStoreFakes({ jobs, state }),
    publish: (e) => published.push(e),
    listProjects: listProjectsFake({ windows, cwd: REPO }),
    ...windowFakes({ calls, windows, state }),
    gitAddWorktree: async ({ name }) => (calls.addWorktree.push(name), { path: `/wt/${name}`, branch: `job/${name}` }),
    gitRemoveWorktree: async () => ({ removed: true }),
    gitRun: async (args) => {
      if (args.includes("rev-parse")) return { stdout: "abc123\n" };
      if (args.includes("diff")) return { stdout: "a.txt\n" };
      return { stdout: "" };
    },
    ...quietReadFakes({ sessions, active, timelines, inboxes }),
    createChildSession: async (input) => {
      calls.create.push(input);
      sessions.set(input.id, { id: input.id, parentID: input.parentID, directory: REPO, agent: input.agent });
      return { id: input.id };
    },
    moveSession: async (sid, directory) => {
      calls.move.push({ sid, directory });
      const s = sessions.get(sid);
      s.directory = directory;
      s.outcome = "succeeded";
      s.time = { ...(s.time ?? {}), idle: state.now };
    },
    sendChildPrompt: async (input) => {
      calls.send.push(input);
      timelines.set(input.sessionId, [{ type: "user", id: input.messageID }]);
      active.add(input.sessionId);
      delete sessions.get(input.sessionId)?.outcome;
    },
    deleteSession: async (sid) => {
      calls.del.push(sid);
      sessions.delete(sid);
    },
    ...sinkFakes({ calls, messages }),
    sessionExists: async () => true,
    oc: {},
    ...(requestDelivery ? { requestDelivery } : {}),
    ...extra,
  };
  return {
    deps,
    calls,
    jobs,
    sessions,
    state,
    published,
    windows,
    job: (id) => jobs.find((j) => j.id === id),
    ...sayAndFinish({ messages, sessions, active, state }),
  };
}

/** What `agent_handoff` passes the engine for a plain (non-specialist) task: a chat's launch, queued when the box is full. */
const chatInput = (extra = {}) => ({ model: { providerID: "anthropic", modelID: "claude-haiku-4-5" }, 
  prompt: "Fix the parser\n\n---\nproject notes",
  taskBrief: "Fix the parser",
  name: "fix the parser",
  title: "Fix the parser",
  parentSessionID: PARENT,
  parentDirectory: REPO,
  agent: "agent-dev",
  isolation: "worktree",
  requestedBy: "manta",
  queueIfFull: true,
  ...extra,
});
const noLaunch = (w) => {
  assert.equal(w.calls.create.length, 0, "no child session was created");
  assert.equal(w.calls.addWorktree.length, 0, "no worktree was made");
  assert.equal(w.calls.window.length, 0, "no window was made");
  assert.equal(w.calls.send.length, 0, "nothing was sent");
};

test("the 11th handoff is queued at position 1: a record with its ids, and nothing made", async () => {
  const w = world({ running: DEFAULT_MAX_RUNNING_JOBS });
  const res = await startJob(chatInput(), w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.queued, true);
  assert.equal(res.position, 1);
  const rec = w.job(res.job.id);
  assert.equal(rec.status, "queued");
  assert.equal(typeof rec.queuedAt, "number");
  assert.match(rec.childSessionID, /^ses_/, "the ids are minted at registration");
  assert.match(rec.completionMessageId, /^msg_/);
  assert.match(rec.launch.messageId, /^msg_/);
  assert.equal(rec.parentSessionID, PARENT, "its result is owed to the asking chat");
  noLaunch(w);
  assert.equal(w.jobs.filter((j) => j.status === "running").length, DEFAULT_MAX_RUNNING_JOBS, "a queued record holds no slot");
  assert.equal("queued" in res.job, false, "the stored input stays on the box");
});

test("a queued task whose chat was replaced starts in the replacement's workspace, and its result is still the asking chat's", async () => {
  const w = world({ running: DEFAULT_MAX_RUNNING_JOBS });
  const queued = (await startJob(chatInput(), w.deps)).job;
  // the chat handed off: its successor has the window now, in a workspace that is not the folder's
  w.deps.listProjects = async () => [
    { tmuxSession: "folder", defaultCwd: REPO, windows: [] },
    { tmuxSession: "successor", defaultCwd: "/elsewhere", windows: [{ index: 3, opencodeSessionId: "ses_successor", paneCurrentPath: "/elsewhere" }] },
  ];
  w.deps.replacementChain = (sid) => (sid === PARENT ? [PARENT, "ses_successor"] : [sid]);
  w.jobs[0].status = "done";
  assert.equal(await startQueued(w.deps), 1);
  assert.equal(w.job(queued.id).status, "running");
  assert.equal(w.job(queued.id).tmuxSession, "successor");
  assert.equal(w.job(queued.id).parentSessionID, PARENT);
});

test("run item: a queued launch is bound while it waits and again when it starts, under the same id", async () => {
  const bound = [];
  const w = world({ running: DEFAULT_MAX_RUNNING_JOBS, extra: { bindRun: async (job, ctx) => (bound.push([job.id, job.status, ctx.named]), { item: { id: "itm_1", number: 3, project: "p", how: "named" } }) } });
  const named = { item: "#3", project: "p" };
  const id = (await startJob(chatInput({ itemRef: named }), w.deps)).job.id;
  assert.deepEqual(bound, [[id, "queued", named]]);
  assert.equal(w.job(id).item.number, 3, "the waiting record already has its item");
  await stopJob(w.jobs[0].id, w.deps);
  await until(() => bound.length === 2);
  assert.deepEqual(bound.slice(1), [[id, "running", named]], "the stored launch still names its item when it starts");
});

test("without queueIfFull a full box still refuses with the cap error (the tracker, the inbox, the forge)", async () => {
  const w = world({ running: DEFAULT_MAX_RUNNING_JOBS });
  const res = await startJob(chatInput({ queueIfFull: undefined }), w.deps);
  assert.deepEqual([res.ok, res.error], [false, CAP_ERROR]);
  assert.equal(w.jobs.some((j) => j.status === "queued"), false);
});

test("the 10th job's end starts the queued one with the same ids, and its result reaches the asking chat once", async () => {
  const w = world({ running: DEFAULT_MAX_RUNNING_JOBS });
  const queued = (await startJob(chatInput(), w.deps)).job;
  noLaunch(w);

  await stopJob(w.jobs[0].id, w.deps); // a slot frees: the stop's terminal write starts the queue
  await until(() => w.calls.send.length === 1); // (the record is running from the moment the start claims the slot; the launch follows)

  const started = w.job(queued.id);
  assert.equal(started.id, queued.id);
  assert.equal(started.childSessionID, queued.childSessionID, "the same ids");
  assert.equal(started.completionMessageId, queued.completionMessageId);
  assert.equal(started.launch.messageId, queued.launch.messageId);
  assert.equal(w.calls.create.length, 1);
  assert.equal(w.calls.create[0].id, queued.childSessionID);
  assert.equal(w.calls.send[0].messageID, queued.launch.messageId);
  assert.equal(w.calls.addWorktree.length, 1, "it gets a worktree like an immediate launch");
  assert.match(w.calls.send[0].text, /Fix the parser/);
  assert.equal(w.jobs.filter((j) => j.status === "running").length, DEFAULT_MAX_RUNNING_JOBS, "it took the slot that freed");

  // its end: exactly one result, to the chat that asked, under the id minted when it was queued
  const engine = createDelegateEngine(w.deps);
  w.say(queued.childSessionID, "I fixed the parser.");
  w.finish(queued.childSessionID, "succeeded", T0 + 10);
  await engine.observeRaw(raw("session.execution.succeeded", queued.childSessionID));
  assert.equal(w.job(queued.id).status, "done");
  const toChat = w.calls.synth.filter((s) => s.sid === PARENT);
  assert.equal(toChat.length, 1);
  assert.equal(toChat[0].body.id, queued.completionMessageId);
  assert.match(toChat[0].body.text, /I fixed the parser/);
});

test("work is started oldest first, across projects, one slot at a time", async () => {
  const w = world({ running: DEFAULT_MAX_RUNNING_JOBS });
  const first = (await startJob(chatInput(), w.deps)).job;
  w.state.now += 1000;
  const second = (await startJob(chatInput({ taskBrief: "Other work", prompt: "Other work", name: "other", title: "Other", model: { providerID: "anthropic", modelID: "claude-haiku-4-5" }, parentSessionID: PARENT, parentDirectory: "/elsewhere" }), w.deps)).job;
  assert.equal(queuePositionOf(w.jobs, first.id), 1);
  assert.equal(queuePositionOf(w.jobs, second.id), 2);
  await stopJob(w.jobs[0].id, w.deps);
  await until(() => w.job(first.id)?.status === "running");
  assert.equal(w.job(second.id).status, "queued", "one slot freed, one task started");
  await stopJob(w.jobs[1].id, w.deps);
  await until(() => w.job(second.id)?.status === "running");
});

test("the same brief asked again by the same chat is the same record, with its place in line", async () => {
  const w = world({ running: DEFAULT_MAX_RUNNING_JOBS });
  const one = await startJob(chatInput(), w.deps);
  const again = await startJob(chatInput({ prompt: "Fix the parser\n\n---\nproject notes (a retry prompt)" }), w.deps);
  assert.equal(again.ok, true);
  assert.equal(again.queued, true);
  assert.equal(again.job.id, one.job.id, "the same job");
  assert.equal(again.position, 1);
  assert.equal(w.jobs.filter((j) => j.status === "queued").length, 1, "never queued twice");
  // another chat's identical brief is its own task: its result goes to its own chat
  const other = await startJob(chatInput({ model: { providerID: "anthropic", modelID: "claude-haiku-4-5" }, parentSessionID: "ses_third" }), w.deps);
  assert.notEqual(other.job.id, one.job.id);
  assert.equal(other.position, 2);
});

test("a writer's handoff asked again while it waits is not asked of the user again: no second approval card", async () => {
  const w = world({ running: DEFAULT_MAX_RUNNING_JOBS });
  const engine = createDelegateEngine(w.deps);
  const ask = () => engine.startJobWithApproval({ ...chatInput(), tools: [{ permission: "bash", pattern: "**" }], trustMode: false });
  const first = ask(); // waits on the user's decision
  await until(() => engine.listPendingApprovals(PARENT).length === 1);
  engine.approve(engine.listPendingApprovals(PARENT)[0].id);
  const queued = await first;
  assert.equal(queued.queued, true);
  const again = await ask();
  assert.deepEqual([again.ok, again.queued, again.duplicate, again.job.id, again.position], [true, true, true, queued.job.id, 1]);
  assert.equal(engine.listPendingApprovals(PARENT).length, 0, "no card for work that is already waiting");
  assert.equal("queued" in again.job, false);
});

test("the same brief for two projects is two queued tasks; for one project it is one", async () => {
  const w = world({ running: DEFAULT_MAX_RUNNING_JOBS });
  const a = (await startJob(chatInput({ projectKey: "proj-a", parentDirectory: "/repo-a" }), w.deps)).job;
  const b = (await startJob(chatInput({ projectKey: "proj-b", parentDirectory: "/repo-b" }), w.deps)).job;
  assert.notEqual(a.id, b.id, "another project is another task, not the first one's record");
  assert.equal(w.jobs.filter((j) => j.status === "queued").length, 2);
  assert.equal(queuePositionOf(w.jobs, b.id), 2);
  assert.equal((await startJob(chatInput({ projectKey: "proj-a", parentDirectory: "/repo-a" }), w.deps)).job.id, a.id, "the same project asked again is the record it has");
  // an agent starting a task from its own conversation names its project as `project`, not `projectKey`; the folders differ too
  const c = (await startJob(chatInput({ project: { slug: "proj-c", name: "C" }, parentDirectory: "/repo-c" }), w.deps)).job;
  const d = (await startJob(chatInput({ project: { slug: "proj-d", name: "D" }, parentDirectory: "/repo-d" }), w.deps)).job;
  assert.notEqual(c.id, d.id);
  // the same resolved project in two folders is one project; without one, the folder tells them apart
  assert.notEqual((await startJob(chatInput({ parentDirectory: "/repo-e" }), w.deps)).job.id, (await startJob(chatInput({ parentDirectory: "/repo-f" }), w.deps)).job.id);
});

test("stopping a queued job removes it and posts nothing; a second stop is refused", async () => {
  const w = world({ running: DEFAULT_MAX_RUNNING_JOBS });
  const queued = (await startJob(chatInput(), w.deps)).job;
  const res = await stopOwnedJob(queued.id, { sessionID: PARENT }, w.deps);
  assert.deepEqual(res, { ok: true, queued: true });
  assert.equal(w.job(queued.id), undefined, "the record is gone");
  assert.equal(w.calls.synth.length, 0, "it never started, so no result is owed");
  assert.equal(w.calls.abort.length, 0);
  assert.equal((await stopOwnedJob(queued.id, { sessionID: PARENT }, w.deps)).ok, false);
  // another chat can't take it away
  const mine = (await startJob(chatInput({ taskBrief: "Second", prompt: "Second", name: "second" }), w.deps)).job;
  assert.equal((await stopOwnedJob(mine.id, { sessionID: "ses_stranger" }, w.deps)).ok, false);
  assert.equal(w.job(mine.id).status, "queued");
  // and a slot that frees afterwards starts nothing of it
  await stopJob(w.jobs[0].id, w.deps);
  await until(() => w.job(mine.id)?.status === "running");
  assert.equal(w.job(mine.id).status, "running", "the other queued task takes it, the stopped one does not come back");
  assert.equal(w.calls.create.every((c) => c.id !== queued.childSessionID), true);
});

test("a queued task whose chat is gone is taken away by the sweep, and a delete removes it too; neither posts anything", async () => {
  const w = world({ running: DEFAULT_MAX_RUNNING_JOBS });
  const orphan = (await startJob(chatInput(), w.deps)).job;
  const other = (await startJob(chatInput({ model: { providerID: "anthropic", modelID: "claude-haiku-4-5" }, parentSessionID: "ses_alive", taskBrief: "Second", prompt: "Second", name: "second" }), w.deps)).job;
  w.deps.sessionExists = async (sid) => sid !== PARENT;
  await sweepDelegateJobs(w.deps);
  assert.equal(w.job(orphan.id), undefined, "nobody is left to report to");
  assert.equal(w.job(other.id).status, "queued");
  assert.deepEqual(await deleteJob(other.id, w.deps), { ok: true });
  assert.equal(w.job(other.id), undefined);
  assert.equal(w.calls.synth.length, 0);
  noLaunch(w);
});

// ---- a follow-up round of a finished task (continueJob) ----

const finishedTask = (over = {}) => ({
  ...runningJob(200),
  id: "old00001",
  parentSessionID: PARENT,
  status: "done",
  finishedAt: T0 - 500,
  result: "Round one.",
  completionDelivery: "delivered",
  cleanedUp: true,
  agent: "agent-dev",
  isolation: "worktree",
  requestedBy: "manta",
  worktree: "/wt/old",
  branch: "job/old",
  executionDirectory: "/wt/old",
  tmuxSession: "proj",
  windowIndex: null,
  launch: { text: "Round one", model: null, messageId: "msg_round_one" },
  childSessionID: "ses_old_child".padEnd(36, "0"),
  ...over,
});
const withFinishedTask = (extra = {}) => {
  const w = world({ running: DEFAULT_MAX_RUNNING_JOBS, extra: { pathExists: async () => true, ...extra } });
  const old = finishedTask();
  w.jobs.push(old);
  w.sessions.set(old.childSessionID, { id: old.childSessionID, parentID: PARENT, directory: "/wt/old", agent: "build" });
  return { w, old };
};
const round = (extra = {}) => ({ prompt: "Fix round: also cover retries.", sessionID: PARENT, name: "fix round", title: "Fix round", requestedBy: "manta", allowPr: false, queueIfFull: true, ...extra });

test("a continuation at the cap is queued as the next round of the same task; it starts in order on the same session and branch, and delivers one result", async () => {
  const { w, old } = withFinishedTask();
  const res = await continueJob(old.id, round(), w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.queued, true);
  assert.equal(res.position, 1);
  const waiting = w.job(res.job.id);
  assert.equal(waiting.status, "queued");
  assert.equal(waiting.continues, old.id);
  assert.equal(waiting.childSessionID, old.childSessionID, "the task's own session");
  assert.equal(waiting.branch, "job/old");
  assert.equal(waiting.attempt, 2, "a new round");
  assert.equal(w.job(old.id).supersededBy, waiting.id, "the task is listed once, by its newest round");
  assert.equal("queued" in res.job, false);
  noLaunch(w);

  // another queued launch is older or newer by its place in line: this one is next after the older work
  await stopJob(w.jobs[0].id, w.deps);
  await until(() => w.calls.send.length === 1);
  assert.equal(w.calls.send[0].sessionId, old.childSessionID);
  assert.equal(w.calls.send[0].messageID, waiting.launch.messageId);
  assert.match(w.calls.send[0].text, /Fix round: also cover retries/);
  assert.equal(w.calls.create.length, 0, "no new session: it is a round of the same task");
  const running = w.job(waiting.id);
  assert.equal(running.status, "running");
  assert.equal(running.queuedAt, undefined);
  assert.equal(running.queued, undefined);

  const engine = createDelegateEngine(w.deps);
  w.say(old.childSessionID, "Round two done.");
  w.finish(old.childSessionID, "succeeded", T0 + 10);
  await engine.observeRaw(raw("session.execution.succeeded", old.childSessionID));
  assert.equal(w.job(waiting.id).status, "done");
  assert.equal(w.calls.synth.filter((x) => x.sid === PARENT).length, 1, "exactly one result, to the chat that asked");
  assert.match(w.calls.synth.find((x) => x.sid === PARENT).body.text, /Round two done/);
});

test("a queued continuation waits behind older queued work, and asking for the same round again is the record it has", async () => {
  const { w, old } = withFinishedTask();
  const first = (await startJob(chatInput(), w.deps)).job;
  const res = await continueJob(old.id, round(), w.deps);
  assert.equal(res.position, 2, "behind the older queued launch");
  const again = await continueJob(old.id, round(), w.deps);
  assert.deepEqual([again.ok, again.queued, again.duplicate, again.job.id, again.position], [true, true, true, res.job.id, 2]);
  assert.equal(w.jobs.filter((j) => j.status === "queued").length, 2);
  await stopJob(w.jobs[0].id, w.deps);
  await until(() => w.calls.create.length === 1);
  assert.equal(w.job(first.id).status, "running", "the older one took the slot");
  assert.equal(w.job(res.job.id).status, "queued");
});

test("a continuation without queueIfFull is still refused at the cap; stopping a queued round gives the task's last round back and posts nothing", async () => {
  const { w, old } = withFinishedTask();
  assert.deepEqual((({ ok, error }) => ({ ok, error }))(await continueJob(old.id, round({ queueIfFull: undefined }), w.deps)), { ok: false, error: CAP_ERROR });
  const res = await continueJob(old.id, round(), w.deps);
  assert.equal(w.job(old.id).supersededBy, res.job.id);
  assert.deepEqual(await stopOwnedJob(res.job.id, { sessionID: PARENT }, w.deps), { ok: true, queued: true });
  assert.equal(w.job(res.job.id), undefined);
  assert.equal(w.job(old.id).supersededBy, undefined, "the task is listed by its last round again");
  assert.equal(w.calls.synth.length, 0);
});

test("a queued continuation that can't start ends failed with the reason and one result; the task's last round stays its predecessor", async () => {
  const { w, old } = withFinishedTask();
  const res = await continueJob(old.id, round(), w.deps);
  w.sessions.delete(old.childSessionID); // the task's session is gone by the time its turn comes
  w.jobs[0].status = "done";
  await startQueued(w.deps);
  const ended = w.job(res.job.id);
  assert.equal(ended.status, "failed");
  assert.match(ended.error, /no session to continue/);
  assert.equal(w.job(old.id).supersededBy, res.job.id);
  assert.equal(w.calls.synth.filter((x) => x.sid === PARENT && x.body.id === ended.completionMessageId).length, 1);
});

test("a refused task whose queued follow-up never starts reads never-started, not refused", async () => {
  const { w, old } = withFinishedTask();
  Object.assign(w.job(old.id), { status: "failed", error: "blocked", failure: { type: "provider.content-filter", provider: "acme" } });
  const res = await continueJob(old.id, round(), w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  w.sessions.delete(old.childSessionID);
  w.jobs[0].status = "done";
  await startQueued(w.deps);
  const ended = w.job(res.job.id);
  assert.equal(causeOf({ error: ended.error, endReason: ended.endReason, failure: ended.failure }).code, "never-started");
});

for (const [check, read, silent] of [
  ["whether the task's session is busy", "listActiveIds", async () => { throw new Error("The operation was aborted due to timeout"); }],
  ["the task's session", "readSession", async () => ({ state: "unknown" })],
]) {
  test(`a queued continuation whose start gets no answer about ${check} keeps its place, and starts on a later pass`, async () => {
    const { w, old } = withFinishedTask();
    const res = await continueJob(old.id, round(), w.deps);
    const behind = (await startJob(chatInput(), w.deps)).job;
    const answering = w.deps[read];
    w.deps[read] = silent;
    w.jobs[0].status = "done"; // one slot
    await startQueued(w.deps);
    assert.equal(w.job(res.job.id).status, "queued");
    assert.equal(w.job(old.id).supersededBy, res.job.id);
    assert.equal(w.calls.synth.length, 0, "the chat hears nothing");
    assert.equal(w.job(behind.id).status, "running", "work that doesn't need that answer isn't held up");

    w.deps[read] = answering;
    w.jobs[1].status = "done";
    await startQueued(w.deps);
    assert.equal(w.job(res.job.id).status, "running");
    assert.deepEqual(w.calls.send.map((c) => c.messageID).filter((id) => id === w.job(res.job.id).launch.messageId).length, 1, "sent once");
    assert.equal(w.job(res.job.id).startUnanswered, undefined);
  });
}

test("a queued continuation that never gets that answer ends at the 24 h limit, saying what couldn't be checked", async () => {
  const { w, old } = withFinishedTask();
  const res = await continueJob(old.id, round(), w.deps);
  w.deps.listActiveIds = async () => { throw new Error("timeout"); };
  w.jobs[0].status = "done";
  await startQueued(w.deps);
  assert.equal(w.job(res.job.id).status, "queued");
  w.state.now += QUEUE_MAX_WAIT_MS + 1;
  await startQueued(w.deps);
  const ended = w.job(res.job.id);
  assert.equal(ended.status, "failed");
  assert.match(ended.error, /couldn't check whether the job's session is busy/);
  assert.equal(w.calls.synth.filter((x) => x.sid === PARENT && x.body.id === ended.completionMessageId).length, 1);
});

test("a queued continuation whose task's earlier round was pruned while it waited ends failed once with one result (it does not sit in the queue)", async () => {
  const { w, old } = withFinishedTask();
  const res = await continueJob(old.id, round(), w.deps);
  w.jobs.splice(w.jobs.findIndex((j) => j.id === old.id), 1); // retention took the predecessor
  w.jobs[0].status = "done";
  await startQueued(w.deps);
  const ended = w.job(res.job.id);
  assert.equal(ended.status, "failed");
  assert.match(ended.error, /earlier round is no longer kept/);
  assert.equal(w.calls.synth.filter((x) => x.sid === PARENT && x.body.id === ended.completionMessageId).length, 1);
  await startQueued(w.deps);
  assert.equal(w.calls.synth.filter((x) => x.sid === PARENT).length, 1, "told once");
  noLaunch(w);
});

test("a queued round whose send is refused is undone and ends failed with one result; its task's last round stays superseded by it", async () => {
  const { w, old } = withFinishedTask();
  const res = await continueJob(old.id, round(), w.deps);
  w.deps.sendChildPrompt = async () => { throw Object.assign(new Error("opencode 400"), { status: 400 }); }; // a definite refusal undoes the round and takes its record back
  w.jobs[0].status = "done";
  await startQueued(w.deps);
  const ended = w.job(res.job.id);
  assert.equal(ended.status, "failed");
  assert.match(ended.error, /couldn't send to the job/);
  assert.equal(w.job(old.id).supersededBy, res.job.id, "the undone round was put back as the failed one the task ends on");
  assert.equal(w.calls.synth.filter((x) => x.sid === PARENT && x.body.id === ended.completionMessageId).length, 1);
});

test("a request-bound continuation at the cap is queued too, and starts with its reservation when a slot frees", async (t) => {
  const { w, store, delivery, body, repo, messages } = await trackedWorld(t);
  const old = finishedTask({ parentDirectory: repo, executionDirectory: repo });
  w.jobs.push(old);
  w.sessions.set(old.childSessionID, { id: old.childSessionID, parentID: PARENT, directory: repo, agent: "build" });
  messages[0].parts[0].state.input = { ...messages[0].parts[0].state.input, continueJob: old.id }; // the live call names the task it continues
  const launch = (input) => continueJob(old.id, round({ prompt: input.brief, title: input.title }), w.deps);
  const reply = await delivery.dispatch({ tool: "agent_handoff", input: { ...body, continueJob: old.id }, launch });
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.equal(reply.status, "queued");
  const rec = w.jobs.find((j) => j.status === "queued");
  assert.equal(rec.launchState, "request-reserved");
  assert.equal(store.resolvePending(reply.operationId).status, "launching");
  noLaunch(w);
  w.jobs.find((j) => j.status === "running").status = "done";
  await startQueued(w.deps);
  assert.equal(w.job(rec.id).status, "running");
  assert.equal(store.resolvePending(reply.operationId).status, "started");
  // a request-bound round is a new attempt (the request store binds one attempt to one session: `attempt.session_id` is unique), so it runs on
  // the session its reservation minted, as a request-bound round does at a free slot; the reservation is what it keeps
  const op = store.resolvePending(reply.operationId);
  assert.equal(w.job(rec.id).childSessionID, op.childSessionId);
  assert.notEqual(op.childSessionId, old.childSessionID);
  assert.equal(delivery.journal.get("job", rec.id).childSessionId, op.childSessionId, "its launch is bound to its reservation");
  await until(() => w.calls.send.length === 1);
  const engine = createDelegateEngine(w.deps);
  w.say(op.childSessionId, "Round two done.");
  w.finish(op.childSessionId, "succeeded", T0 + 10);
  await engine.observeRaw(raw("session.execution.succeeded", op.childSessionId));
  assert.equal(w.calls.synth.filter((x) => x.sid === PARENT).length, 1, "exactly one result");
  assert.equal(store.resolvePending(reply.operationId).status, "terminal");
});

test("shell cap trial: a request-bound follow-up round runs in its task's arm and under its task's key, whatever its new session id would give", async (t) => {
  for (const arm of ["on", "off"]) {
    const { w, delivery, body, repo, messages } = await trackedWorld(t);
    const old = finishedTask({ parentDirectory: repo, executionDirectory: repo, shellCap: arm, shellCapTask: "first_round_id" });
    w.jobs.push(old);
    messages[0].parts[0].state.input = { ...messages[0].parts[0].state.input, continueJob: old.id };
    const launch = (input) => continueJob(old.id, round({ prompt: input.brief, title: input.title }), w.deps);
    await delivery.dispatch({ tool: "agent_handoff", input: { ...body, continueJob: old.id }, launch });
    const queuedId = w.jobs.find((j) => j.status === "queued").id;
    w.jobs.find((j) => j.status === "running").status = "done";
    await startQueued(w.deps);
    const next = w.job(queuedId);
    assert.equal(next.status, "running");
    assert.equal(next.shellCap, arm, `a round of an "${arm}" task is "${arm}"`);
    assert.equal(next.shellCapTask, "first_round_id");
    assert.deepEqual(w.calls.create.at(-1).metadata, { manta: { shellCap: arm, shellCapTask: "first_round_id", shellCapRound: next.id } });
  }
});

test("a request-bound round of a specialist's task keeps the settings it must run under as data: read again at its start, and a change refuses it", async (t) => {
  const { w, store, delivery, body, repo, messages } = await trackedWorld(t);
  const old = finishedTask({ parentDirectory: repo, executionDirectory: repo, specialist: true, autonomyKey: policyKey(MODES.balanced), autonomyPolicy: normalizePolicy(MODES.balanced), basePermission: [], permission: [] });
  w.jobs.push(old);
  messages[0].parts[0].state.input = { ...messages[0].parts[0].state.input, continueJob: old.id };
  let policy = MODES.balanced;
  let reads = 0;
  w.deps.autonomyPolicy = async () => (reads++, policy);
  const launch = (input) => continueJob(old.id, round({ prompt: input.brief, title: input.title }), w.deps);
  const reply = await delivery.dispatch({ tool: "agent_handoff", input: { ...body, continueJob: old.id }, launch });
  assert.equal(reply.status, "queued", JSON.stringify(reply));
  const readsWhenQueued = reads;
  assert.equal(JSON.stringify(w.jobs.find((j) => j.status === "queued")).includes('"autonomy":{'), false, "functions are not stored");
  policy = { ...MODES.balanced, merge: "never" }; // the settings changed while it waited
  w.jobs.find((j) => j.status === "running").status = "done";
  await startQueued(w.deps);
  assert.ok(reads > readsWhenQueued, "the settings were read when it started");
  const ended = w.jobs.find((j) => j.id === store.resolvePending(reply.operationId).jobId);
  assert.equal(ended.status, "failed", "a task runs only under the settings it started with");
  assert.equal(w.calls.send.length, 0);
});

// ---- the tracker's lane covers its resumes ----

const pausedTracker = (n) => runningJob(300 + n, { status: "paused", pausedAt: T0, tracker: { itemId: "itm_1", labelId: "lbl_1", label: "needs review", round: 1, dispatchId: `dsp_p${n}`, project: "p" } });

test("resuming a paused tracker task is refused at 8 running tracker tasks, and into a slot a queued chat task waits for; a chat's own paused task resumes", async () => {
  const w = world({ tracker: TRACKER_SHARE });
  w.jobs.push(pausedTracker(1));
  const refused = await resumeJob(w.jobs.find((j) => j.status === "paused").id, w.deps);
  assert.deepEqual([refused.ok, refused.error, refused.retriable], [false, CAP_ERROR, true], "a 9th tracker task is not allowed, resumed or not");
  assert.equal(w.jobs.find((j) => j.status === "paused").status, "paused");

  // fewer tracker tasks, but a chat task is waiting for a slot that has just freed: the resume does not take it
  const v = world({ running: DEFAULT_MAX_RUNNING_JOBS });
  const waiting = (await startJob(chatInput(), v.deps)).job;
  v.jobs[0].status = "done";
  v.jobs.push(pausedTracker(2));
  const behind = await resumeJob(v.jobs.find((j) => j.status === "paused").id, v.deps);
  assert.deepEqual([behind.ok, behind.error], [false, CAP_ERROR]);
  assert.equal(v.job(waiting.id).status, "queued", "(nothing has looked at the queue yet)");
});

test("the stop route says a queued task never started", async () => {
  const engine = { stopOwnedJob: async () => ({ ok: true, queued: true }) };
  const listMessages = async () => [{ info: { id: "msg_1", role: "assistant" }, parts: [{ type: "tool", tool: "delegate_stop", callID: "call_1", state: { status: "running", input: { id: "abcdef01" } } }] }];
  const out = await delegateStopResponse(engine, "abcdef01", { sessionID: PARENT, messageID: "msg_1", callID: "call_1" }, { listMessages });
  assert.deepEqual(out, { status: 200, body: { ok: true, queued: true } });
});

test("queued records survive a restart and start at boot when slots are free", async () => {
  const w = world({ running: DEFAULT_MAX_RUNNING_JOBS });
  const queued = (await startJob(chatInput(), w.deps)).job;
  // the box restarts with every slot still taken: nothing starts
  const rebooted = createDelegateEngine(w.deps);
  await rebooted.reconcileV2();
  assert.equal(w.job(queued.id).status, "queued");
  noLaunch(w);
  // the running jobs ended while it was down
  for (const j of w.jobs.filter((x) => x.status === "running")) Object.assign(j, { status: "done", finishedAt: T0, completionDelivery: "delivered" });
  const again = createDelegateEngine(w.deps);
  await again.reconcileV2();
  assert.equal(w.job(queued.id).status, "running");
  assert.equal(w.job(queued.id).childSessionID, queued.childSessionID);
  assert.equal(w.calls.create.length, 1);
});

test("every settle pass of the sweeper starts queued work that a free slot can take", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "delegate-queue-store-"));
  const storePath = join(dir, "jobs.json");
  const w = world({ running: DEFAULT_MAX_RUNNING_JOBS });
  const queued = (await startJob(chatInput(), w.deps)).job;
  // the box's own store file from here on: the sweeper reads and writes its path
  w.jobs[0].status = "done";
  await saveJobs(structuredClone(w.jobs), storePath);
  Object.assign(w.deps, { storePath, load: () => loadJobs(storePath), save: (jobs) => saveJobs(jobs, storePath) });
  const sweeper = startSweeper(w.deps, { intervalMs: 600_000, settleIntervalMs: 600_000 });
  t.after(async () => {
    sweeper.stop();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  });
  // (the record is running once the start claims the slot; its launch finishes — `launchState` running — a moment later)
  const launched = async () => (await loadJobs(storePath)).find((j) => j.id === queued.id)?.launchState === "running";
  while (!(await launched())) await new Promise((r) => setTimeout(r, 5));
  assert.equal(w.calls.send.length, 1);
  assert.equal((await loadJobs(storePath)).find((j) => j.id === queued.id).status, "running");
});

test("a tracker launch is refused at 8 running tracker tasks while a chat handoff starts; it never takes a slot a queued chat task waits for", async () => {
  const w = world({ tracker: TRACKER_SHARE });
  const trackerInput = (n) => ({ model: { providerID: "anthropic", modelID: "claude-haiku-4-5" }, 
    prompt: `tracker work ${n}`,
    parentSessionID: "ses_tracker",
    parentDirectory: REPO,
    tracker: { itemId: "itm_9", labelId: "lbl_9", label: "needs review", round: 1, dispatchId: `dsp_9${n}`, project: "p" },
    premint: { jobId: `job_aaaaaaaa-0000-4000-8000-00000000000${n}`, childSessionId: `ses_aaaaaaaa00000000000000000000000${n}`, launchMessageId: `msg_aaaaaaaa00000000000000000000000${n}`, completionMessageId: `msg_bbbbbbbb00000000000000000000000${n}` },
  });
  const refused = await startJob(trackerInput(1), w.deps);
  assert.deepEqual([refused.ok, refused.error], [false, CAP_ERROR], "the tracker is told there is no capacity, as it already waits on");
  assert.equal(w.calls.create.length, 0);

  const chat = await startJob(chatInput(), w.deps);
  assert.equal(chat.ok, true, JSON.stringify(chat));
  assert.equal(chat.queued, undefined, "2 slots are left for work a person asked for: it starts at once");
  assert.equal(w.job(chat.job.id).status, "running");
  assert.equal(w.jobs.filter((j) => j.status === "running").length, TRACKER_SHARE + 1);

  // fewer tracker tasks, but a chat task waiting for a slot: the tracker does not jump it
  const v = world({ running: DEFAULT_MAX_RUNNING_JOBS });
  const waiting = (await startJob(chatInput(), v.deps)).job;
  v.jobs[0].status = "done"; // a slot is free, the queue has not looked yet
  const early = await startJob(trackerInput(2), v.deps);
  assert.deepEqual([early.ok, early.error], [false, CAP_ERROR], "queued chat work starts before a refused tracker row");
  await startQueued(v.deps);
  assert.equal(v.job(waiting.id).status, "running");
});

test("a budget refusal at the start leaves the record queued with waitReason budget; the next pass asks again", async () => {
  const gate = { ok: false, reason: "the daily budget is spent" };
  const asked = [];
  const w = world({ running: DEFAULT_MAX_RUNNING_JOBS, extra: { queuedStartGate: async (rec) => (asked.push(rec.id), gate) } });
  const queued = (await startJob(chatInput(), w.deps)).job;
  w.jobs[0].status = "done";
  assert.equal(await startQueued(w.deps), 0);
  assert.deepEqual(asked, [queued.id], "the budget is asked when the task is about to start");
  assert.equal(w.job(queued.id).status, "queued");
  assert.equal(w.job(queued.id).waitReason, "budget");
  assert.equal(w.job(queued.id).waitDetail, "the daily budget is spent");
  noLaunch(w);
  const [row] = await listJobs({ sessionID: PARENT }, { load: async () => structuredClone(w.jobs), readAllProgress: async () => ({}) });
  assert.equal(row.waiting, "Waiting for the background budget");
  Object.assign(gate, { ok: true, reason: undefined });
  assert.equal(await startQueued(w.deps), 1);
  assert.equal(w.job(queued.id).status, "running");
  assert.equal(w.job(queued.id).waitReason, undefined, "the wait is over");
});

test("a record that waited 24 h ends failed and the asking chat gets that one result", async () => {
  const w = world({ running: DEFAULT_MAX_RUNNING_JOBS });
  const queued = (await startJob(chatInput(), w.deps)).job;
  w.state.now = T0 + QUEUE_MAX_WAIT_MS - 1;
  await startQueued(w.deps);
  assert.equal(w.job(queued.id).status, "queued", "not yet");
  w.state.now = T0 + QUEUE_MAX_WAIT_MS + 1;
  await startQueued(w.deps);
  const ended = w.job(queued.id);
  assert.equal(ended.status, "failed");
  assert.equal(ended.error, "waited 24 h for a slot");
  assert.equal(ended.completionDelivery, "delivered");
  const toChat = w.calls.synth.filter((s) => s.sid === PARENT);
  assert.equal(toChat.length, 1);
  assert.equal(toChat[0].body.id, queued.completionMessageId);
  assert.match(toChat[0].body.text, /waited 24 h for a slot/);
  await startQueued(w.deps);
  assert.equal(w.calls.synth.filter((s) => s.sid === PARENT).length, 1, "told once");
  noLaunch(w);
});

test("a queued task that can't start ends failed with the reason and one result, and the rest of the line goes on", async () => {
  const w = world({ running: DEFAULT_MAX_RUNNING_JOBS });
  const bad = (await startJob(chatInput(), w.deps)).job;
  const good = (await startJob(chatInput({ taskBrief: "Second", prompt: "Second", name: "second" }), w.deps)).job;
  let tries = 0;
  w.deps.gitAddWorktree = async ({ name }) => {
    if (tries++ === 0) throw new Error("disk full"); // the first start can't make its worktree
    return { path: `/wt/${name}`, branch: `job/${name}` };
  };
  w.jobs[0].status = "done";
  await startQueued(w.deps);
  assert.equal(w.job(bad.id).status, "failed");
  assert.match(w.job(bad.id).error, /worktree creation failed.*disk full/);
  assert.equal(w.calls.synth.filter((s) => s.sid === PARENT && s.body.id === bad.completionMessageId).length, 1);
  assert.equal(w.job(good.id).status, "running", "the next one in line took the slot");
});

test("a specialist's queued task gets its autonomy settings read again at the start (restoreQueuedInput)", async () => {
  const w = world({ running: DEFAULT_MAX_RUNNING_JOBS });
  let policyReads = 0;
  w.deps.restoreQueuedInput = async (input) => ({ ...input, autonomy: { load: async () => (policyReads++, MODES.balanced), check: () => null } });
  const input = chatInput({ specialist: true, autonomyFlags: { writer: true, handoff: true }, autonomy: { load: async () => MODES.balanced, check: () => null } });
  const queued = (await startJob(input, w.deps)).job;
  assert.equal(JSON.stringify(w.job(queued.id)).includes("autonomy\":{"), false, "functions are not stored");
  assert.equal(policyReads, 0);
  w.jobs[0].status = "done";
  await startQueued(w.deps);
  assert.equal(w.job(queued.id).status, "running");
  assert.equal(w.job(queued.id).specialist, true);
  assert.equal(policyReads, 1, "the settings were read when it started, not when it was queued");
});

test("a specialist's queued task waits (stays queued) until the agents engine has handed over its checks", async () => {
  const w = world({ running: DEFAULT_MAX_RUNNING_JOBS });
  const input = chatInput({ specialist: true, autonomyFlags: { writer: true, handoff: true }, autonomy: { load: async () => MODES.balanced, check: () => null } });
  const queued = (await startJob(input, w.deps)).job;
  w.jobs[0].status = "done";
  await startQueued(w.deps);
  assert.equal(w.job(queued.id).status, "queued");
  noLaunch(w);
});

test("delegate_list rows say where a queued task stands: its place among all queued work", async () => {
  const w = world({ running: DEFAULT_MAX_RUNNING_JOBS });
  const a = (await startJob(chatInput(), w.deps)).job;
  w.state.now += 5;
  const b = (await startJob(chatInput({ model: { providerID: "anthropic", modelID: "claude-haiku-4-5" }, parentSessionID: "ses_third", taskBrief: "B", prompt: "B", name: "b" }), w.deps)).job;
  const rows = await listJobs({ sessionID: "ses_third" }, { load: async () => structuredClone(w.jobs), readAllProgress: async () => ({}) });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, b.id);
  assert.equal(rows[0].queuePosition, 2);
  assert.equal(rows[0].waiting, "Waiting for a slot · 2nd in line");
  assert.equal("queued" in rows[0], false);
  assert.equal(queuePositionOf(w.jobs, a.id), 1);
});

test("the waiting words", () => {
  assert.deepEqual([1, 2, 3, 4, 11, 12, 13, 21, 22, 103].map(ordinal), ["1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st", "22nd", "103rd"]);
  assert.equal(waitingWords({ position: 3 }), "Waiting for a slot · 3rd in line");
  assert.equal(waitingWords({ position: 1, waitReason: "budget" }), "Waiting for the background budget");
  assert.equal(waitingWords({}), "Waiting for a slot");
});

// ---- a request-bound handoff keeps its reservation while it waits ----

async function trackedWorld(t, { running = DEFAULT_MAX_RUNNING_JOBS, extra = {} } = {}) {
  const root = await mkdtemp(join(tmpdir(), "delegate-queue-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  await mkdir(repo);
  for (const args of [["init", "-q"], ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "first"]]) execFileSync("git", args, { cwd: repo });
  const store = createRequestStore({ path: join(root, "state.sqlite"), now: () => 10 });
  store.enroll({ sessionId: PARENT, projectSlug: "pilot-1234567890", enabled: true });
  store.reserveHuman({ sessionId: PARENT, messageId: "human", text: "Fix the parser", createdAt: 10 });
  store.delivered({ sessionId: PARENT, messageId: "human", origin: "user" });
  const source = { userMessageId: "human", start: 0, end: 14, quote: "Fix the parser" };
  const args = { agent: "dev", title: "Fix the parser", brief: "Fix the parser", source };
  const body = { ...args, sessionID: PARENT, messageID: "assistant", callID: "call" };
  const messages = [{ info: { id: "assistant", role: "assistant", agent: "build" }, parts: [{ type: "tool", tool: "agent_handoff", callID: "call", state: { status: "running", input: args, time: { start: 11 } } }] }];
  const delivery = createRequestDelivery({ store, path: join(root, "state.sqlite"), listMessages: async () => messages, warn: () => {},
    readJobs: async () => structuredClone(w.jobs), readChild: async (sid) => w.deps.readSession(sid),
    readPrompt: async (sid, mid) => ({ state: (await w.deps.listRawTimeline(sid)).some((m) => m.id === mid) ? "found" : "missing" }), isLed: async (sid) => sid === PARENT, snapshotRoot: join(root, "snapshots"), repositoryOf: async () => ({ slug: "pilot-1234567890", canonicalId: "path:synthetic" }) });
  t.after(() => { delivery.close(); store.close(); });
  store.classify({ sessionId: PARENT, messageId: "human", intents: [{ kind: "new", span: { start: 0, end: 14, quote: source.quote }, title: "Fix the parser" }] });
  const w = world({ running, requestDelivery: delivery, extra: { gitAddWorktree: async () => ({ path: repo, branch: "job/x" }), ...extra } });
  w.sessions.get(PARENT).directory = repo;
  const launch = (input) => startJob(chatInput({ parentDirectory: repo, taskBrief: input.brief, prompt: input.brief, name: "fix", title: input.title }), w.deps);
  return { w, store, delivery, body, launch, repo, messages, args };
}

test("a request-bound handoff keeps its reservation while queued; its launch is recorded when it starts", async (t) => {
  const { w, store, delivery, body, launch } = await trackedWorld(t);
  const reply = await delivery.dispatch({ tool: "agent_handoff", input: body, launch });
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.equal(reply.status, "queued", "the call is answered as queued, not started");
  assert.equal(reply.queued, true);
  const rec = w.jobs.find((j) => j.status === "queued");
  assert.equal(rec.launchState, "request-reserved");
  assert.equal(store.resolvePending(reply.operationId).jobId, rec.id, "its id is the operation's job id");
  assert.equal(store.resolvePending(reply.operationId).status, "launching", "the operation is reserved, not started");
  assert.equal(delivery.journal.get("job", rec.id), null, "no launch is bound to the request yet");
  noLaunch(w);
  // an identical replay of the same call is the same answer, and starts nothing
  const replay = await delivery.dispatch({ tool: "agent_handoff", input: body, launch });
  assert.equal(replay.operationId, reply.operationId);
  assert.equal(w.jobs.filter((j) => j.status === "queued").length, 1);

  w.jobs.find((j) => j.status === "running").status = "done";
  await startQueued(w.deps);
  const started = w.jobs.find((j) => j.id === rec.id);
  assert.equal(started.status, "running");
  assert.equal(started.childSessionID, rec.childSessionID);
  assert.equal(started.requestTracking.operationId, reply.operationId);
  assert.equal(delivery.journal.get("job", rec.id).childSessionId, rec.childSessionID, "the launch is recorded now (jobPrepared)");
  assert.equal(store.resolvePending(reply.operationId).status, "started");
  assert.equal(delivery.journal.get("dispatch", delivery.journal.rows("dispatch")[0].key).reply.status, "started");
});

test("a request-bound handoff asked again for the same work while it is queued answers with the queued record; the second call's own operation never started", async (t) => {
  const { w, store, delivery, body, launch, messages, args } = await trackedWorld(t);
  const first = await delivery.dispatch({ tool: "agent_handoff", input: body, launch });
  messages[0].parts.push({ type: "tool", tool: "agent_handoff", callID: "call2", state: { status: "running", input: args, time: { start: 11 } } });
  const again = await delivery.dispatch({ tool: "agent_handoff", input: { ...body, callID: "call2" }, launch });
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(again.queued, true);
  assert.equal(again.duplicate, true);
  assert.equal(again.job.id, w.jobs.find((j) => j.status === "queued").id, "the record it already has");
  assert.equal(w.jobs.filter((j) => j.status === "queued").length, 1);
  assert.equal(store.resolvePending(again.operationId).status, "never_started");
  assert.equal(store.resolvePending(first.operationId).status, "launching", "the first call's reservation is untouched");
});

test("stopping a queued request-bound handoff gives its reservation back without telling the lead to retry it", async (t) => {
  const { w, store, delivery, body, launch } = await trackedWorld(t);
  const reply = await delivery.dispatch({ tool: "agent_handoff", input: body, launch });
  const rec = w.jobs.find((j) => j.status === "queued");
  assert.deepEqual(await stopOwnedJob(rec.id, { sessionID: PARENT }, w.deps), { ok: true, queued: true });
  assert.equal(store.resolvePending(reply.operationId).status, "never_started");
  assert.deepEqual(delivery.settledNeverStarted(PARENT, 0), [], "a stop is not a launch the box lost");
  assert.equal(w.calls.synth.length, 0);
});

// ---- a routine run's own task (routines as background jobs of the project chat) ----
// The routines engine launches a run as a job of the project's chat: its ids are its own (the run's session is the job's child), it may wait in the
// queue with them, it is marked with the run it belongs to, and its end posts the findings card the routines engine decides on — or nothing.
const ids = (n = 1) => ({ jobId: `job_${"a".repeat(30)}${n}`, childSessionId: `ses_${"b".repeat(30)}${n}`, launchMessageId: `msg_${"c".repeat(30)}${n}`, completionMessageId: `msg_${"d".repeat(30)}${n}` });
const routineInput = (extra = {}) => ({
  model: { providerID: "anthropic", modelID: "claude-haiku-4-5" },
  prompt: "Run the digest",
  name: "routine Digest",
  title: "Digest",
  parentSessionID: PARENT,
  parentDirectory: REPO,
  isolation: "none",
  permission: [{ permission: "*", pattern: "**", action: "allow" }],
  maxDurationMinutes: 30,
  queueIfFull: true,
  routine: { routineId: "r1", runId: "run1" },
  premint: ids(),
  ...extra,
});
async function endRoutineTask(w, sid, text = "Done.") {
  const engine = createDelegateEngine(w.deps);
  w.say(sid, text);
  w.finish(sid, "succeeded", T0 + 10);
  await engine.observeRaw(raw("session.execution.succeeded", sid));
}

test("a routine run's task keeps its own ids, is marked with its run, its child carries the run, and it may run commands", async () => {
  const w = world();
  const res = await startJob(routineInput(), w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  const rec = w.job(ids().jobId);
  assert.deepEqual(rec.routine, { routineId: "r1", runId: "run1" });
  assert.equal(rec.childSessionID, ids().childSessionId);
  assert.equal(rec.parentSessionID, PARENT, "a background task of the project chat");
  assert.equal(w.calls.create[0].id, ids().childSessionId);
  assert.deepEqual(w.calls.create[0].metadata, { manta: { routineId: "r1", runId: "run1", shellCap: w.job(ids().jobId).shellCap, shellCapTask: ids().jobId, shellCapRound: ids().jobId } });
  assert.match(w.calls.send[0].text, /You can read, search and run commands, but you cannot edit files\./);
  assert.equal(w.calls.addWorktree.length, 0, "a read run makes no worktree");
});

test("an edit run's task gets its own worktree and branch", async () => {
  const w = world();
  const res = await startJob(routineInput({ isolation: "worktree" }), w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(w.calls.addWorktree.length, 1);
  assert.match(w.job(ids().jobId).branch, /^job\//);
});

test("a routine run's task that finds the box full waits in the queue with the ids it was given, then starts under them", async () => {
  const w = world({ running: DEFAULT_MAX_RUNNING_JOBS });
  const res = await startJob(routineInput(), w.deps);
  assert.equal(res.queued, true);
  const waiting = w.job(ids().jobId);
  assert.equal(waiting.status, "queued");
  assert.equal(waiting.childSessionID, ids().childSessionId, "the run's session is known while it waits");
  assert.equal(waiting.completionMessageId, ids().completionMessageId);
  assert.equal(waiting.launch.messageId, ids().launchMessageId);
  assert.deepEqual(waiting.routine, { routineId: "r1", runId: "run1" });
  noLaunch(w);
  await stopJob(w.jobs[0].id, w.deps);
  await until(() => w.calls.send.length === 1);
  assert.equal(w.calls.create[0].id, ids().childSessionId);
  assert.equal(w.job(ids().jobId).status, "running");
  assert.deepEqual(w.calls.create[0].metadata, { manta: { routineId: "r1", runId: "run1", shellCap: w.job(ids().jobId).shellCap, shellCapTask: ids().jobId, shellCapRound: ids().jobId } });
});

// a world whose routines engine says every run has nothing new, noting which tasks it was asked about
const askedWorld = (asked) => world({ extra: { routineResult: async (job) => (asked.push(job.id), { post: false }) } });

test("a run's task whose findings are all known ends withheld: nothing is posted to the chat", async () => {
  const asked = [];
  const w = askedWorld(asked);
  await startJob(routineInput(), w.deps);
  await endRoutineTask(w, ids().childSessionId, "All clear.");
  assert.equal(w.job(ids().jobId).status, "done");
  assert.equal(w.job(ids().jobId).completionDelivery, "withheld");
  assert.equal(w.calls.synth.length, 0);
  assert.deepEqual(asked, [ids().jobId]);
});

test("a run's task with news posts the routine's card: its title, its text and the run it is about; the run is told it arrived", async () => {
  const told = [];
  const card = { post: true, text: "- Signups fell — two campaigns\n\nReport: Digest · run #1", description: "Routine Digest found: Signups fell", itemKeys: ["signups"] };
  const w = world({ extra: { routineResult: async () => card, afterRoutineCard: async (job, state) => void told.push([job.id, state]) } });
  await startJob(routineInput(), w.deps);
  await endRoutineTask(w, ids().childSessionId, "I found a problem.");
  assert.equal(w.calls.synth.length, 1);
  const [{ sid, body }] = w.calls.synth;
  assert.equal(sid, PARENT);
  assert.equal(body.id, ids().completionMessageId);
  assert.equal(body.text, card.text, "the card replaces the task's own result text");
  assert.equal(body.description, card.description);
  assert.deepEqual(body.metadata.manta.routine, { routineId: "r1", runId: "run1", itemKeys: ["signups"] });
  assert.equal(body.delivery, "queue");
  assert.equal(body.resume, true, "a lead turn starts");
  assert.equal(w.job(ids().jobId).completionDelivery, "delivered");
  assert.deepEqual(told, [[ids().jobId, "delivered"]]);
});

test("a card whose chat is gone is abandoned, and the run is told", async () => {
  const told = [];
  const w = world({ extra: { routineResult: async () => ({ post: true, text: "- x", description: "d", itemKeys: [] }), afterRoutineCard: async (job, state) => void told.push(state) } });
  w.deps.postSynthetic = async () => {
    throw Object.assign(new Error("gone"), { status: 404 });
  };
  await startJob(routineInput(), w.deps);
  await endRoutineTask(w, ids().childSessionId);
  assert.equal(w.job(ids().jobId).completionDelivery, "abandoned");
  assert.deepEqual(told, ["abandoned"]);
});

test("when the routines engine can't decide, the result stays pending (and is never posted as the task's own text); the retry decides", async () => {
  let ready = false;
  const w = world({ extra: { routineResult: async () => (ready ? { post: false } : Promise.reject(new Error("the store can't be read"))) } });
  await startJob(routineInput(), w.deps);
  await endRoutineTask(w, ids().childSessionId);
  assert.equal(w.job(ids().jobId).completionDelivery, "pending");
  assert.equal(w.calls.synth.length, 0);
  ready = true;
  await retryPendingDeliveries(w.deps);
  assert.equal(w.job(ids().jobId).completionDelivery, "withheld");
  assert.equal(w.calls.synth.length, 0);
});

test("a task that is not a routine run's is never asked about, and posts its own result as before", async () => {
  const asked = [];
  const w = askedWorld(asked);
  const res = await startJob(chatInput(), w.deps);
  await endRoutineTask(w, res.job.childSessionID, "I fixed it.");
  assert.deepEqual(asked, []);
  assert.equal(w.calls.synth.length, 1);
  assert.match(w.calls.synth[0].body.text, /I fixed it/);
});

test("a round Manta adds to a run's finished task is an ordinary task's: it posts its own result", async () => {
  const asked = [];
  const w = askedWorld(asked);
  await startJob(routineInput(), w.deps);
  await endRoutineTask(w, ids().childSessionId, "First.");
  const next = await continueJob(ids().jobId, { prompt: "Also check the logs", sessionID: PARENT }, w.deps);
  assert.equal(next.ok, true, JSON.stringify(next));
  assert.equal(w.job(next.job.id).routine, undefined, "the run's own end was the card; a later round has none");
});

// ---- a queued launch whose create got no answer (fix design 2026-12-22, brief 1) ----

// A handoff that waited for a slot and is now started while every create is lost.
async function lostQueuedStart(t) {
  const world_ = await trackedWorld(t);
  const { w, delivery, body, launch } = world_;
  const reply = await delivery.dispatch({ tool: "agent_handoff", input: body, launch });
  const rec = w.jobs.find((j) => j.status === "queued");
  const create = w.deps.createChildSession;
  w.deps.createChildSession = async () => { throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }); };
  w.jobs.find((j) => j.status === "running").status = "done";
  await startQueued(w.deps);
  return { ...world_, reply, id: rec.id, create };
}
const sweepAt = async (w, minutes) => {
  w.state.now = T0 + minutes * 60_000;
  await reconcileV2Jobs(w.deps);
};

test("queued launch, create lost: the request operation is not marked started; it is once the launch is confirmed", async (t) => {
  const { w, store, delivery, reply, id, create } = await lostQueuedStart(t);
  assert.equal(w.job(id).launchState, "uncertain");
  assert.equal(store.resolvePending(reply.operationId).status, "unknown", "unconfirmed, not started");
  w.deps.createChildSession = create;
  await sweepAt(w, 5);
  await sweepAt(w, 5.5);
  await delivery.reconcile({ launch: {} });
  assert.equal(w.calls.send.length, 1);
  assert.equal(w.job(id).launchState, "running");
  assert.equal(store.resolvePending(reply.operationId).status, "started");
});

test("queued launch, create lost for 30 minutes: failed, the chat is told once, and the request can be retried by its operation id", async (t) => {
  const { w, store, delivery, body, launch, reply, id, create, messages, args } = await lostQueuedStart(t);
  await sweepAt(w, 31);
  await sweepAt(w, 32);
  await retryPendingDeliveries(w.deps);
  await delivery.reconcile({ launch: {} });
  assert.deepEqual([w.job(id).status, w.job(id).launchState], ["failed", "never_started"]);
  assert.equal(w.calls.synth.length, 1, "told once by the result");
  assert.ok(w.calls.synth[0].body.text.includes(reply.operationId), "with the id to retry by");
  assert.deepEqual(delivery.settledNeverStarted(PARENT, 0), [], "not again at the next turn");
  assert.equal(store.resolvePending(reply.operationId).status, "never_started");

  w.deps.createChildSession = create;
  const retryArgs = { ...args, resumeOperationId: reply.operationId };
  messages[0].parts.push({ type: "tool", tool: "agent_handoff", callID: "call2", state: { status: "running", input: retryArgs, time: { start: 11 } } });
  const retried = await delivery.dispatch({ tool: "agent_handoff", input: { ...body, callID: "call2", resumeOperationId: reply.operationId }, launch });
  assert.equal(retried.status, "started", JSON.stringify(retried));
  assert.equal(w.calls.send.length, 1);
});

test("a queued launch cut off by a box restart and then released can still be retried by its operation id", async (t) => {
  const { w, store, delivery, body, launch } = await trackedWorld(t);
  const reply = await delivery.dispatch({ tool: "agent_handoff", input: body, launch });
  w.jobs.find((j) => j.status === "running").status = "done";
  // the process dies between the job's record and its create: nothing settles the operation, and its receipt still says "queued"
  let died;
  const dead = new Promise((r) => (died = r));
  w.deps.createChildSession = () => { died(); return new Promise(() => {}); };
  void startQueued(w.deps);
  await dead;
  // (the restarted process releases it: the sweep's own call, without the hung launch this process still holds)
  delivery.abandonReservation(reply.operationId, "The task's session was never created", { resultSent: true });
  assert.equal(store.resolvePending(reply.operationId).status, "never_started");
  const replay = await delivery.dispatch({ tool: "agent_handoff", input: body, launch });
  assert.equal(replay.launchState, "never_started", JSON.stringify(replay));
  assert.equal(replay.ok, false);
});

test("a routine run with no worktree whose create is lost: sent again, and the run's task starts under its own ids", async () => {
  const w = world();
  const create = w.deps.createChildSession;
  w.deps.createChildSession = async () => { throw new Error("fetch failed"); };
  const res = await startJob(routineInput(), w.deps);
  assert.equal(res.uncertain, true);
  w.deps.createChildSession = create;
  await sweepAt(w, 1);
  await sweepAt(w, 1.5);
  assert.equal(w.calls.create[0].id, ids().childSessionId);
  assert.equal(w.calls.send.length, 1);
  assert.equal(w.job(ids().jobId).launchState, "running");
  assert.equal(w.calls.addWorktree.length, 0);
});

// ---- reasoning effort: a level the model that runs the task offers, held for the task's whole life ----
const EFFORT_MODELS = [
  { providerID: "openai", id: "gpt-a", variants: [{ id: "low" }, { id: "high" }] },
  { providerID: "openai", id: "gpt-b", variants: [{ id: "low" }] },
  { providerID: "openai", id: "gpt-flat" },
];
const GPT_A = { providerID: "openai", modelID: "gpt-a" };
const HIGH = { ...GPT_A, variant: "high" };
const effortWorld = (extra = {}) => world({ extra: { listModels: async () => EFFORT_MODELS, ...extra } });
const effortInput = (extra = {}) => chatInput({ model: "openai/gpt-a", ...extra });
const endRound = async (w, job, text = "Done.") => {
  w.say(job.childSessionID, text);
  w.finish(job.childSessionID, "succeeded", w.state.now + 10);
  await createDelegateEngine(w.deps).observeRaw(raw("session.execution.succeeded", job.childSessionID));
};

test("effort reaches OpenCode's create and prompt, on the named model or else the one that would run", async () => {
  for (const extra of [{ model: "openai/gpt-a" }, { model: GPT_A }]) {
    const w = effortWorld();
    const res = await startJob(effortInput({ ...extra, effort: "high" }), w.deps);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.deepEqual(w.calls.create[0].model, HIGH);
    assert.deepEqual(w.calls.send[0].model, HIGH);
    assert.equal(res.job.effort, "high");
    assert.equal((await listJobs({ sessionID: PARENT }, w.deps))[0].effort, "high");
  }
});

test("no effort: the launch is what it always was", async () => {
  const w = effortWorld();
  const res = await startJob(effortInput(), w.deps);
  assert.deepEqual(w.calls.create[0].model, GPT_A);
  assert.equal("effort" in res.job, false);
});

test("an effort the model doesn't have is refused with the levels it has, and nothing starts", async () => {
  const cases = [
    [{ model: "openai/gpt-b" }, /openai\/gpt-b.*no effort level "high".*low/],
    [{ model: "openai/gpt-flat" }, /openai\/gpt-flat.*no effort levels/],
    [{ model: GPT_A }, /openai\/gpt-a.*no effort level "max".*low, high/, "max"],
  ];
  for (const [extra, sentence, effort = "high"] of cases) {
    const w = effortWorld();
    const res = await startJob(effortInput({ ...extra, effort }), w.deps);
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.match(res.error, sentence);
    assert.equal(w.jobs.length, 0);
    noLaunch(w);
  }
});

test("a queued task starts with its effort", async () => {
  const w = world({ running: DEFAULT_MAX_RUNNING_JOBS, extra: { listModels: async () => EFFORT_MODELS } });
  const res = await startJob(effortInput({ effort: "high" }), w.deps);
  assert.equal(res.queued, true);
  assert.equal(res.job.effort, "high");
  await stopJob(w.jobs[0].id, w.deps);
  await until(() => w.calls.send.length === 1);
  assert.deepEqual(w.calls.create[0].model, HIGH);
  assert.deepEqual(w.calls.send[0].model, HIGH);
  assert.equal(w.job(res.job.id).effort, "high");
});

test("a fix round and the box's automatic resume keep the effort; a new one replaces it", async () => {
  for (const extra of [{}, { boxResume: true, requestedBy: "manta" }]) {
    const w = effortWorld({ pathExists: async () => true });
    const first = (await startJob(effortInput({ model: "openai/gpt-a", effort: "high" }), w.deps)).job;
    await endRound(w, first);
    const next = await continueJob(first.id, { prompt: "again", sessionID: PARENT, ...extra }, w.deps);
    assert.equal(next.ok, true, JSON.stringify(next));
    assert.deepEqual(w.calls.send[1].model, HIGH);
    assert.equal(next.job.effort, "high");
    await endRound(w, next.job);
    const lower = await continueJob(next.job.id, { prompt: "quicker", sessionID: PARENT, effort: "low" }, w.deps);
    assert.deepEqual(w.calls.send[2].model, { ...GPT_A, variant: "low" });
    assert.equal(lower.job.effort, "low");
    await endRound(w, lower.job);
    const refused = await continueJob(lower.job.id, { prompt: "harder", sessionID: PARENT, effort: "max" }, w.deps);
    assert.equal(refused.ok, false);
    assert.match(refused.error, /no effort level "max".*low, high/);
    assert.equal(w.calls.send.length, 3);
  }
});

test("a round that changes the model keeps the effort only when the new model has it, and says so otherwise", async () => {
  const w = effortWorld({ pathExists: async () => true });
  const first = (await startJob(effortInput({ model: "openai/gpt-a", effort: "low" }), w.deps)).job;
  await endRound(w, first);
  const kept = await continueJob(first.id, { prompt: "on b", sessionID: PARENT, model: "openai/gpt-b" }, w.deps);
  assert.deepEqual(w.calls.send[1].model, { providerID: "openai", modelID: "gpt-b", variant: "low" });
  assert.equal(kept.effortNote, undefined);
  await endRound(w, kept.job);
  const dropped = await continueJob(kept.job.id, { prompt: "on flat", sessionID: PARENT, model: "openai/gpt-flat" }, w.deps);
  assert.equal(dropped.ok, true, JSON.stringify(dropped));
  assert.deepEqual(w.calls.send[2].model, { providerID: "openai", modelID: "gpt-flat" });
  assert.match(dropped.effortNote, /openai\/gpt-flat.*"low".*default/);
  assert.equal("effort" in dropped.job, false);
});

test("a paused task resumes with its effort", async () => {
  const w = effortWorld({ pathExists: async () => true });
  const first = (await startJob(effortInput({ model: "openai/gpt-a", effort: "high" }), w.deps)).job;
  // parked the way an interrupted pause leaves it
  Object.assign(w.job(first.id), { status: "paused", pausedAt: T0 });
  w.sessions.delete(first.childSessionID);
  const res = await resumeJob(first.id, w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(w.calls.create.at(-1).model, HIGH);
  assert.equal(w.job(first.id).effort, "high");
});

// ---- a queue pass set off from inside a request-bound launch starts other chats' tasks as themselves ----

/** Machines on: what `trackedWorld` needs for a task to be asked for. `takes` says which tasks a machine can take. */
function machines(takes) {
  const remote = { room: async (job) => (takes(job) ? "yes" : "no"), launch: async (job) => ({ accepted: true, sessionId: job.childSessionID }), stop: async () => {}, remove: async () => {} };
  const gitRun = async (args) => ({ stdout: execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }) });
  const extra = { remote, gitRun, resolveJobBase: async ({ repoRoot }) => ({ ref: "HEAD", sha: execFileSync("git", ["-C", repoRoot.trim(), "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), source: "local" }) };
  return { remote, extra };
}
const untracked = (repo) => chatInput({ parentSessionID: OTHER, parentDirectory: repo, taskBrief: "Other work", prompt: "Other work", name: "other work", title: "Other work", targetProject: "work" });
/** Both tasks are there, each once and as itself. */
async function bothIntact(w, delivery, reply, otherId) {
  await until(() => w.job(otherId)?.status === "running" && (w.job(otherId).launchState === "running" || w.job(otherId).place));
  const tracked = w.jobs.filter((j) => j.requestTracking?.operationId === reply.operationId);
  assert.equal(tracked.length, 1);
  assert.equal(tracked[0].title, "Fix the parser");
  const others = w.jobs.filter((j) => j.title === "Other work");
  assert.deepEqual(others.map((j) => j.id), [otherId]);
  assert.equal(others[0].requestTracking, undefined);
  assert.equal(delivery.journal.get("job", otherId), null);
}

test("a tracked task accepted by a machine holding the last slot: the queued task that takes the slot stays its own", async (t) => {
  let answer;
  const { remote, extra } = machines((job) => job.parentSessionID === PARENT);
  remote.launch = async (job) => {
    if (job.parentSessionID !== PARENT) return { accepted: false, why: "not this one" };
    return new Promise((resolve) => (answer = () => resolve({ accepted: true, sessionId: job.childSessionID })));
  };
  const { w, delivery, body, launch, repo } = await trackedWorld(t, { running: DEFAULT_MAX_RUNNING_JOBS - 1, extra });
  const pending = delivery.dispatch({ tool: "agent_handoff", input: body, launch });
  await until(() => answer);
  const other = await startJob(untracked(repo), w.deps);
  assert.equal(other.queued, true);
  answer();
  await bothIntact(w, delivery, await pending, other.job.id);
});

test("a full box: a tracked launch leaves an older task a machine can take as itself", async (t) => {
  let open = false;
  const { extra } = machines(() => open);
  const { w, store, delivery, body, launch, repo } = await trackedWorld(t, { extra });
  const other = await startJob(untracked(repo), w.deps);
  open = true;
  const reply = await delivery.dispatch({ tool: "agent_handoff", input: body, launch });
  await bothIntact(w, delivery, reply, other.job.id);
  // the tracked task is queued behind the older one, and its start still runs git in the repository: cleanup waits for it
  await until(() => store.resolvePending(reply.operationId).status === "started");
});

test("machines off: a slot just freed goes to the older queued task as itself, not as the tracked launch", async (t) => {
  const { w, delivery, body, launch, repo } = await trackedWorld(t);
  const other = await startJob(untracked(repo), w.deps);
  w.jobs.find((j) => j.status === "running").status = "done";
  const reply = await delivery.dispatch({ tool: "agent_handoff", input: body, launch });
  await bothIntact(w, delivery, reply, other.job.id);
});

test("a tracked task sent back to the queue after it was reported started ends stopped, with one result", async (t) => {
  const { extra } = machines(() => true);
  const { w, store, delivery, body, launch } = await trackedWorld(t, { running: 0, extra });
  const engine = createDelegateEngine(w.deps);
  const reply = await delivery.dispatch({ tool: "agent_handoff", input: body, launch });
  assert.equal(reply.status, "started");
  const job = w.jobs.find((j) => j.requestTracking);
  w.jobs.push(...Array.from({ length: DEFAULT_MAX_RUNNING_JOBS }, (_, i) => runningJob(i)));
  await engine.remoteResult(job.rootJobId, 1, { outcome: "failed", endCode: "prepare-failed" });
  assert.equal(w.job(job.id).status, "queued");
  assert.deepEqual(await stopJob(job.id, w.deps), { ok: true });
  assert.equal(w.job(job.id).status, "stopped");
  assert.equal(w.calls.synth.filter((x) => x.sid === PARENT).length, 1);
  assert.equal(store.resolvePending(reply.operationId).status, "terminal");
});

// ---- the project's notes can't be loaded right now (a busy box, just after a restart): the task waits, it isn't ended --------

const NOTES = "ronda-0f9e8d7c6b";
const NOTES_ERROR = "Couldn't attach Ronda's notes to the task; nothing was sent to it";
const notesInput = (extra = {}) => chatInput({ knowledgeProject: NOTES, project: { slug: NOTES, name: "Ronda" }, ...extra });
const hang = () => new Promise(() => {});

/** A world whose notes lookups do what `notes.check` / `notes.pin` say at the time they are asked. */
function notesWorld(over = {}) {
  const notes = { check: async () => ({ slug: NOTES }), pin: async () => ({ slug: NOTES }) };
  const { extra, ...rest } = over;
  // (`/repo` is not on this disk: the project folder is there unless a test says otherwise)
  const w = world({ ...rest, extra: { pathExists: async () => true, pinTimeoutMs: 20, checkKnowledgeNotes: () => notes.check(), pinKnowledgeSession: () => notes.pin(), ...extra } });
  return Object.assign(w, { notes });
}

test("notes: slow at a queued start, the task keeps its place with nothing made and no message, and starts once on a later try", async () => {
  const w = notesWorld({ running: DEFAULT_MAX_RUNNING_JOBS });
  const first = (await startJob(notesInput(), w.deps)).job;
  w.state.now += 1000;
  const second = (await startJob(chatInput({ taskBrief: "Second", prompt: "Second", name: "second", title: "Second" }), w.deps)).job;
  w.notes.check = hang;
  w.jobs.splice(0, 2); // two slots free
  await startQueued(w.deps);
  await until(() => w.job(second.id).status === "running" && w.calls.send.length === 1);
  assert.equal(w.job(first.id).status, "queued");
  assert.equal(queuePositionOf(w.jobs, first.id), 1, "its old place");
  assert.deepEqual(w.calls.create.map((c) => c.id), [second.childSessionID], "nothing was made for the task that waits; the one behind it isn't held up");
  assert.equal(w.calls.addWorktree.length, 1);
  assert.equal(w.calls.synth.length, 0, "the chat hears nothing");

  w.notes.check = async () => ({ slug: NOTES });
  await startQueued(w.deps);
  assert.equal(w.job(first.id).status, "queued", "not asked again at once");
  w.state.now += 60_000;
  assert.equal(await startQueued(w.deps), 1);
  assert.equal(w.job(first.id).status, "running");
  assert.equal(w.job(first.id).launchState, "running");
  assert.equal(w.calls.create.filter((c) => c.id === first.childSessionID).length, 1, "one session");
  assert.equal(w.calls.addWorktree.length, 2, "one worktree each");
  assert.equal(w.calls.send.length, 2);
  assert.equal(w.calls.synth.length, 0);
});

test("notes: an immediate launch that may queue waits in the queue with nothing made; one that may not is refused as before", async () => {
  const w = notesWorld();
  w.notes.check = async () => { throw new Error("database is locked"); };
  const res = await startJob(notesInput(), w.deps);
  assert.deepEqual([res.ok, res.queued, res.position], [true, true, 1]);
  noLaunch(w);
  assert.equal(w.calls.synth.length, 0);

  w.notes.pin = async () => { throw new Error("database is locked"); };
  const now = await startJob(notesInput({ queueIfFull: false, taskBrief: "Other", prompt: "Other", name: "other", title: "Other" }), w.deps);
  assert.deepEqual([now.ok, now.error], [false, NOTES_ERROR]);
  assert.equal(w.calls.send.length, 0);
});

test("notes: a permanent problem ends a queued task as before, with the same message", async () => {
  for (const [label, check, pin] of [
    ["another project's notes", async () => ({ slug: "other-1a2b3c4d5e" }), async () => ({ slug: "other-1a2b3c4d5e" })],
    ["the notes store never started", async () => { throw Object.assign(new Error("down"), { permanent: true }); }, async () => { throw Object.assign(new Error("down"), { permanent: true }); }],
  ]) {
    const w = notesWorld({ running: DEFAULT_MAX_RUNNING_JOBS });
    const queued = (await startJob(notesInput(), w.deps)).job;
    Object.assign(w.notes, { check, pin });
    w.jobs.splice(0, 1);
    await startQueued(w.deps);
    const ended = w.job(queued.id);
    assert.deepEqual([ended.status, ended.endReason, ended.error], ["failed", "never-started", NOTES_ERROR], label);
    assert.equal(w.calls.send.length, 0, label);
    assert.equal(w.calls.synth.length, 1, `${label}: the chat gets its one result`);
  }
});

test("notes: a restart between tries keeps the task waiting, and 24 h is still the limit, with the notes message", async () => {
  const w = notesWorld();
  w.notes.check = hang;
  const a = (await startJob(notesInput(), w.deps)).job;
  const restarted = { ...w.deps }; // the store is all that survives
  w.state.now += 60_000;
  await startQueued(restarted);
  assert.equal(w.job(a.id).status, "queued");
  noLaunch(w);
  w.notes.check = async () => ({ slug: NOTES });
  w.state.now += 60_000;
  assert.equal(await startQueued({ ...w.deps }), 1);
  assert.equal(w.calls.create.length, 1);

  w.notes.check = hang;
  const b = (await startJob(notesInput({ taskBrief: "Other", prompt: "Other", name: "other", title: "Other" }), w.deps)).job;
  w.state.now += QUEUE_MAX_WAIT_MS + 1;
  await startQueued(w.deps);
  assert.deepEqual([w.job(b.id).status, w.job(b.id).error], ["failed", NOTES_ERROR]);
});

test("notes: found at the check but too slow at the send, the launch that was made is kept and sent once by a later pass", async () => {
  const w = notesWorld({ running: DEFAULT_MAX_RUNNING_JOBS });
  const queued = (await startJob(notesInput(), w.deps)).job;
  w.notes.pin = hang;
  w.jobs.splice(0, 1);
  await startQueued(w.deps);
  assert.deepEqual([w.job(queued.id).status, w.job(queued.id).launchState], ["running", "uncertain"]);
  assert.equal(w.calls.send.length, 0);
  assert.equal(w.calls.del.length + w.calls.synth.length, 0);
  await reconcileV2Jobs(w.deps);
  assert.equal(w.job(queued.id).status, "running", "still slow: still waiting");
  w.notes.pin = async () => ({ slug: NOTES });
  await reconcileV2Jobs(w.deps);
  assert.equal(w.job(queued.id).launchState, "running");
  assert.equal(w.calls.send.length, 1);
  assert.deepEqual([w.calls.create.length, w.calls.addWorktree.length, w.calls.window.length], [1, 1, 1]);
});

test("notes: a follow-up round whose notes are slow waits in the queue, then runs once in the task's own session", async () => {
  const w = notesWorld();
  const first = (await startJob(notesInput(), w.deps)).job;
  w.say(first.childSessionID, "done");
  w.finish(first.childSessionID, "succeeded", T0 + 5);
  await reconcileV2Jobs(w.deps);
  assert.equal(w.job(first.id).status, "done");
  w.notes.check = hang;
  const next = await continueJob(first.id, { prompt: "another round", sessionID: PARENT, queueIfFull: true }, w.deps);
  assert.deepEqual([next.ok, next.queued], [true, true], JSON.stringify(next));
  await startQueued(w.deps);
  assert.equal(w.calls.send.length, 1, "only the first round's prompt");

  // the check passes, the send's own lookup doesn't: the round is kept and sent by a later pass
  w.notes.check = async () => ({ slug: NOTES });
  w.notes.pin = hang;
  w.state.now += 60_000;
  await startQueued(w.deps);
  assert.deepEqual([w.job(next.job.id).status, w.job(next.job.id).launchState], ["running", "uncertain"]);
  w.notes.pin = async () => ({ slug: NOTES });
  await reconcileV2Jobs(w.deps);
  assert.equal(w.job(next.job.id).launchState, "running");
  assert.equal(w.calls.send.length, 2);
  assert.equal(w.calls.send[1].sessionId, first.childSessionID);
  assert.equal(w.calls.create.length, 1);
});

test("notes: a held task counts as held only until its retry is due, then newer work queues behind it", async () => {
  const w = notesWorld();
  w.notes.check = hang;
  const held = (await startJob(notesInput(), w.deps)).job;
  const early = await startJob(chatInput({ taskBrief: "Early", prompt: "Early", name: "early", title: "Early" }), w.deps);
  assert.equal(early.queued, undefined, "not due yet: the newer task starts");
  w.state.now += 60_000;
  w.notes.check = async () => ({ slug: NOTES });
  const late = await startJob(chatInput({ taskBrief: "Late", prompt: "Late", name: "late", title: "Late" }), w.deps);
  assert.equal(late.queued, true, "due: the older task goes first");
  await until(() => w.job(held.id).status === "running" && w.job(late.job.id).status === "running");
});

test("notes: once the check passes, a task that stays queued is waiting for a slot again", async () => {
  const w = notesWorld({ running: DEFAULT_MAX_RUNNING_JOBS - 1 });
  w.notes.check = hang;
  const a = (await startJob(notesInput(), w.deps)).job;
  w.state.now += 60_000;
  w.notes.check = async () => {
    w.jobs.push(runningJob(50)); // the last slot goes while the notes are looked up
    return { slug: NOTES };
  };
  await startQueued(w.deps);
  assert.equal(w.job(a.id).status, "queued");
  assert.equal(w.job(a.id).notesRetryAt, undefined);
  w.state.now += QUEUE_MAX_WAIT_MS + 1;
  await startQueued(w.deps);
  assert.equal(w.job(a.id).error, "waited 24 h for a slot");
});

/** A notes world with machines on. `accept` says whether the machine takes what it is asked; `asked` lists what it was asked for. */
function machineNotesWorld(over = {}, { accept = true } = {}) {
  const asked = [];
  const remote = { room: async () => "yes", launch: async (job) => (asked.push(job.id), accept ? { accepted: true, sessionId: job.childSessionID } : { accepted: false, why: "no" }), stop: async () => {}, remove: async () => {} };
  const resolveJobBase = async () => ({ ref: "HEAD", sha: "abc123", source: "local" });
  const w = notesWorld({ ...over, extra: { remote, resolveJobBase } });
  return Object.assign(w, { asked });
}

test("notes, machines on: a full box offers no held task to a machine, at launch or in a pass, until its retry is due and the notes load", async () => {
  const w = machineNotesWorld({ running: DEFAULT_MAX_RUNNING_JOBS });
  w.notes.check = hang;
  const res = await startJob(notesInput({ isolation: "worktree" }), w.deps);
  assert.equal(res.queued, true);
  assert.deepEqual(w.asked, [], "not at launch");

  w.notes.check = async () => ({ slug: NOTES });
  await startQueued(w.deps);
  assert.deepEqual(w.asked, [], "not before its retry is due");

  w.state.now += 60_000;
  w.notes.check = hang;
  await startQueued(w.deps);
  assert.deepEqual(w.asked, [], "due, but the notes still don't load");
  assert.equal(w.job(res.job.id).status, "queued");

  w.state.now += 60_000;
  w.notes.check = async () => ({ slug: NOTES });
  await startQueued(w.deps);
  assert.deepEqual(w.asked, [res.job.id]);
  assert.equal(w.job(res.job.id).status, "running");
});

test("notes, machines on: a task the machine refuses is kept on the box when its notes are slow at the send", async () => {
  const w = machineNotesWorld({}, { accept: false });
  w.notes.pin = hang;
  const res = await startJob(notesInput({ isolation: "worktree" }), w.deps);
  assert.equal(w.asked.length, 0, "the pin failed before the machine was asked");
  assert.deepEqual([res.ok, w.job(res.job?.id)?.status, w.job(res.job?.id)?.launchState], [true, "running", "uncertain"], JSON.stringify(res));
  w.notes.pin = async () => ({ slug: NOTES });
  await reconcileV2Jobs(w.deps);
  assert.equal(w.job(res.job.id).launchState, "running");
  assert.equal(w.calls.send.length, 1);
});

test("notes: a missing project folder is refused at once, never kept waiting", async () => {
  const gone = notesWorld({ extra: { pathExists: async (p) => p !== REPO } });
  gone.notes.check = async () => null;
  gone.notes.pin = async () => null;
  const res = await startJob(notesInput(), gone.deps);
  assert.deepEqual([res.ok, res.queued, res.error], [false, undefined, NOTES_ERROR]);

  // the folder goes between the check and the send
  let there = true;
  const w = notesWorld({ extra: { pathExists: async (p) => p !== REPO || there } });
  w.notes.pin = async () => ((there = false), null);
  const later = await startJob(notesInput(), w.deps);
  assert.deepEqual([later.ok, later.error], [false, NOTES_ERROR]);
  assert.equal(w.calls.send.length, 0);
});

test("notes: a follow-up round that may already have been sent keeps its sent time while the notes can't be checked", async () => {
  const w = notesWorld();
  const first = (await startJob(notesInput(), w.deps)).job;
  w.say(first.childSessionID, "done");
  w.finish(first.childSessionID, "succeeded", T0 + 5);
  await reconcileV2Jobs(w.deps);
  w.state.now += 1000;
  const send = w.deps.sendChildPrompt;
  w.deps.sendChildPrompt = async () => { throw new Error("socket hang up"); }; // no answer: it may have arrived
  const next = await continueJob(first.id, { prompt: "another round", sessionID: PARENT, queueIfFull: true }, w.deps);
  const sentAt = w.job(next.job.id).submittedAt;
  assert.equal(sentAt, w.state.now);
  w.deps.sendChildPrompt = send;
  w.notes.pin = hang;
  w.state.now += 1000;
  await reconcileV2Jobs(w.deps);
  assert.deepEqual([w.job(next.job.id).launchState, w.job(next.job.id).submittedAt], ["uncertain", sentAt]);
});

test("notes: the pass a request-bound launch sets off starts a held task as itself", async (t) => {
  let slow = true;
  const extra = { pinTimeoutMs: 20, checkKnowledgeNotes: () => (slow ? hang() : Promise.resolve({ slug: NOTES })), pinKnowledgeSession: async () => ({ slug: NOTES }) };
  const { w, delivery, body, launch, repo } = await trackedWorld(t, { running: 0, extra });
  const other = await startJob({ ...untracked(repo), knowledgeProject: NOTES, project: { slug: NOTES, name: "Ronda" } }, w.deps);
  assert.equal(other.queued, true);
  slow = false;
  w.state.now += 60_000;
  const reply = await delivery.dispatch({ tool: "agent_handoff", input: body, launch });
  await bothIntact(w, delivery, reply, other.job.id);
});

// ---- a coordinator that is slow or doesn't answer ------------------------------------------------------------------------------

test("a coordinator that doesn't answer: one pass waits for it, no further pass asks, and the box still starts what it can", async (t) => {
  let asked = 0;
  let silent = false;
  const answers = [];
  const { remote, extra } = machines(() => false);
  remote.room = () => (silent ? new Promise((resolve) => (asked++, answers.push(resolve))) : Promise.resolve("no"));
  remote.launch = async () => ({ accepted: false, why: "no answer" });
  const { w, repo } = await trackedWorld(t, { extra });
  const first = await startJob(untracked(repo), w.deps);
  assert.equal(first.queued, true);
  silent = true;
  const waiting = startQueued(w.deps);
  await until(() => asked === 1);
  let second = null;
  void startQueued(w.deps).then((n) => (second = n));
  await until(() => second === 0);
  assert.equal(asked, 1, "the second pass did not queue up behind the first one's question");
  w.jobs.find((j) => j.status === "running").status = "done";
  assert.equal(await startQueued(w.deps), 1);
  assert.equal(w.job(first.job.id).status, "running");
  assert.equal(w.job(first.job.id).place, undefined, "on the box");
  answers[0]("no");
  await waiting;
});

for (const phase of ["whether there is a machine", "the machine itself"]) {
  test(`a request-bound task stopped while the box asks for ${phase}: the launch answers, and no machine stays`, async (t) => {
    let answer;
    const removed = [];
    const stopped = [];
    const { remote, extra } = machines(() => true);
    const ask = (value) => new Promise((resolve) => (answer = () => resolve(value)));
    if (phase === "the machine itself") remote.launch = (job) => ask({ accepted: true, sessionId: job.childSessionID });
    else remote.room = () => ask("yes");
    remote.stop = async (job) => stopped.push(job.status);
    remote.remove = async (job) => removed.push(job.status);
    const { w, store, delivery, body, launch } = await trackedWorld(t, { extra });
    const pending = delivery.dispatch({ tool: "agent_handoff", input: body, launch });
    await until(() => answer);
    const { id } = w.jobs.at(-1);
    assert.equal((await stopJob(id, w.deps)).ok, true);
    answer();
    const reply = await pending;
    assert.equal(reply.ok, false, JSON.stringify(reply));
    assert.equal(reply.launchState, "never_started");
    assert.ok(["never_started", "terminal"].includes(store.resolvePending(reply.operationId).status));
    assert.deepEqual(await delivery.dispatch({ tool: "agent_handoff", input: body, launch }), reply, "a replay starts nothing");
    assert.equal(w.jobs.some((j) => j.status === "running" && j.id === id || j.status === "queued"), false);
    // a run that was made is given up as a running one's (`remove` on "running" abandons it and deletes its machine)
    assert.deepEqual([stopped, removed], [[], phase === "the machine itself" ? ["running"] : []]);
    assert.equal(w.calls.send.length, 0, "nothing was started on the box either");
  });
}

// ---- an agent's default effort (its agent.md): the task's own effort, then the agent's, then the model's ----
const agentWorld = (effort, extra = {}) => effortWorld({ agentEffort: async (key) => (key === "agent-dev" ? effort : null), pathExists: async () => true, ...extra });

test("an agent's default effort goes on a task that names none: handed off, started from its conversation, or a routine run", async () => {
  for (const input of [
    effortInput({ agent: "agent-dev", model: "openai/gpt-a" }),
    effortInput({ agent: "agent-dev", model: GPT_A, startedFrom: "agent-chat" }),
    { ...routineInput({ model: GPT_A }), agent: "agent-dev" },
  ]) {
    const w = agentWorld("high");
    const res = await startJob(input, w.deps);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.deepEqual(w.calls.send[0].model, HIGH);
    assert.equal(res.job.effort, "high");
  }
});

test("the task's own effort beats the agent's; a model level already set and another agent are left alone", async () => {
  const w = agentWorld("high");
  await startJob(effortInput({ agent: "agent-dev", model: "openai/gpt-a", effort: "low" }), w.deps);
  assert.equal(w.calls.send[0].model.variant, "low");
  const v = agentWorld("high");
  await startJob(effortInput({ agent: "agent-dev", model: { ...GPT_A, variant: "low" } }), v.deps);
  assert.equal(v.calls.send[0].model.variant, "low");
  const o = agentWorld("high");
  await startJob(effortInput({ agent: "agent-seo", model: "openai/gpt-a" }), o.deps);
  assert.equal(o.calls.send[0].model.variant, undefined);
});

test("a model without the agent's level runs on the model's default and says so", async () => {
  const w = agentWorld("high");
  const res = await startJob(effortInput({ agent: "agent-dev", model: "openai/gpt-b" }), w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(w.calls.send[0].model.variant, undefined);
  assert.match(res.effortNote, /no effort level "high"/);
});

test("a fix round keeps its task's effort, whatever the agent's default has become", async () => {
  let dflt = "high";
  const w = agentWorld(null, { agentEffort: async () => dflt });
  const first = (await startJob(effortInput({ agent: "agent-dev", model: "openai/gpt-a" }), w.deps)).job;
  await endRound(w, first);
  dflt = "low";
  const next = await continueJob(first.id, { prompt: "again", sessionID: PARENT }, w.deps);
  assert.equal(next.ok, true, JSON.stringify(next));
  assert.equal(w.calls.send[1].model.variant, "high");
});

test("an agent pinned to a fast twin runs on the twin, with its default effort", async () => {
  const models = [...EFFORT_MODELS, { providerID: "openai", id: "gpt-a-fast", variants: [{ id: "high" }] }];
  const w = agentWorld("high", { listModels: async () => models });
  const res = await startJob(effortInput({ agent: "agent-dev", model: "openai/gpt-a-fast" }), w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(w.calls.send[0].model, { providerID: "openai", modelID: "gpt-a-fast", variant: "high" });
});

test("an agent's default effort that can't be checked is left out, and the task still launches", async () => {
  const unreadable = async () => { throw new Error("model list unavailable"); };
  for (const [extra, input] of [
    [{ listModels: unreadable }, { model: GPT_A }],
    [{ listModels: async () => [] }, {}],
    [{ agentEffort: unreadable }, { model: GPT_A }],
  ]) {
    const w = agentWorld("high", extra);
    const res = await startJob(effortInput({ agent: "agent-dev", ...input }), w.deps);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(w.calls.send[0].model?.variant, undefined);
    assert.equal("effort" in res.job, false);
  }
});

test("a queued task with the agent's default effort starts without it when it can't be checked by then", async () => {
  let readable = true;
  const listModels = async () => { if (!readable) throw new Error("model list unavailable"); return EFFORT_MODELS; };
  const w = world({ running: DEFAULT_MAX_RUNNING_JOBS, extra: { listModels, getTaskModel: async () => GPT_A, agentEffort: async () => "high" } });
  const res = await startJob(effortInput({ agent: "agent-dev", model: GPT_A }), w.deps);
  assert.equal(res.queued, true);
  assert.equal(res.job.effort, "high");
  readable = false;
  await stopJob(w.jobs[0].id, w.deps);
  await until(() => w.calls.send.length === 1);
  assert.equal(w.calls.send[0].model.variant, undefined);
  assert.equal(w.job(res.job.id).effort, undefined);
});

test("an effort given for the task is still refused when it can't be checked", async () => {
  const w = agentWorld("high", { listModels: async () => { throw new Error("model list unavailable"); } });
  const res = await startJob(effortInput({ agent: "agent-dev", model: { ...GPT_A }, effort: "low" }), w.deps);
  assert.equal(res.ok, false);
  assert.match(res.error, /Couldn't check effort "low"/);
  noLaunch(w);
});

// ---- a box with its own limit (config.json `maxRunningJobs`) ----

const CONFIG = statePath("config.json");
/** The box's config.json says `value` (undefined: says nothing), until the test ends. */
function boxLimit(t, value) {
  mkdirSync(dirname(CONFIG), { recursive: true });
  writeFileSync(CONFIG, JSON.stringify(value === undefined ? {} : { maxRunningJobs: value }));
  t.after(() => rmSync(CONFIG, { force: true }));
}
/** The limit, and the lines logged while reading it. */
function readLimit() {
  const logged = [];
  return [maxRunningJobs((line) => logged.push(line)), logged];
}

test("a box that sets nothing runs 10, the tracker 8 of them, and nothing is logged", (t) => {
  assert.deepEqual(readLimit(), [10, []]);
  boxLimit(t, undefined);
  assert.deepEqual(readLimit(), [10, []]);
  assert.equal(trackerMaxRunning(), 8);
});

test("an invalid maxRunningJobs leaves 10 and logs one line, once", (t) => {
  for (const bad of [2, 0, -5, 4.5, "7", null, true, {}]) {
    boxLimit(t, 12);
    assert.deepEqual(readLimit(), [12, []]);
    boxLimit(t, bad);
    const [limit, logged] = readLimit();
    assert.equal(limit, 10, String(bad));
    assert.equal(logged.length, 1, String(bad));
    assert.match(logged[0], /maxRunningJobs/);
    assert.deepEqual(readLimit(), [10, []], "not again for the same value");
  }
});

test("a change to the file applies at the next question; a half written file keeps the last value", (t) => {
  boxLimit(t, 3);
  assert.deepEqual([maxRunningJobs(), trackerMaxRunning()], [3, 1]);
  boxLimit(t, 17);
  assert.deepEqual([maxRunningJobs(), trackerMaxRunning()], [17, 15]);
  writeFileSync(CONFIG, '{"maxRunningJ');
  const [limit, logged] = readLimit();
  assert.equal(limit, 17);
  assert.equal(logged.length, 1);
});

test("the config the box serves and saves carries the file's limit, also after an edit under a running server", async (t) => {
  boxLimit(t, 7);
  assert.equal((await local.configGet()).maxRunningJobs, 7);
  boxLimit(t, 4);
  assert.equal((await local.configGet()).maxRunningJobs, 4);
  writeFileSync(CONFIG, JSON.stringify({ maxRunningJobs: 6 }));
  await local.configUpdate({ chatAutoAllow: true });
  assert.equal(JSON.parse(readFileSync(CONFIG, "utf8")).maxRunningJobs, 6, "a save doesn't write an old copy over the edit");
});

test("the box's limit holds at launch: one that may queue waits, one that may not is refused", async (t) => {
  boxLimit(t, 7);
  const w = world({ running: 6 });
  const last = await startJob(chatInput({ taskBrief: "last", prompt: "last", name: "last", title: "Last" }), w.deps);
  assert.equal(last.queued, undefined, JSON.stringify(last));
  const next = await startJob(chatInput(), w.deps);
  assert.equal(next.queued, true, JSON.stringify(next));
  const refused = await startJob(chatInput({ taskBrief: "no queue", prompt: "no queue", name: "no-queue", queueIfFull: undefined }), w.deps);
  assert.deepEqual([refused.ok, refused.error], [false, CAP_ERROR]);
  assert.doesNotMatch(CAP_ERROR, /\d/, "the refusal names no number that could be wrong for this box");
});

test("a lower limit set while more are running leaves them alone, and nothing new starts until there is room", async (t) => {
  const w = world({ running: 10 });
  const queued = (await startJob(chatInput(), w.deps)).job;
  boxLimit(t, 4);
  for (const j of w.jobs.slice(0, 6)) j.status = "done";
  assert.equal(await startQueued(w.deps), 0, "4 still run");
  assert.equal(w.job(queued.id).status, "queued");
  assert.equal(w.jobs.filter((j) => j.status === "running").length, 4, "nothing was stopped");
  w.jobs[6].status = "done";
  assert.equal(await startQueued(w.deps), 1);
  assert.equal(w.job(queued.id).status, "running");
});

test("the box's limit holds at resume and in the tracker's share", async (t) => {
  boxLimit(t, 4);
  const full = world({ running: 4 });
  full.jobs.push(runningJob(300, { status: "paused", pausedAt: T0 }));
  const refused = await resumeJob(full.jobs[4].id, full.deps);
  assert.deepEqual([refused.ok, refused.error, refused.retriable], [false, CAP_ERROR, true]);

  const lane = world({ tracker: 2 });
  lane.jobs.push(pausedTracker(1));
  const resumed = await resumeJob(lane.jobs[2].id, lane.deps);
  assert.deepEqual([resumed.ok, resumed.error], [false, CAP_ERROR]);
  const launched = await startJob(chatInput({ queueIfFull: undefined, model: { providerID: "anthropic", modelID: "claude-haiku-4-5" }, parentSessionID: "ses_tracker", tracker: { itemId: "itm_9", labelId: "lbl_9", label: "needs review", round: 1, dispatchId: "dsp_99", project: "p" } }), lane.deps);
  assert.deepEqual([launched.ok, launched.error], [false, CAP_ERROR]);
  assert.equal((await startJob(chatInput(), lane.deps)).queued, undefined, "a chat's task has the other places");
});

test("the job list carries what the app needs to count the box's places as the box does", async () => {
  const w = world({ running: 4 });
  w.jobs.push(runningJob(400, { noSlot: true, launchState: "placing" }));
  const listed = await listJobs({}, { load: w.deps.load, readAllProgress: async () => ({}) });
  // (as it reaches the app: through JSON)
  const received = JSON.parse(JSON.stringify(listed));
  assert.equal(received.length, 5);
  assert.equal(w.jobs.filter(countsTowardCap).length, 4);
  assert.equal(received.filter(takesBoxSlot).length, 4);
});

// ---- the model a task was named with (spec 2026-12-29-no-auto-model §3) -------

test("a queued task starts on its saved model even if the default changed since", async () => {
  const w = world({ running: DEFAULT_MAX_RUNNING_JOBS });
  await startJob(chatInput({ queueIfFull: true }), w.deps);
  w.deps.configGet = async () => ({ defaultModel: { providerID: "openai", modelID: "another" } });
  await stopJob(w.jobs[0].id, w.deps);
  await until(() => w.calls.send.length === 1);
  assert.deepEqual(w.calls.create[0].model, { providerID: "anthropic", modelID: "claude-haiku-4-5" });
});

test("an unnamed launch, and one whose model is gone, create nothing", async () => {
  const w = world();
  const unnamed = await startJob(chatInput({ model: undefined }), w.deps);
  assert.equal(unnamed.code, "model_required");
  w.deps.modelUnavailable = async () => "Claude Haiku 4.5";
  const gone = await startJob(chatInput({ agentName: "Dev" }), w.deps);
  assert.equal(gone.error, "Claude Haiku 4.5 isn't available any more. Pick another model for Dev.");
  noLaunch(w);
});

test("a forge rule's task runs on the chat's model", () => {
  const model = { providerID: "openai", modelID: "gpt" };
  const launch = forgeLaunch({ prompt: "p", parentSessionID: "s", parentDirectory: "/repo" }, model);
  assert.deepEqual([launch.model, launch.chatModel], [model, true]);
});

test("a follow-up of a task with no recorded model runs on the default, never an unnamed one", async () => {
  const fallback = { providerID: "openai", modelID: "gpt-6-sol" };
  const w = roundWorld({}, { extra: { configGet: async () => ({ defaultModel: fallback }) } });
  assert.equal((await continueJob("fail0001", { prompt: "go on", sessionID: w.jobs[0].parentSessionID, requestedBy: "manta" }, w.deps)).ok, true);
  assert.deepEqual(w.jobs.find((j) => j.continues === "fail0001").launch.model, fallback);
});

/** Claude Haiku is ticked for `on` ("main": chats, "sub": background work) and off for the other; which ticks were asked about is kept. */
function tickedFor(w, on) {
  const asked = [];
  w.deps.modelUnavailable = async (_model, surface) => (asked.push(surface), surface === on ? null : "Claude Haiku 4.5");
  return asked;
}
const GONE = /Claude Haiku 4\.5 isn't available any more/;

test("a task on the chat's own model is held to the chat ticks, any other to the background ones", async () => {
  const w = world();
  const model = chatInput().model;
  tickedFor(w, "main");
  const forge = await startJob(forgeLaunch(chatInput({ model: undefined }), model), w.deps);
  assert.equal(forge.ok, true, forge.error);
  assert.match((await startJob(chatInput({ prompt: "Another task" }), w.deps)).error, GONE);
  tickedFor(w, "sub");
  const plain = await startJob(chatInput({ prompt: "Write the notes", taskBrief: "Write the notes", title: "Write the notes" }), w.deps);
  assert.equal(plain.ok, true, plain.error);
});

/** Ends the task's round well and sends it another. */
async function nextRound(w, from, extra = {}) {
  Object.assign(w.job(from), { status: "done", finishedAt: T0, completionDelivery: "delivered" });
  w.deps.listActiveIds = async () => [];
  w.sessions.get(w.job(from).childSessionID).outcome = "succeeded";
  return continueJob(from, { prompt: `after ${from}`, sessionID: PARENT, requestedBy: "manta", ...extra }, w.deps);
}

test("a task on the chat's own model keeps to the chat ticks while it waits and in later rounds, until a round names a model", async () => {
  const w = world({ running: DEFAULT_MAX_RUNNING_JOBS });
  const model = chatInput().model;
  const asked = tickedFor(w, "main");
  const { id } = (await startJob(forgeLaunch(chatInput({ model: undefined }), model), w.deps)).job;
  await stopJob(w.jobs[0].id, w.deps);
  await until(() => w.calls.send.length === 1);
  assert.deepEqual([...new Set(asked)], ["main"]);
  const next = async (from, extra) => {
    const res = await nextRound(w, from, extra);
    assert.equal(res.ok, true, res.error);
    return res.job.id;
  };
  const second = await next(id);
  assert.equal(w.job(second).chatModel, true);
  w.deps.listModels = async () => [{ providerID: "anthropic", id: "claude-haiku-4-5", name: "Claude Haiku 4.5", status: "active" }];
  const third = await next(second, { model: "anthropic/claude-haiku-4-5" });
  assert.equal(w.job(third).chatModel, undefined, "a named model is a choice for background work");
});

test("a task on the model of an agent's own chat passes on either ticks: at launch, after waiting and in later rounds", async () => {
  for (const on of ["main", "sub", "neither"]) {
    const w = world({ running: DEFAULT_MAX_RUNNING_JOBS });
    Object.assign(w.sessions.get(PARENT), { agent: "agent-dev" });
    // (the list itself is ticked the same way as the saved model's check)
    const key = "anthropic/claude-haiku-4-5";
    w.deps.configGet = async () => ({ ...(on !== "main" ? { deactivatedMainModels: [key] } : {}), ...(on !== "sub" ? { deactivatedSubagents: [key] } : {}) });
    w.deps.listModels = async () => [{ providerID: "anthropic", id: "claude-haiku-4-5", name: "Claude Haiku 4.5", status: "active" }];
    tickedFor(w, on);
    const started = await startJob(forgeLaunch(chatInput({ model: undefined }), chatInput().model), w.deps);
    if (on === "neither") {
      assert.match(started.error, GONE);
      continue;
    }
    assert.equal(started.ok, true, started.error);
    await stopJob(w.jobs[0].id, w.deps);
    await until(() => w.calls.send.length === 1);
    const res = await nextRound(w, started.job.id);
    assert.equal(res.ok, true, res.error);
  }
});

test("a follow-up of a background command is held to the ticks the command was", async () => {
  const followUp = async (on, agent) => {
    const w = world();
    Object.assign(w.sessions.get(PARENT), { agent, model: { providerID: "anthropic", id: "claude-haiku-4-5" } });
    w.deps.runCommandOnChild = async () => {};
    tickedFor(w, on);
    const started = await startCommandJob({ parentSessionID: PARENT, command: "review", arguments: "" }, w.deps);
    assert.equal(started.ok, true, started.error);
    tickedFor(w, on);
    return nextRound(w, w.jobs.at(-1).id);
  };
  for (const [on, agent] of [["main", "build"], ["main", "agent-dev"], ["sub", "agent-dev"]]) {
    const res = await followUp(on, agent);
    assert.equal(res.ok, true, `${on} ${agent}: ${res.error}`);
  }
});

test("a follow-up round whose model is gone is refused by name, and nothing is sent", async () => {
  const w = roundWorld({ launch: { text: "Fix", model: { providerID: "anthropic", modelID: "claude-haiku-4-5" }, messageId: "msg_open" } });
  const asked = tickedFor(w, "main");
  const res = await continueJob("fail0001", { prompt: "go on", sessionID: w.jobs[0].parentSessionID, requestedBy: "manta" }, w.deps);
  assert.deepEqual([res.ok, res.status, res.error], [false, 409, "Claude Haiku 4.5 isn't available any more. Pick another model for this task."]);
  assert.deepEqual(asked, ["sub"]);
  assert.equal(w.jobs.length, 1);
  assert.equal(w.calls.send.length, 0);
});

test("a task queued before launches named a model keeps its place while its model can't be told, then starts on it", async () => {
  const w = world({ running: DEFAULT_MAX_RUNNING_JOBS });
  const { id } = (await startJob(chatInput(), w.deps)).job;
  const old = w.job(id);
  delete old.queued.input.model;
  Object.assign(old, { model: null, requestedModel: null });
  w.deps.pendingModel = async () => { throw new Error("the models aren't all loaded yet"); };
  w.jobs[0].status = "done";
  assert.equal(await startQueued(w.deps), 0);
  assert.equal(w.job(id).status, "queued");
  noLaunch(w);
  w.state.now += 60 * 60 * 1000;
  w.deps.pendingModel = async () => "anthropic/claude-haiku-4-5";
  assert.equal(await startQueued(w.deps), 1);
  assert.deepEqual(w.calls.create[0].model, { providerID: "anthropic", modelID: "claude-haiku-4-5" });
});

// ---- a nearly full disk (tracker #1134) ----

/** A world whose disk is nearly full until `disk.low` is cleared. */
function diskWorld(opts) {
  const disk = { low: true };
  const w = world({ ...opts, extra: { diskShortage: async () => (disk.low ? { directory: "/", freeBytes: 0 } : null) } });
  return { ...w, disk };
}

test("with the disk nearly full a chat's launch waits, makes nothing, and starts once there is room", async () => {
  const w = diskWorld();
  const res = await startJob(chatInput(), w.deps);
  assert.equal(res.queued, true, JSON.stringify(res));
  noLaunch(w);
  assert.equal(w.job(res.job.id).waitReason, "disk");
  assert.equal(await startQueued(w.deps), 0);
  noLaunch(w);
  const [listed] = await listJobs({ sessionID: PARENT }, { load: w.deps.load, readAllProgress: async () => ({}) });
  assert.equal(listed.waiting, "Waiting for disk space");
  w.disk.low = false;
  assert.equal(await startQueued(w.deps), 1);
  assert.equal(w.job(res.job.id).status, "running");
  assert.equal(w.job(res.job.id).waitReason ?? null, null);
});

test("a queued task that waited for a slot doesn't start onto a nearly full disk", async () => {
  const w = diskWorld({ running: DEFAULT_MAX_RUNNING_JOBS });
  w.disk.low = false;
  const res = await startJob(chatInput(), w.deps);
  w.jobs[0].status = "done";
  w.disk.low = true;
  assert.equal(await startQueued(w.deps), 0);
  noLaunch(w);
  assert.equal(w.job(res.job.id).waitReason, "disk");
});

test("a task still waiting after 24 h for disk space ends, and says it was the disk", async () => {
  const w = diskWorld();
  const res = await startJob(chatInput(), w.deps);
  await startQueued(w.deps);
  w.state.now = T0 + QUEUE_MAX_WAIT_MS + 1;
  await startQueued(w.deps);
  assert.equal(w.job(res.job.id).status, "failed");
  assert.equal(w.job(res.job.id).error, "waited 24 h for disk space");
});

test("a launch that can't wait is refused for the disk, not for slots, while the disk is nearly full", async () => {
  const w = diskWorld();
  for (const input of [chatInput({ queueIfFull: false }), chatInput({ tracker: { itemId: "itm_1", labelId: "lbl_1", label: "needs review", round: 1, dispatchId: "dsp_1", project: "p" } })]) {
    const res = await startJob(input, w.deps);
    assert.equal(res.ok, false);
    assert.equal(res.code, "DISK_LOW");
    assert.match(res.error, /disk is nearly full/);
  }
  noLaunch(w);
  assert.equal(w.jobs.length, 0);
});

test("with the disk nearly full a finished task's follow-up round waits too, or is refused when it can't wait", async () => {
  const w = diskWorld();
  w.disk.low = false;
  const first = (await startJob(chatInput(), w.deps)).job;
  Object.assign(w.job(first.id), { status: "done", finishedAt: T0, completionDelivery: "delivered" });
  w.finish(first.childSessionID, "succeeded");
  w.disk.low = true;
  const made = w.calls.addWorktree.length;
  const refused = await continueJob(first.id, { prompt: "more", sessionID: PARENT }, w.deps);
  assert.equal(refused.code, "DISK_LOW", JSON.stringify(refused));
  const res = await continueJob(first.id, { prompt: "more", sessionID: PARENT, queueIfFull: true }, w.deps);
  assert.equal(res.queued, true, JSON.stringify(res));
  assert.equal(w.job(res.job.id).waitReason, "disk");
  assert.equal(await startQueued(w.deps), 0);
  assert.equal(w.calls.addWorktree.length, made);
});

test("once there is room again a task no longer says it waits for disk space, even while every slot is taken", async () => {
  const w = diskWorld({ running: DEFAULT_MAX_RUNNING_JOBS });
  const res = await startJob(chatInput(), w.deps);
  assert.equal(w.job(res.job.id).waitReason, "disk");
  w.disk.low = false;
  assert.equal(await startQueued(w.deps), 0);
  assert.equal(w.job(res.job.id).waitReason ?? null, null);
});
