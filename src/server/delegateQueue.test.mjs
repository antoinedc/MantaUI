// A launch a chat asked for that finds the box full is QUEUED, not refused (spec docs/reviews/2026-12-14-slots-queue-needs-you-topics.md §C / Brief C):
//  - the record is `queued` (no child, worktree or window, no slot) and the tool answer carries its place in line;
//  - a slot freeing starts the oldest one through the ordinary launch, with the ids it was given, and its result goes to the asking chat once;
//  - the same brief asked again is the same record; stopping one removes it and posts nothing;
//  - it survives a restart, waits on the budget, fails after 24 h with one result, and a request-bound one keeps its reservation;
//  - the tracker may hold at most 8 slots and never takes a slot a queued chat task waits for.
// Every opencode / tmux / git call is a fake over one in-memory world; nothing live.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { jobStoreFakes, listProjectsFake, windowFakes, sayAndFinish, timelineFakes } from "./fixtures/delegateWorldFakes.mjs";
import { startJob, startQueued, startSweeper, sweepDelegateJobs, deleteJob, loadJobs, saveJobs, stopJob, stopOwnedJob, createDelegateEngine, listJobs, MAX_RUNNING_JOBS, CAP_ERROR, QUEUE_MAX_WAIT_MS, TRACKER_MAX_RUNNING, queuePositionOf } from "./delegate.mjs";
import { createRequestStore } from "./requests/store.mjs";
import { createRequestDelivery } from "./requests/delivery.mjs";
import { MODES } from "../shared/autonomyShared.mjs";
import { delegateStopResponse } from "./delegateRoute.mjs";
import { waitingWords, ordinal } from "../shared/jobQueue.mjs";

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
  const sessions = new Map([[PARENT, { id: PARENT, directory: REPO, agent: "build" }]]);
  const active = new Set();
  const inboxes = new Map();
  const timelines = new Map();
  const messages = new Map();
  const windows = [{ index: 0, opencodeSessionId: PARENT, paneCurrentPath: REPO }];
  for (const j of jobs) {
    // the seeded jobs are really going: their sessions are busy, so a settle pass leaves them running
    sessions.set(j.childSessionID, { id: j.childSessionID, parentID: OTHER, directory: REPO, agent: "build" });
    active.add(j.childSessionID);
  }
  const state = { now: T0, nextWindow: 5, git: true };
  const published = [];
  const deps = {
    getWindowOption: async () => "job",
    sleep: async () => {},
    ...jobStoreFakes({ jobs, state }),
    publish: (e) => published.push(e),
    listProjects: listProjectsFake({ windows, cwd: REPO }),
    newWindow: async (i) => {
      calls.window.push(i);
      const idx = state.nextWindow++;
      windows.push({ index: idx, opencodeSessionId: i.existingSessionId, paneCurrentPath: i.cwd });
      return { sessionId: i.existingSessionId, windowIndex: idx };
    },
    ...windowFakes({ calls, windows }),
    gitAddWorktree: async ({ name }) => (calls.addWorktree.push(name), { path: `/wt/${name}`, branch: `job/${name}` }),
    gitRemoveWorktree: async () => ({ removed: true }),
    gitRun: async (args) => {
      if (args.includes("rev-parse")) return { stdout: "abc123\n" };
      if (args.includes("diff")) return { stdout: "a.txt\n" };
      return { stdout: "" };
    },
    readSession: async (sid) => {
      const s = sessions.get(sid);
      return s ? { state: "found", session: structuredClone(s) } : { state: "missing" };
    },
    listActiveIds: async () => [...active],
    listChildSessions: async () => [],
    ...timelineFakes({ timelines, inboxes }),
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
    postSynthetic: async (sid, body) => void calls.synth.push({ sid, body }),
    listMessages: async (sid) => messages.get(sid) ?? [],
    clearProgress: async () => {},
    openCommandWindows: () => [],
    abortSession: async (sid) => void calls.abort.push(sid),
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
const chatInput = (extra = {}) => ({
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
  const w = world({ running: MAX_RUNNING_JOBS });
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
  assert.equal(w.jobs.filter((j) => j.status === "running").length, MAX_RUNNING_JOBS, "a queued record holds no slot");
  assert.equal("queued" in res.job, false, "the stored input stays on the box");
});

test("without queueIfFull a full box still refuses with the cap error (the tracker, the inbox, the forge)", async () => {
  const w = world({ running: MAX_RUNNING_JOBS });
  const res = await startJob(chatInput({ queueIfFull: undefined }), w.deps);
  assert.deepEqual([res.ok, res.error], [false, CAP_ERROR]);
  assert.equal(w.jobs.some((j) => j.status === "queued"), false);
});

test("the 10th job's end starts the queued one with the same ids, and its result reaches the asking chat once", async () => {
  const w = world({ running: MAX_RUNNING_JOBS });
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
  assert.equal(w.jobs.filter((j) => j.status === "running").length, MAX_RUNNING_JOBS, "it took the slot that freed");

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
  const w = world({ running: MAX_RUNNING_JOBS });
  const first = (await startJob(chatInput(), w.deps)).job;
  w.state.now += 1000;
  const second = (await startJob(chatInput({ taskBrief: "Other work", prompt: "Other work", name: "other", title: "Other", parentSessionID: PARENT, parentDirectory: "/elsewhere" }), w.deps)).job;
  assert.equal(queuePositionOf(w.jobs, first.id), 1);
  assert.equal(queuePositionOf(w.jobs, second.id), 2);
  await stopJob(w.jobs[0].id, w.deps);
  await until(() => w.job(first.id)?.status === "running");
  assert.equal(w.job(second.id).status, "queued", "one slot freed, one task started");
  await stopJob(w.jobs[1].id, w.deps);
  await until(() => w.job(second.id)?.status === "running");
});

test("the same brief asked again by the same chat is the same record, with its place in line", async () => {
  const w = world({ running: MAX_RUNNING_JOBS });
  const one = await startJob(chatInput(), w.deps);
  const again = await startJob(chatInput({ prompt: "Fix the parser\n\n---\nproject notes (a retry prompt)" }), w.deps);
  assert.equal(again.ok, true);
  assert.equal(again.queued, true);
  assert.equal(again.job.id, one.job.id, "the same job");
  assert.equal(again.position, 1);
  assert.equal(w.jobs.filter((j) => j.status === "queued").length, 1, "never queued twice");
  // another chat's identical brief is its own task: its result goes to its own chat
  const other = await startJob(chatInput({ parentSessionID: "ses_third" }), w.deps);
  assert.notEqual(other.job.id, one.job.id);
  assert.equal(other.position, 2);
});

test("a writer's handoff asked again while it waits is not asked of the user again: no second approval card", async () => {
  const w = world({ running: MAX_RUNNING_JOBS });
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

test("stopping a queued job removes it and posts nothing; a second stop is refused", async () => {
  const w = world({ running: MAX_RUNNING_JOBS });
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
  const w = world({ running: MAX_RUNNING_JOBS });
  const orphan = (await startJob(chatInput(), w.deps)).job;
  const other = (await startJob(chatInput({ parentSessionID: "ses_alive", taskBrief: "Second", prompt: "Second", name: "second" }), w.deps)).job;
  w.deps.sessionExists = async (sid) => sid !== PARENT;
  await sweepDelegateJobs(w.deps);
  assert.equal(w.job(orphan.id), undefined, "nobody is left to report to");
  assert.equal(w.job(other.id).status, "queued");
  assert.deepEqual(await deleteJob(other.id, w.deps), { ok: true });
  assert.equal(w.job(other.id), undefined);
  assert.equal(w.calls.synth.length, 0);
  noLaunch(w);
});

test("the stop route says a queued task never started", async () => {
  const engine = { stopOwnedJob: async () => ({ ok: true, queued: true }) };
  const listMessages = async () => [{ info: { id: "msg_1", role: "assistant" }, parts: [{ type: "tool", tool: "delegate_stop", callID: "call_1", state: { status: "running", input: { id: "abcdef01" } } }] }];
  const out = await delegateStopResponse(engine, "abcdef01", { sessionID: PARENT, messageID: "msg_1", callID: "call_1" }, { listMessages });
  assert.deepEqual(out, { status: 200, body: { ok: true, queued: true } });
});

test("queued records survive a restart and start at boot when slots are free", async () => {
  const w = world({ running: MAX_RUNNING_JOBS });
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
  const w = world({ running: MAX_RUNNING_JOBS });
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
  const w = world({ tracker: TRACKER_MAX_RUNNING });
  const trackerInput = (n) => ({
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
  assert.equal(w.jobs.filter((j) => j.status === "running").length, TRACKER_MAX_RUNNING + 1);

  // fewer tracker tasks, but a chat task waiting for a slot: the tracker does not jump it
  const v = world({ running: MAX_RUNNING_JOBS });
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
  const w = world({ running: MAX_RUNNING_JOBS, extra: { queuedStartGate: async (rec) => (asked.push(rec.id), gate) } });
  const queued = (await startJob(chatInput(), w.deps)).job;
  w.jobs[0].status = "done";
  assert.equal(await startQueued(w.deps), 0);
  assert.deepEqual(asked, [queued.id], "the budget is asked when the task is about to start");
  assert.equal(w.job(queued.id).status, "queued");
  assert.equal(w.job(queued.id).waitReason, "budget");
  assert.equal(w.job(queued.id).waitDetail, "the daily budget is spent");
  noLaunch(w);
  const [row] = await listJobs({ sessionID: PARENT }, { load: async () => structuredClone(w.jobs), readProgress: async () => null });
  assert.equal(row.waiting, "Waiting for the background budget");
  Object.assign(gate, { ok: true, reason: undefined });
  assert.equal(await startQueued(w.deps), 1);
  assert.equal(w.job(queued.id).status, "running");
  assert.equal(w.job(queued.id).waitReason, undefined, "the wait is over");
});

test("a record that waited 24 h ends failed and the asking chat gets that one result", async () => {
  const w = world({ running: MAX_RUNNING_JOBS });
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
  const w = world({ running: MAX_RUNNING_JOBS });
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
  const w = world({ running: MAX_RUNNING_JOBS });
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
  const w = world({ running: MAX_RUNNING_JOBS });
  const input = chatInput({ specialist: true, autonomyFlags: { writer: true, handoff: true }, autonomy: { load: async () => MODES.balanced, check: () => null } });
  const queued = (await startJob(input, w.deps)).job;
  w.jobs[0].status = "done";
  await startQueued(w.deps);
  assert.equal(w.job(queued.id).status, "queued");
  noLaunch(w);
});

test("delegate_list rows say where a queued task stands: its place among all queued work", async () => {
  const w = world({ running: MAX_RUNNING_JOBS });
  const a = (await startJob(chatInput(), w.deps)).job;
  w.state.now += 5;
  const b = (await startJob(chatInput({ parentSessionID: "ses_third", taskBrief: "B", prompt: "B", name: "b" }), w.deps)).job;
  const rows = await listJobs({ sessionID: "ses_third" }, { load: async () => structuredClone(w.jobs), readProgress: async () => null });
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

async function trackedWorld(t) {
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
  const delivery = createRequestDelivery({ store, path: join(root, "state.sqlite"), listMessages: async () => messages, warn: () => {}, isLed: async (sid) => sid === PARENT, snapshotRoot: join(root, "snapshots"), repositoryOf: async () => ({ slug: "pilot-1234567890", canonicalId: "path:synthetic" }) });
  t.after(() => { delivery.close(); store.close(); });
  store.classify({ sessionId: PARENT, messageId: "human", intents: [{ kind: "new", span: { start: 0, end: 14, quote: source.quote }, title: "Fix the parser" }] });
  const w = world({ running: MAX_RUNNING_JOBS, requestDelivery: delivery, extra: { gitAddWorktree: async () => ({ path: repo, branch: "job/x" }) } });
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
