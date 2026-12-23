import test from "node:test";
import assert from "node:assert/strict";
import { JOB_RETAIN_MS, TIMERS, helloEntry, holdsSlot, initialJob, jobKey, reduceJob, respondToOffer, supersededBy } from "./index.mjs";
import { GIT, frame, only, sends, stepWith } from "./testkit.mjs";

const step = stepWith(reduceJob);
const K = { jobId: "job-1", attempt: 1, epoch: 2 };
const cmd = (name, extra = {}) => ({ kind: "cmd", name, now: 100, ...extra });
const fr = (type, body = K) => ({ ...frame(type, body), now: 100 });

function drive(...events) {
  let state = initialJob(K);
  let effects = [];
  for (const ev of events) ({ state, effects } = step(state, ev));
  return { state, effects };
}
const to = {
  preparing: () => drive(fr("start")),
  launching: () => drive(fr("start"), cmd("prepared")),
  running: () => drive(fr("start"), cmd("prepared"), cmd("launched")),
};
const stateFrames = (effects) => sends(effects).filter((f) => f.type === "job.state").map((f) => f.body.state);

test("respondToOffer: accept when a slot is free (holds it), decline busy otherwise", () => {
  const a = respondToOffer(K, { free: 1 });
  assert.equal(a.state.status, "accepted");
  assert.equal(holdsSlot(a.state), true);
  assert.deepEqual(a.effects, [{ send: { v: 1, type: "accept", body: K } }]);
  const d = respondToOffer(K, { free: 0 });
  assert.equal(d.state, null);
  assert.deepEqual(d.effects, [{ send: { v: 1, type: "decline", body: { ...K, reason: "busy" } } }]);
});

test("accepted ─start→ preparing → launching → running, a job.state frame at each step", () => {
  let r = drive(fr("start"));
  assert.equal(r.state.status, "preparing");
  assert.deepEqual(stateFrames(r.effects), ["preparing"]);
  assert.deepEqual(only(r.effects, "run"), [{ step: "prepare", ...K }]);
  r = drive(fr("start"), cmd("prepared"));
  assert.equal(r.state.status, "launching");
  assert.deepEqual(stateFrames(r.effects), ["launching"]);
  assert.deepEqual(only(r.effects, "run"), [{ step: "launch", ...K }]);
  r = to.running();
  assert.equal(r.state.status, "running");
  assert.deepEqual(stateFrames(r.effects), ["running"]);
  assert.equal(sends(r.effects)[0].body.at, 100, "at comes from the event clock");
});

test("duplicate start, start for another epoch, and start in later states are ignored", () => {
  const p = to.preparing().state;
  assert.equal(step(p, fr("start")).effects.length, 0);
  const a = initialJob(K);
  assert.equal(step(a, fr("start", { ...K, epoch: 1 })).state.status, "accepted");
  assert.equal(step(a, fr("start", { ...K, jobId: "other" })).state.status, "accepted");
  assert.equal(step(to.running().state, fr("start")).effects.length, 0);
});

test("running ─outcome→ finishing(push, last parts) ─finished→ reported with job.result", () => {
  let r = drive(fr("start"), cmd("prepared"), cmd("launched"), cmd("outcome", { outcome: "done", resultText: "all green" }));
  assert.equal(r.state.status, "finishing");
  assert.deepEqual(stateFrames(r.effects), ["finishing"]);
  assert.deepEqual(only(r.effects, "run"), [{ step: "finish", ...K }]);
  r = step(r.state, cmd("finished", { git: GIT }));
  assert.equal(r.state.status, "reported");
  assert.deepEqual(r.effects, [{ send: { v: 1, type: "job.result", body: { ...K, outcome: "done", endCode: "completed", resultText: "all green", git: GIT, at: 100 } } }]);
  assert.equal(holdsSlot(r.state), false, "the slot is free once the result is reported");
});

test("running ─limit→ stopping (abort first) → finishing: time limits are timed_out, budgets stopped", () => {
  for (const [which, outcome, endCode] of [["ceiling", "timed_out", "time-limit"], ["stall", "timed_out", "stalled"], ["tokens", "stopped", "token-limit"], ["usd", "stopped", "usd-limit"]]) {
    let r = step(to.running().state, cmd("limit", { which }));
    assert.equal(r.state.status, "stopping");
    assert.deepEqual(only(r.effects, "run").map((x) => x.step), ["abort"], "nothing is delivered while the engine still writes");
    assert.equal(step(r.state, fr("job.cancel", { ...K, mode: "stop" })).effects.length, 0);
    r = step(r.state, cmd("aborted", { stoppedCommands: [{ id: "s", command: "npm test", startedAt: 1 }] }));
    assert.equal(r.state.status, "finishing");
    const f = sends(step(r.state, cmd("finished", { git: GIT })).effects)[0].body;
    assert.deepEqual([f.outcome, f.endCode, f.stoppedCommands.length], [outcome, endCode, 1]);
  }
});

test("job.cancel(stop) → stopping → finishing(stopped) → reported(stopped)", () => {
  for (const mk of [to.preparing, to.launching, to.running]) {
    let r = step(mk().state, fr("job.cancel", { ...K, mode: "stop" }));
    assert.equal(r.state.status, "stopping");
    assert.deepEqual(stateFrames(r.effects), ["stopping"]);
    assert.deepEqual(only(r.effects, "run"), [{ step: "abort", ...K }]);
    r = step(r.state, cmd("aborted"));
    assert.equal(r.state.status, "finishing");
    r = step(r.state, cmd("finished", { git: GIT }));
    assert.equal(sends(r.effects)[0].body.outcome, "stopped");
  }
});

test("job.cancel(pause) → pausing (next tool boundary) → finishing(paused) → reported(paused)", () => {
  let r = step(to.running().state, fr("job.cancel", { ...K, mode: "pause" }));
  assert.equal(r.state.status, "pausing");
  assert.deepEqual(stateFrames(r.effects), ["pausing"]);
  assert.deepEqual(only(r.effects, "run"), [{ step: "pauseAtBoundary", ...K }]);
  r = step(r.state, cmd("boundary"));
  assert.equal(r.state.status, "finishing");
  r = step(r.state, cmd("finished", { git: GIT }));
  assert.equal(sends(r.effects)[0].body.outcome, "paused");
});

test("cancel details: stop upgrades a pause; pause never downgrades a stop; repeats and late cancels are ignored", () => {
  const pausing = step(to.running().state, fr("job.cancel", { ...K, mode: "pause" })).state;
  const up = step(pausing, fr("job.cancel", { ...K, mode: "stop" }));
  assert.equal(up.state.status, "stopping");
  assert.equal(step(up.state, fr("job.cancel", { ...K, mode: "pause" })).effects.length, 0);
  assert.equal(step(up.state, fr("job.cancel", { ...K, mode: "stop" })).effects.length, 0);
  const fin = step(to.running().state, cmd("outcome", { outcome: "done" })).state;
  assert.equal(step(fin, fr("job.cancel", { ...K, mode: "stop" })).effects.length, 0, "already finishing");
  assert.equal(step(to.running().state, fr("job.cancel", { ...K, epoch: 1, mode: "stop" })).state.status, "running", "another epoch's cancel");
});

test("job.cancel before start: reports stopped/paused at once with an empty git block (nothing to push)", () => {
  for (const [mode, outcome] of [["stop", "stopped"], ["pause", "paused"]]) {
    const r = step(initialJob(K), fr("job.cancel", { ...K, mode }));
    assert.equal(r.state.status, "reported");
    assert.deepEqual(sends(r.effects)[0].body, {
      ...K, outcome, endCode: "cancelled-before-start", resultText: "", git: { branch: null, baseSha: null, headSha: null, delivered: false, commits: 0, uncommitted: { count: 0, paths: [] } }, at: 100,
    });
  }
});

test("the engine died: a running task is cut off; one being stopped or paused ends as asked; before launch it doesn't matter", () => {
  const end = (state) => sends(step(step(state, cmd("opencodeLost")).state, cmd("finished", { git: GIT })).effects)[0]?.body;
  for (const mk of [to.launching, to.running]) assert.deepEqual([end(mk().state).outcome, end(mk().state).endCode], ["failed", "engine-lost"]);
  assert.equal(end(step(to.running().state, fr("job.cancel", { ...K, mode: "stop" })).state).outcome, "stopped");
  assert.equal(end(step(to.running().state, fr("job.cancel", { ...K, mode: "pause" })).state).outcome, "paused");
  assert.equal(step(to.preparing().state, cmd("opencodeLost")).state.status, "preparing");
  assert.equal(step(initialJob(K), cmd("opencodeLost")).state.status, "accepted");
});

test("recover: every state asks again for the step it owes; with the engine lost a running task ends", () => {
  const steps = (state, engine) => only(step(state, cmd("recover", { engine })).effects, "run").map((x) => x.step);
  const stopping = step(to.running().state, fr("job.cancel", { ...K, mode: "stop" })).state;
  const pausing = step(to.running().state, fr("job.cancel", { ...K, mode: "pause" })).state;
  const finishing = step(to.running().state, cmd("outcome", { outcome: "done" })).state;
  assert.deepEqual([to.preparing().state, to.launching().state, to.running().state, stopping, pausing, finishing].map((x) => steps(x, "alive")[0]), ["prepare", "launch", "observe", "abort", "pauseAtBoundary", "finish"]);
  assert.deepEqual([to.preparing().state, to.launching().state, to.running().state, stopping, pausing, finishing].map((x) => steps(x, "lost")), [["prepare"], ["finish"], ["finish"], ["finish"], ["finish"], ["finish"]]);
  assert.deepEqual(steps(initialJob(K), "lost"), []);
});

test("report: a worker that kept its ended task sends the result again", () => {
  let r = drive(fr("start"), cmd("prepared"), cmd("launched"), cmd("outcome", { outcome: "done", resultText: "x" }), cmd("finished", { git: GIT }));
  const first = sends(r.effects)[0];
  r = step(step(r.state, cmd("journaled", { frameType: "job.result", seq: 12 })).state, cmd("ack", { ack: 12 }));
  assert.equal(r.state.status, "retained");
  r = step(r.state, fr("welcome", { reconcile: [{ ...K, action: "report" }] }));
  assert.equal(r.state.status, "reported");
  assert.deepEqual(sends(r.effects), [first]);
});

test("reported ─ack→ retained ─GC→ gone", () => {
  let r = drive(fr("start"), cmd("prepared"), cmd("launched"), cmd("outcome", { outcome: "done" }), cmd("finished", { git: GIT }), cmd("journaled", { frameType: "job.result", seq: 12 }));
  assert.equal(r.state.resultSeq, 12);
  r = step(r.state, cmd("ack", { ack: 11 }));
  assert.equal(r.state.status, "reported", "ack below the result's seq does not release it");
  r = step(r.state, cmd("ack", { ack: 12 }));
  assert.equal(r.state.status, "retained");
  assert.deepEqual(r.effects, [{ setTimer: { name: "gc", ms: JOB_RETAIN_MS } }]);
  r = step(r.state, { kind: "timer", name: "gc" });
  assert.equal(r.state.status, "gone");
  assert.equal(helloEntry(r.state), null);
});

test("no start within 120 s of a welcome that doesn't list it → discarded", () => {
  const welcome = (reconcile) => fr("welcome", { ack: 0, serverTime: 1, desired: { build: "1.0.0", sha256: "x", url: "u" }, accept: { min: "1.0.0", max: "2.0.0" }, timers: { heartbeatMs: 1, deadAfterMs: 1, idleAfterMs: 1 }, reconcile });
  let r = step(initialJob(K), welcome([]));
  assert.deepEqual(r.effects, [{ setTimer: { name: "start", ms: TIMERS.startAfterWelcomeMs } }]);
  const lapsed = step(r.state, { kind: "timer", name: "start" });
  assert.equal(lapsed.state.status, "discarded");
  assert.equal(holdsSlot(lapsed.state), false);
  // a welcome that lists it with `continue` clears the timer; with `start` it starts; with `withdraw`/`cancel` it goes
  r = step(r.state, welcome([{ ...K, action: "continue" }]));
  assert.deepEqual(r.effects, [{ clearTimer: "start" }]);
  assert.equal(step(r.state, { kind: "timer", name: "start" }).state.status, "accepted", "stale timer");
  assert.equal(step(initialJob(K), welcome([{ ...K, action: "start" }])).state.status, "preparing");
  assert.equal(step(initialJob(K), welcome([{ ...K, action: "withdraw" }])).state.status, "discarded");
  assert.equal(step(initialJob(K), welcome([{ ...K, action: "cancel" }])).state.status, "reported");
  // a listed entry for a different epoch is not this job
  assert.equal(step(initialJob(K), welcome([{ ...K, epoch: 1, action: "start" }])).state.status, "accepted");
  // a running job is not affected by welcomes, except a reconcile `cancel`
  assert.equal(step(to.running().state, welcome([])).effects.length, 0);
  assert.equal(step(to.running().state, welcome([{ ...K, action: "continue" }])).effects.length, 0);
  assert.equal(step(to.running().state, welcome([{ ...K, action: "cancel" }])).state.status, "stopping");
});

test("a start arriving before the timer fires cancels the discard", () => {
  const armed = { ...initialJob(K), timers: ["start"] };
  const r = step(armed, fr("start"));
  assert.equal(r.state.status, "preparing");
  assert.deepEqual(only(r.effects, "clearTimer"), ["start"]);
});

test("withdraw: accepted → discarded (no result); later states ignore it", () => {
  const r = step(initialJob(K), fr("withdraw"));
  assert.equal(r.state.status, "discarded");
  assert.equal(sends(r.effects).length, 0);
  assert.equal(step(to.running().state, fr("withdraw")).state.status, "running");
});

test("job.limits is passed on to the daemon", () => {
  const r = step(to.running().state, fr("job.limits", { ...K, limits: { ceilingMs: 5 } }));
  assert.deepEqual(only(r.effects, "run"), [{ step: "setLimits", ...K, limits: { ceilingMs: 5 } }]);
});

test("slots: only held statuses count; hello entries list everything still owed to the coordinator", () => {
  const statuses = ["accepted", "preparing", "launching", "running", "pausing", "stopping", "finishing"];
  for (const s of statuses) assert.equal(holdsSlot({ status: s }), true, s);
  for (const s of ["reported", "retained", "discarded", "gone"]) assert.equal(holdsSlot({ status: s }), false, s);
  assert.deepEqual(helloEntry({ ...K, status: "reported" }), { ...K, state: "reported" });
  assert.equal(helloEntry({ ...K, status: "discarded" }), null);
  assert.equal(jobKey(K), "job-1:1:2");
});

test("a new offer at a higher epoch supersedes accepted-but-unstarted entries of the same attempt", () => {
  const jobs = {
    [jobKey({ ...K, epoch: 1 })]: initialJob({ ...K, epoch: 1 }),
    [jobKey({ ...K, epoch: 2 })]: { ...initialJob({ ...K, epoch: 2 }), status: "running" },
    [jobKey({ jobId: "other", attempt: 1, epoch: 1 })]: initialJob({ jobId: "other", attempt: 1, epoch: 1 }),
  };
  const out = supersededBy({ ...K, epoch: 3 }, jobs);
  assert.deepEqual(out.map((o) => o.key), ["job-1:1:1"]);
  assert.equal(step(jobs["job-1:1:1"], out[0].event).state.status, "discarded");
});

test("purity and unknown input", () => {
  const s = Object.freeze({ ...initialJob(K), timers: Object.freeze([]) });
  assert.equal(step(s, fr("start")).state.status, "preparing");
  assert.equal(s.status, "accepted");
  assert.ok(step(s, cmd("dance")).effects[0].log);
  assert.equal(step(s, cmd("finished", { git: GIT })).effects.length, 0, "finished before finishing is ignored");
});
