// A finished background job releases its slot promptly, even while opencode is slow (spec docs/reviews/2026-12-14-slots-queue-needs-you-topics.md §D / Brief D1):
//  - every opencode read on the settle path has a time limit, so a hung read is "unknown", not a hang;
//  - an inconclusive event-path settle is looked at again alone (15 s / 45 s / 2 min / 5 min after the event);
//  - the settle pass runs on its own 30 s poller, apart from delivery retries, cleanup and retention.
// Every opencode / tmux / git call is a fake; the only file is a throwaway job store.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDelegateEngine, reconcileV2Jobs, settleV2Job, startSweeper, loadJobs, saveJobs, _resetLostRuns } from "./delegate.mjs";

const T0 = 1_700_000_000_000;
const PARENT = "ses_parent";
const childOf = (n) => `ses_child${n}`.padEnd(36, "0");
const flush = async (n = 30) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};
const until = async (pred, ms = 3000) => {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error("condition not reached in time");
    await new Promise((r) => setTimeout(r, 5));
  }
};

beforeEach(() => _resetLostRuns());

function jobRecord(n, over = {}) {
  return {
    id: `job${n}`,
    name: `task-${n}`,
    prompt: "Do it",
    parentSessionID: PARENT,
    parentDirectory: "/repo",
    childSessionID: childOf(n),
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
    launch: { text: "Do it", model: null, messageId: "msg_open" },
    cleanedUp: null,
    ...over,
  };
}

/** Jobs 1..n, each with an idle child that ended well. `hang` / `failNext` shape what readSession does for a child. */
function world(n = 1, { store = null, deps: extra = {} } = {}) {
  const jobs = Array.from({ length: n }, (_, i) => jobRecord(i + 1));
  const sessions = new Map(jobs.map((j) => [j.childSessionID, { id: j.childSessionID, parentID: PARENT, directory: "/repo", outcome: "succeeded", time: { created: T0, updated: T0 + 500, idle: T0 + 500 } }]));
  const hang = new Set(); // child ids whose readSession never answers
  const failNext = new Set(); // child ids whose NEXT readSession rejects
  const alwaysUnknown = new Set();
  const signals = [];
  const calls = { synth: [] };
  const segments = [];
  const timers = [];
  const state = { now: T0 + 1000 };
  const deps = {
    ...(store ? {} : { load: async () => jobs.map((j) => structuredClone(j)), save: async (next) => void jobs.splice(0, jobs.length, ...next.map((j) => structuredClone(j))) }),
    publish: () => {},
    now: () => state.now,
    readSession: async (sid, opts) => {
      signals.push(opts?.signal);
      if (hang.has(sid)) return new Promise(() => {});
      if (failNext.delete(sid)) throw new Error("socket hang up");
      if (alwaysUnknown.has(sid)) return { state: "unknown" };
      const s = sessions.get(sid);
      return s ? { state: "found", session: structuredClone(s) } : { state: "missing" };
    },
    listActiveIds: async () => [],
    listChildSessions: async () => [],
    listPermissions: async () => [],
    listQuestions: async () => [],
    listRawTimeline: async (sid, { type } = {}) => (!type || type === "user" ? [{ type: "user", id: "msg_open" }] : []),
    listInbox: async () => [],
    listMessages: async () => [],
    clearProgress: async () => {},
    postSynthetic: async (sid, body) => void calls.synth.push({ sid, body }),
    deliver: async () => ({ delivered: true }),
    isCtoConversationSession: async () => false,
    openCommandWindows: () => [],
    listProjects: async () => [],
    killWindow: async () => {},
    replacementChain: (sid) => [sid],
    sessionExists: async () => true,
    livenessLog: { appendSegment: async (e) => void segments.push(e) },
    setTimer: (fn, ms) => (timers.push({ fn, ms, cleared: false }), timers.length - 1),
    clearTimer: (h) => {
      if (timers[h]) timers[h].cleared = true;
    },
    oc: {},
    ...extra,
  };
  return { deps, jobs, sessions, hang, failNext, alwaysUnknown, signals, calls, segments, timers, state, job: (i = 1) => jobs.find((j) => j.id === `job${i}`) };
}

const endEvent = (n) => ({ type: "session.execution.succeeded", data: { sessionID: childOf(n) } });
const pending = (w) => w.timers.filter((t) => !t.cleared);
/** The timer's moment arrives. */
const fire = (t) => {
  t.cleared = true;
  t.fn();
};

// ---------------------------------------------------------------------------
// the time limit
// ---------------------------------------------------------------------------

test("a read that hangs past the limit is 'unknown', not a hang — and its request is aborted", async () => {
  const w = world(1, { deps: { readLimitMs: 25 } });
  w.hang.add(childOf(1));
  const t0 = Date.now();
  const res = await settleV2Job(w.job(), w.deps);
  assert.deepEqual(res, { settled: false, reason: "unknown" });
  assert.ok(Date.now() - t0 < 2000, "returned after the limit, not after the (never) answer");
  assert.equal(w.job().status, "running");
  assert.equal(w.signals.at(-1)?.aborted, true, "the stalled request is cancelled, not left holding a socket");
});

test("a fast read is untouched by the limit", async () => {
  const w = world(1, { deps: { readLimitMs: 25 } });
  const res = await settleV2Job(w.job(), w.deps);
  assert.equal(res.settled, true);
  assert.equal(w.job().status, "done");
});

test("one job whose readSession never answers does not stop the pass settling the others", async () => {
  const w = world(2, { deps: { readLimitMs: 25 } });
  w.hang.add(childOf(1));
  await reconcileV2Jobs(w.deps);
  assert.equal(w.job(1).status, "running", "the stalled one stays running (unknown)");
  assert.equal(w.job(2).status, "done", "the idle one is released in the same pass");
});

// ---------------------------------------------------------------------------
// the re-check after an inconclusive event-path settle
// ---------------------------------------------------------------------------

test("an event whose readSession rejects once is settled by the 15 s re-check", async () => {
  const w = world(1);
  const engine = createDelegateEngine(w.deps);
  w.failNext.add(childOf(1));
  await engine.observeRaw(endEvent(1));
  assert.equal(w.job().status, "running", "the event's own settle could not read the session");
  assert.deepEqual(pending(w).map((t) => t.ms), [15_000]);

  fire(pending(w)[0]); // 15 s later
  await until(() => w.job().status === "done");
  assert.equal(w.calls.synth.length, 1, "one result posted to the parent");
  assert.equal(w.segments.at(-1).settledBy, "recheck");
  assert.equal(w.segments.at(-1).idleAt, T0 + 500, "the child's idle time is on the liveness line");
  assert.equal(pending(w).length, 0, "nothing is left queued once it settled");
});

test("an event that settles at once says so on the liveness line and queues nothing", async () => {
  const w = world(1);
  const engine = createDelegateEngine(w.deps);
  await engine.observeRaw(endEvent(1));
  assert.equal(w.job().status, "done");
  assert.equal(w.segments.at(-1).settledBy, "event");
  assert.equal(w.timers.length, 0);
});

test("re-checks come 15 s, 45 s, 2 min and 5 min after the event, then stop (the sweep is the backstop)", async () => {
  const w = world(1);
  w.alwaysUnknown.add(childOf(1));
  const engine = createDelegateEngine(w.deps);
  await engine.observeRaw(endEvent(1));
  const gaps = [];
  for (let i = 0; i < 6; i++) {
    const next = pending(w);
    if (next.length === 0) break;
    assert.equal(next.length, 1, "one chain per job");
    gaps.push(next[0].ms);
    fire(next[0]);
    await flush();
  }
  assert.deepEqual(gaps, [15_000, 30_000, 75_000, 180_000]);
  assert.deepEqual(gaps.reduce((acc, g) => [...acc, (acc.at(-1) ?? 0) + g], []), [15_000, 45_000, 120_000, 300_000]);
  assert.equal(w.job().status, "running");
  assert.equal(pending(w).length, 0);
});

test("a job still busy at the event is not re-checked (its own end event will come)", async () => {
  const w = world(1, { deps: { listActiveIds: async () => [childOf(1)] } });
  const engine = createDelegateEngine(w.deps);
  await engine.observeRaw(endEvent(1));
  assert.equal(w.timers.length, 0);
});

test("a re-check that finds the job already ended does nothing", async () => {
  const w = world(1);
  const engine = createDelegateEngine(w.deps);
  w.failNext.add(childOf(1));
  await engine.observeRaw(endEvent(1));
  await reconcileV2Jobs(w.deps); // the sweep got there first
  assert.equal(w.job().status, "done");
  fire(pending(w)[0]);
  await flush();
  assert.equal(w.calls.synth.length, 1, "still exactly one result");
  assert.equal(pending(w).length, 0);
});

// ---------------------------------------------------------------------------
// the settle poller
// ---------------------------------------------------------------------------

async function fileStore() {
  const dir = await mkdtemp(join(tmpdir(), "delegate-settle-"));
  return { dir, path: join(dir, "delegate-jobs.json"), done: () => rm(dir, { recursive: true, force: true }) };
}

test("retention still runs while a settle read hangs (the settle pass has its own poller)", async () => {
  const s = await fileStore();
  const NOW = T0 + 30 * 86_400_000;
  const w = world(1, { store: s, deps: { storePath: s.path, now: () => NOW, readLimitMs: 60_000, backupStore: { ensure: async () => ({ ok: true }) } } });
  const old = jobRecord(9, { status: "done", finishedAt: NOW - 8 * 86_400_000, cleanedUp: true, completionDelivery: "delivered" });
  await saveJobs([...w.jobs, old], s.path);
  w.hang.add(childOf(1)); // a read that stays hung for a minute
  const sweeper = startSweeper(w.deps, { intervalMs: 20, settleIntervalMs: 20 });
  try {
    const end = Date.now() + 3000;
    let ids = [];
    while (Date.now() < end) {
      ids = (await loadJobs(s.path)).map((j) => j.id);
      if (!ids.includes("job9")) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.deepEqual(ids, ["job1"], "the 8-day-old record was pruned although the settle read never answered");
  } finally {
    sweeper.stop();
    await s.done();
  }
});

test("the settle poller releases an idle job while another job's read keeps timing out", async () => {
  const s = await fileStore();
  const w = world(2, { store: s, deps: { storePath: s.path, readLimitMs: 20, backupStore: { ensure: async () => ({ ok: true }) } } });
  await saveJobs(w.jobs, s.path);
  w.hang.add(childOf(1));
  const sweeper = startSweeper(w.deps, { intervalMs: 600_000, settleIntervalMs: 30 });
  try {
    const end = Date.now() + 3000;
    let byId = {};
    while (Date.now() < end) {
      byId = Object.fromEntries((await loadJobs(s.path)).map((j) => [j.id, j.status]));
      if (byId.job2 === "done") break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(byId.job2, "done");
    assert.equal(byId.job1, "running");
    assert.equal(w.segments.find((x) => x.jobId === "job2")?.settledBy, "sweep");
  } finally {
    sweeper.stop();
    await s.done();
  }
});

test("a settle pass longer than a minute is logged with its duration and job count", async () => {
  const s = await fileStore();
  let clock = T0;
  const w = world(1, { store: s, deps: { storePath: s.path, now: () => (clock += 61_000) } });
  await saveJobs(w.jobs, s.path);
  const warns = [];
  const orig = console.warn;
  console.warn = (...a) => warns.push(a.join(" "));
  const sweeper = startSweeper(w.deps, { intervalMs: 600_000, settleIntervalMs: 600_000 });
  try {
    await until(() => warns.some((m) => /settle pass took \d+s \(1 jobs\)/.test(m)));
  } finally {
    console.warn = orig;
    sweeper.stop();
    await s.done();
  }
});
