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
import { readFileSync } from "node:fs";
import { createDelegateEngine, reconcileV2Jobs, settleV2Job, sweepDelegateJobs, startSweeper, loadJobs, saveJobs, _resetLostRuns } from "./delegate.mjs";
import { createJobLiveness } from "./jobLiveness.mjs";
import * as oc from "./opencode.mjs";
import { _setOcTransport, _pooledOcRequest } from "./opencode.mjs";
import http from "node:http";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";

const T0 = 1_700_000_000_000;
const PARENT = "ses_parent";
const childOf = (n) => `ses_child${n}x`.padEnd(36, "0");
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
  const hooks = {}; // `read`: runs at the start of every readSession
  const state = { now: T0 + 1000 };
  const deps = {
    ...(store ? {} : { load: async () => jobs.map((j) => structuredClone(j)), save: async (next) => void jobs.splice(0, jobs.length, ...next.map((j) => structuredClone(j))) }),
    publish: () => {},
    now: () => state.now,
    readSession: async (sid, opts) => {
      signals.push(opts?.signal);
      hooks.read?.(sid);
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
  return { deps, jobs, sessions, hang, failNext, hooks, alwaysUnknown, signals, calls, segments, timers, state, job: (i = 1) => jobs.find((j) => j.id === `job${i}`) };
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
    w.state.now += next[0].ms; // (the timer fires on time)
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
  return { dir, path: join(dir, "delegate-jobs.json"), done: () => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }) };
}

test("retention still runs while a settle read hangs (the settle pass has its own poller)", async () => {
  const s = await fileStore();
  const NOW = T0 + 30 * 86_400_000;
  const w = world(1, { store: s, deps: { storePath: s.path, now: () => NOW, readLimitMs: 300, backupStore: { ensure: async () => ({ ok: true }) } } });
  const old = jobRecord(9, { status: "done", finishedAt: NOW - 8 * 86_400_000, cleanedUp: true, completionDelivery: "delivered" });
  await saveJobs([...w.jobs, old], s.path);
  w.hang.add(childOf(1)); // a read that stays hung well past this test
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
    await new Promise((r) => setTimeout(r, 350)); // the hung read reaches its limit: nothing of this test is still in flight for the next one
    await s.done();
  }
});

test("the settle poller releases an idle job while another job's read keeps timing out", async () => {
  const s = await fileStore();
  const w = world(2, { store: s, deps: { storePath: s.path, readLimitMs: 20, backupStore: { ensure: async () => ({ ok: true }) } } });
  await saveJobs(w.jobs, s.path);
  w.hang.add(childOf(1));
  // The store file shows a job done a moment BEFORE the writer carries on and records how it was settled: the rename finishes on another
  // thread and this poller can read the new file first (it did, on a loaded machine). Hold that moment open, so the test cannot pass
  // by luck of the order: it must wait for the settle record as well as for the file.
  const realRename = fsp.rename;
  fsp.rename = async (from, to) => {
    await realRename(from, to);
    if (String(to) === s.path) await new Promise((r) => setTimeout(r, 100));
  };
  syncBuiltinESMExports();
  const sweeper = startSweeper(w.deps, { intervalMs: 600_000, settleIntervalMs: 30 });
  try {
    const end = Date.now() + 3000;
    let byId = {};
    let segment;
    while (Date.now() < end) {
      byId = Object.fromEntries((await loadJobs(s.path)).map((j) => [j.id, j.status]));
      segment = w.segments.find((x) => x.jobId === "job2");
      if (byId.job2 === "done" && segment) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(byId.job2, "done");
    assert.equal(byId.job1, "running");
    assert.equal(segment?.settledBy, "sweep");
  } finally {
    sweeper.stop();
    await new Promise((r) => setTimeout(r, 150)); // a write still held open above finishes before the real rename is put back
    fsp.rename = realRename;
    syncBuiltinESMExports();
    await s.done();
  }
});

test("the settle pass sees the local worker switched on or off after the poller started", async () => {
  const s = await fileStore();
  let local;
  const w = world(1, { store: s, deps: { storePath: s.path } });
  Object.defineProperty(w.deps, "local", { enumerable: true, get: () => local });
  await saveJobs(w.jobs, s.path);
  const sweeper = startSweeper(w.deps, { intervalMs: 600_000, settleIntervalMs: 20 });
  try {
    let swept = 0;
    local = { sweep: async () => void swept++ };
    await until(() => swept > 0);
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

// ---------------------------------------------------------------------------
// a successful job never loses its result to a timed-out transcript read
// ---------------------------------------------------------------------------

const said = (text) => [{ info: { role: "assistant" }, parts: [{ type: "text", text }] }];

test("a transcript read that times out leaves the successful job running; the re-check reads it and delivers ONE complete result", async () => {
  let reads = 0;
  const w = world(1, { deps: { readLimitMs: 25, listMessages: async () => (++reads === 1 ? new Promise(() => {}) : said("the final answer")) } });
  const engine = createDelegateEngine(w.deps);
  await engine.observeRaw(endEvent(1));
  assert.equal(w.job().status, "running", "not written done with a result that was never read");
  assert.equal(w.job().result, null);
  assert.equal(w.calls.synth.length, 0, "nothing posted yet");
  assert.deepEqual(pending(w).map((t) => t.ms), [15_000], "the re-check will look again");

  w.state.now += 15_000;
  fire(pending(w)[0]);
  await until(() => w.job().status === "done");
  assert.equal(w.job().result, "the final answer");
  assert.equal(w.calls.synth.length, 1, "exactly one delivery");
  assert.ok(w.calls.synth[0].body.text.includes("the final answer"), "and it carries the result");
  await reconcileV2Jobs(w.deps); // the sweep finds nothing left to do
  assert.equal(w.calls.synth.length, 1);
});

test("settle says why it did not finish a job whose transcript could not be read in time", async () => {
  const w = world(1, { deps: { readLimitMs: 25, listMessages: async () => new Promise(() => {}) } });
  const res = await settleV2Job(w.job(), w.deps);
  assert.deepEqual(res, { settled: false, reason: "result-unread" });
  assert.equal(w.job().status, "running");
});

// ---------------------------------------------------------------------------
// the stall rule never beats a successful settle
// ---------------------------------------------------------------------------

const MIN = 60_000;
/** One job whose idle child succeeded, quiet for 17 minutes (past the stall rule's 15). */
function quietWorld(extra = {}) {
  const w = world(1, { deps: extra });
  w.deps.liveness = createJobLiveness({ now: () => w.state.now });
  w.deps.liveness.syncRoots(w.jobs);
  w.deps.liveness.applyReconstruction("job1", w.deps.liveness.get("job1").generation, {});
  w.state.now = T0 + 17 * MIN;
  assert.equal(w.deps.liveness.judgeStall("job1", w.state.now).stalled, true, "the stall rule would end this job");
  return w;
}

test("a settle still reading the transcript wins over the stall rule: the job ends done with its result", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const w = quietWorld({ listMessages: async () => (await gate, said("the final answer")) });
  const settling = settleV2Job(w.job(), w.deps); // reading the transcript, held
  await flush();
  await sweepDelegateJobs(w.deps, { settle: false }); // the stall judgment lands in the middle of it
  assert.equal(w.job().status, "running", "not failed as stalled while its settle is in flight");
  release();
  await settling;
  assert.equal(w.job().status, "done");
  assert.equal(w.job().result, "the final answer");
  assert.equal(w.job().endReason ?? null, null);
  assert.equal(w.calls.synth.length, 1);
});

test("an idle child that succeeded is settled before the stall rule is applied to its job", async () => {
  const w = quietWorld({ listMessages: async () => said("the final answer") });
  await sweepDelegateJobs(w.deps, { settle: false }); // the settle poller has not got to it yet
  assert.equal(w.job().status, "done");
  assert.equal(w.job().result, "the final answer");
  assert.equal(w.calls.synth.length, 1);
});

test("a stalled job whose child is still busy is still failed as stalled", async () => {
  const w = quietWorld({ listActiveIds: async () => [childOf(1)] });
  await sweepDelegateJobs(w.deps, { settle: false });
  assert.equal(w.job().status, "failed");
  assert.equal(w.job().endReason, "stalled");
});

// ---------------------------------------------------------------------------
// the time limit reaches the request itself
// ---------------------------------------------------------------------------

/** A transport that never answers a request and records the signal it was given; resolves `aborted` when that signal fires. */
function hangingTransport() {
  const seen = [];
  _setOcTransport((url, init = {}) => {
    const call = { path: new URL(String(url)).pathname, signal: init.signal, abortedAt: null };
    seen.push(call);
    return new Promise((_, reject) => {
      init.signal?.addEventListener("abort", () => {
        call.abortedAt = Date.now();
        reject(init.signal.reason ?? new Error("aborted"));
      });
    });
  });
  return seen;
}

test("the transcript read the delegate engine makes through the production reader is cancelled at the limit", async (t) => {
  const seen = hangingTransport();
  // The limit runs on a mocked clock: the production reader reads the password file before it sends, and on a loaded machine that read can
  // outlast a real 25 ms limit, which then cancels the read before there is any request to look at.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    // the reader exactly as index.mjs wires it into the delegate engine
    const w = world(1, { deps: { readLimitMs: 25, listMessages: (sid, opts) => oc.listMessages(sid, opts) } });
    const settling = settleV2Job(w.job(), w.deps);
    const sent = () => seen.find((c) => /message/.test(c.path));
    const end = Date.now() + 5000;
    while (!sent() && Date.now() < end) await new Promise((r) => setImmediate(r));
    const read = sent();
    assert.ok(read, "the transcript request went out");
    t.mock.timers.tick(24);
    assert.equal(read.signal?.aborted, false, "still open just before the limit");
    t.mock.timers.tick(1);
    assert.equal(read.signal.aborted, true, "and was aborted when the limit passed, not left holding its socket");
    assert.ok(read.abortedAt != null);
    assert.deepEqual(await settling, { settled: false, reason: "result-unread" });
  } finally {
    _setOcTransport(null);
  }
});

test("an aborted signal cancels the pooled request: the server sees the connection close", async () => {
  let closed;
  const sawClose = new Promise((r) => (closed = r));
  const server = http.createServer((req) => req.on("close", closed)); // never answers
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const ac = new AbortController();
  try {
    const req = _pooledOcRequest(`http://127.0.0.1:${server.address().port}/hang`, { signal: ac.signal });
    req.catch(() => {});
    await new Promise((r) => setTimeout(r, 50));
    ac.abort();
    await assert.rejects(req);
    await Promise.race([sawClose, new Promise((_, rej) => setTimeout(() => rej(new Error("the request was left open")), 2000))]);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test("index.mjs gives the settle path's transcript readers the signal (production wiring)", () => {
  const src = readFileSync(new URL("./index.mjs", import.meta.url), "utf8");
  assert.match(src, /^\s*listMessages: \(sid, opts\) => oc\.listMessages\(sid, opts\),$/m);
  assert.match(src, /^\s*listTailMessages: \(sid, opts\) => oc\.listMessages\(sid, \{ limit: 3, \.\.\.opts \}\),$/m);
});

// ---------------------------------------------------------------------------
// hung reads do not queue up behind each other, and the re-check deadlines do not drift
// ---------------------------------------------------------------------------

test("with nine jobs whose reads hang, the healthy tenth is released after two limits, not nine", async () => {
  const LIMIT = 100;
  const w = world(10, { deps: { readLimitMs: LIMIT } });
  for (let i = 1; i <= 9; i++) w.hang.add(childOf(i));
  const t0 = Date.now();
  const pass = reconcileV2Jobs(w.deps);
  await until(() => w.job(10).status === "done");
  const took = Date.now() - t0;
  await pass;
  assert.ok(took < LIMIT * 5, `released after ${took} ms; one at a time it would wait for nine limits (${LIMIT * 9} ms)`);
  for (let i = 1; i <= 9; i++) assert.equal(w.job(i).status, "running");
});

test("four deliveries that hang do not keep a fifth finished job's slot", async () => {
  let open;
  const gate = new Promise((r) => (open = r)); // the parent answers when the test ends (a delivery in flight is remembered process-wide)
  const w = world(5, { deps: { postSynthetic: async (sid) => (sid === PARENT ? gate : undefined) } });
  w.jobs[4].parentSessionID = "ses_other"; // jobs 1-4 post to the hanging parent; the fifth to another
  try {
    const outcome = await Promise.race([reconcileV2Jobs(w.deps).then(() => "pass-ended"), new Promise((r) => setTimeout(() => r("pass-hung"), 1000))]);
    assert.equal(outcome, "pass-ended", "the settle pass does not wait for a delivery to a parent");
    assert.deepEqual(w.jobs.map((j) => j.status), ["done", "done", "done", "done", "done"]);
    for (let i = 1; i <= 4; i++) assert.equal(w.job(i).completionDelivery, "pending", "a delivery that has not finished stays pending: the retry posts it");
    await until(() => w.job(5).completionDelivery === "delivered");
  } finally {
    open();
    await until(() => w.jobs.every((j) => j.completionDelivery === "delivered"));
  }
});

test("a slow look shortens the wait for the next re-check: they are due 15 s, 45 s, 2 min, 5 min after the event", async () => {
  const w = world(1);
  w.alwaysUnknown.add(childOf(1));
  const engine = createDelegateEngine(w.deps);
  const eventAt = w.state.now;
  await engine.observeRaw(endEvent(1));
  assert.deepEqual(pending(w).map((t) => t.ms), [15_000]);
  w.state.now = eventAt + 15_000;
  w.hooks.read = () => void (w.state.now += 8_000); // this look takes 8 s
  fire(pending(w)[0]);
  await until(() => pending(w).length === 1);
  assert.deepEqual(pending(w).map((t) => t.ms), [22_000], "due at 45 s after the event, 23 s have passed");
});

// ---------------------------------------------------------------------------
// a job known to have ended well is never failed as stalled while its result is unread
// ---------------------------------------------------------------------------

/** The warnings logged while `fn` runs. */
async function withWarnings(fn) {
  const lines = [];
  const orig = console.warn;
  console.warn = (...a) => lines.push(a.join(" "));
  try {
    await fn();
  } finally {
    console.warn = orig;
  }
  return lines;
}

test("result-unread → unknown read → recovery: never failed as stalled, one complete delivery", async () => {
  let readable = false;
  const w = quietWorld({ readLimitMs: 25, listMessages: async () => (readable ? said("the final answer") : new Promise(() => {})) });
  const warns = await withWarnings(async () => {
    assert.deepEqual(await settleV2Job(w.job(), w.deps), { settled: false, reason: "result-unread" });
    assert.equal(w.job().resultUnreadSince, w.state.now, "the record remembers the job ended well (persisted with it)");

    w.alwaysUnknown.add(childOf(1)); // the next look at the session is inconclusive, and the job is long quiet
    await sweepDelegateJobs(w.deps, { settle: false });
    assert.equal(w.job().status, "running", "an unknown read does not turn it into a stalled failure");
    assert.equal(w.job().endReason ?? null, null);

    w.alwaysUnknown.delete(childOf(1));
    w.state.now += 31 * MIN; // still unreadable half an hour later
    assert.equal((await settleV2Job(w.job(), w.deps)).reason, "result-unread");
    w.state.now += MIN;
    assert.equal((await settleV2Job(w.job(), w.deps)).reason, "result-unread");

    readable = true;
    await reconcileV2Jobs(w.deps);
    await until(() => w.calls.synth.length > 0); // (the settle pass frees the slot; the post to the parent follows on its own)
  });
  assert.equal(w.job().status, "done");
  assert.equal(w.job().result, "the final answer");
  assert.equal(w.calls.synth.length, 1, "exactly one delivery");
  assert.ok(w.calls.synth[0].body.text.includes("the final answer"));
  assert.ok(warns.some((l) => /still unread \(held 32 minutes/.test(l)) || warns.some((l) => /still unread \(held 3[12]/.test(l)), "the hold time is in the line");
  assert.equal(warns.filter((l) => /WARNING .* held its slot/.test(l)).length, 1, "the long-hold warning is logged once");
});

test("a result-unread job is still ended by the time limit", async () => {
  const w = quietWorld({ readLimitMs: 25, listMessages: async () => new Promise(() => {}) });
  await withWarnings(() => settleV2Job(w.job(), w.deps));
  assert.equal(w.job().status, "running");
  w.state.now = T0 + 5 * 60 * MIN; // past the 4 h ceiling
  await sweepDelegateJobs(w.deps, { settle: false });
  assert.equal(w.job().status, "failed");
  assert.equal(w.job().endReason, "time-limit");
});

test("an adopted job whose transcript can't be read is ended by the time limit, and its session is left alone", async () => {
  const aborted = [];
  const w = world(1, { deps: { readLimitMs: 25, listMessages: async () => new Promise(() => {}), abortSession: async (sid) => void aborted.push(sid) } });
  Object.assign(w.jobs[0], { origin: "subagent", completionOwner: "opencode" });
  await withWarnings(() => settleV2Job(w.job(), w.deps));
  assert.equal(w.job().status, "running");
  assert.notEqual(w.job().resultUnreadSince, null, "it ended well, and its result is unread");
  w.state.now = T0 + 24 * 60 * MIN; // a day later
  await sweepDelegateJobs(w.deps, { settle: false });
  assert.equal(w.job().status, "failed");
  assert.equal(w.job().endReason, "time-limit");
  assert.deepEqual(aborted, [], "Manta did not start this session, so it does not interrupt it");
});

test("a result-unread job whose child is busy again goes back to the normal stall rule", async () => {
  let active = false;
  const w = quietWorld({ readLimitMs: 25, listMessages: async () => new Promise(() => {}), listActiveIds: async () => (active ? [childOf(1)] : []) });
  await withWarnings(() => settleV2Job(w.job(), w.deps));
  assert.notEqual(w.job().resultUnreadSince, null);
  active = true; // a steered continuation is running
  await settleV2Job(w.job(), w.deps);
  assert.equal(w.job().resultUnreadSince, null);
  await sweepDelegateJobs(w.deps, { settle: false });
  assert.equal(w.job().endReason, "stalled");
});
