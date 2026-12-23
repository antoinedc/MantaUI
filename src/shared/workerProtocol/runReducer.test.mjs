import test from "node:test";
import assert from "node:assert/strict";
import { TIMERS, WAKE_TIMEOUT_MS, UNREACHABLE_GRACE_MS, initialRun, reconcileAction, reduceRun } from "./index.mjs";
import { GIT, OFFER_PARAMS, frame, only, sends, stepWith } from "./testkit.mjs";

const step = stepWith(reduceRun);
const J = { jobId: "job-1", attempt: 1 };
const ids = (epoch) => ({ ...J, epoch });
const fromW = (type, body, workerId = "w1") => ({ ...frame(type, body), workerId });
const cmd = (name, extra = {}) => ({ kind: "cmd", name, ...extra });

function run(...events) {
  let state = initialRun(J);
  const all = [];
  for (const ev of events) {
    const out = step(state, ev);
    state = out.state;
    all.push(out.effects);
  }
  return { state, all, last: all[all.length - 1] };
}
const offered = () => run(cmd("offer", { workerId: "w1", params: OFFER_PARAMS }));
const assigned = () => run(cmd("offer", { workerId: "w1", params: OFFER_PARAMS }), fromW("accept", ids(1)));
const running = () => run(cmd("offer", { workerId: "w1", params: OFFER_PARAMS }), fromW("accept", ids(1)), fromW("job.state", { ...ids(1), state: "running", at: 5 }));
const resultBody = (epoch, outcome = "done") => ({ ...ids(epoch), outcome, endCode: "completed", resultText: "ok", git: GIT, at: 9 });

test("queued ─offer→ offered(w,e): sends the offer and arms the 30 s timer", () => {
  const { state, last } = offered();
  assert.equal(state.status, "offered");
  assert.equal(state.workerId, "w1");
  assert.equal(state.epoch, 1);
  assert.deepEqual(last, [
    { send: { v: 1, type: "offer", body: { ...ids(1), params: OFFER_PARAMS } } },
    { setTimer: { name: "offer", ms: TIMERS.offerTimeoutMs } },
  ]);
});

test("offered ─accept(e)→ assigned: sends start, clears the offer timer", () => {
  const { state, last } = assigned();
  assert.equal(state.status, "assigned");
  assert.deepEqual(last, [{ clearTimer: "offer" }, { send: { v: 1, type: "start", body: ids(1) } }]);
});

test("offered ─decline→ queued with epoch+1", () => {
  const { state, last } = run(cmd("offer", { workerId: "w1", params: OFFER_PARAMS }), fromW("decline", { ...ids(1), reason: "busy" }));
  assert.equal(state.status, "queued");
  assert.equal(state.epoch, 2);
  assert.equal(state.workerId, null);
  assert.deepEqual(last, [{ clearTimer: "offer" }]);
});

test("offered ─30 s timer→ queued with epoch+1, withdraws the lapsed offer", () => {
  const { state, last } = run(cmd("offer", { workerId: "w1", params: OFFER_PARAMS }), { kind: "timer", name: "offer" });
  assert.equal(state.status, "queued");
  assert.equal(state.epoch, 2);
  assert.deepEqual(last, [{ send: { v: 1, type: "withdraw", body: ids(1) } }]);
  assert.deepEqual(state.timers, []);
});

test("offered ─worker gone→ queued with epoch+1", () => {
  const { state, last } = run(cmd("offer", { workerId: "w1", params: OFFER_PARAMS }), cmd("workerGone"));
  assert.equal(state.status, "queued");
  assert.equal(state.epoch, 2);
  assert.deepEqual(last, [{ clearTimer: "offer" }]);
});

test("after the offer lapsed, a late accept of the old epoch is stale: ignored, job.cancel sent, nothing starts", () => {
  const { state, last } = run(
    cmd("offer", { workerId: "w1", params: OFFER_PARAMS }),
    { kind: "timer", name: "offer" },
    fromW("accept", ids(1)),
  );
  assert.equal(state.status, "queued");
  assert.deepEqual(sends(last), [{ v: 1, type: "job.cancel", body: { ...ids(1), mode: "stop", reason: "stale epoch" } }]);
  assert.equal(only(last, "deliverResult").length, 0);
});

test("a re-offer after a lapse uses epoch 2; the two workers' epochs never mix", () => {
  const r = run(
    cmd("offer", { workerId: "w1", params: OFFER_PARAMS }),
    { kind: "timer", name: "offer" },
    cmd("offer", { workerId: "w2", params: OFFER_PARAMS }),
    fromW("accept", ids(1), "w1"), // stale
    fromW("accept", ids(2), "w2"),
  );
  assert.equal(r.state.status, "assigned");
  assert.equal(r.state.workerId, "w2");
  assert.equal(r.state.epoch, 2);
  assert.equal(sends(r.all[3])[0].type, "job.cancel");
  assert.equal(sends(r.last)[0].type, "start");
});

test("an accept for the current epoch from a different worker is ignored", () => {
  const { state, last } = run(cmd("offer", { workerId: "w1", params: OFFER_PARAMS }), fromW("accept", ids(1), "w2"));
  assert.equal(state.status, "offered");
  assert.equal(sends(last).length, 0);
});

test("assigned ─job.state(running)→ running; progress keeps the latest `at`", () => {
  const r = running();
  assert.equal(r.state.status, "running");
  assert.equal(r.last.length, 0);
  const p1 = step(r.state, fromW("job.progress", { ...ids(1), at: 20, lastActivityAt: 19 }));
  const p2 = step(p1.state, fromW("job.progress", { ...ids(1), at: 10, lastActivityAt: 30 }));
  assert.equal(p2.state.lastProgressAt, 20, "older progress does not overwrite");
  assert.equal(p2.state.lastActivityAt, 19);
});

test("assigned|running ─job.result(e)→ terminal with exactly one deliverResult", () => {
  for (const mk of [assigned, running]) {
    const { state } = mk();
    const out = step(state, fromW("job.result", resultBody(1)));
    assert.equal(out.state.status, "terminal");
    assert.equal(out.state.outcome, "done");
    assert.deepEqual(out.effects, [
      { deliverResult: { jobId: "job-1", attempt: 1, epoch: 1, workerId: "w1", outcome: "done", endCode: "completed", endReason: null, resultText: "ok", git: GIT, at: 9, synthetic: false, complete: true, stoppedCommands: [] } },
    ]);
  }
});

test("job.usage is booked once per usageSeq, including a replay after terminal", () => {
  const usage = (n) => fromW("job.usage", { ...ids(1), usageSeq: n, model: "m", tokens: { input: 1, output: 2, reasoning: 5, cacheRead: 3, cacheWrite: 4 }, usd: 0.5 });
  let { state } = running();
  let out = step(state, usage(1));
  assert.equal(only(out.effects, "bookUsage").length, 1);
  assert.deepEqual(only(out.effects, "bookUsage")[0], { jobId: "job-1", attempt: 1, epoch: 1, workerId: "w1", usageSeq: 1, model: "m", tokens: { input: 1, output: 2, reasoning: 5, cacheRead: 3, cacheWrite: 4 }, usd: 0.5 });
  out = step(out.state, usage(1));
  assert.equal(only(out.effects, "bookUsage").length, 0, "duplicate");
  out = step(out.state, usage(2));
  assert.equal(only(out.effects, "bookUsage").length, 1);
  out = step(out.state, fromW("job.result", resultBody(1)));
  out = step(out.state, usage(2));
  assert.equal(only(out.effects, "bookUsage").length, 0);
  out = step(out.state, usage(3));
  assert.equal(only(out.effects, "bookUsage").length, 1, "usage that arrives after the result is still real spend");
});

test("terminal ─late result→ storeLate only (never a second delivery)", () => {
  const { state } = running();
  const done = step(state, fromW("job.result", resultBody(1)));
  const late = step(done.state, fromW("job.result", resultBody(1, "failed")));
  assert.equal(late.state.status, "terminal");
  assert.equal(late.state.outcome, "done");
  assert.equal(late.state.lateReports, 1);
  assert.deepEqual(late.effects.map((e) => Object.keys(e)[0]), ["storeLate"]);
  assert.equal(late.effects[0].storeLate.outcome, "failed");
  assert.equal(late.effects[0].storeLate.workerId, "w1");
    // but not from a worker that never had it
  const foreign = step(done.state, fromW("job.result", resultBody(1), "w2"));
  assert.deepEqual(foreign.effects.map((e) => Object.keys(e)[0]), ["log"]);
  assert.equal(foreign.state.lateReports, 0);
});

test("a result for a stale epoch while the run is live is ignored and answered with job.cancel", () => {
  const r = run(
    cmd("offer", { workerId: "w1", params: OFFER_PARAMS }),
    { kind: "timer", name: "offer" },
    cmd("offer", { workerId: "w2", params: OFFER_PARAMS }),
    fromW("accept", ids(2), "w2"),
    fromW("job.result", resultBody(1)),
  );
  assert.equal(r.state.status, "assigned");
  assert.equal(r.state.resultDelivered, false);
  assert.equal(only(r.last, "deliverResult").length, 0);
  assert.deepEqual(sends(r.last).map((f) => [f.type, f.body.epoch, f.body.mode]), [["job.cancel", 1, "stop"]]);
});

test("any frame with epoch < current: ignored + job.cancel (state, progress, usage)", () => {
  const base = run(cmd("offer", { workerId: "w1", params: OFFER_PARAMS }), { kind: "timer", name: "offer" }).state;
  for (const f of [
    fromW("job.state", { ...ids(1), state: "running", at: 1 }),
    fromW("job.progress", { ...ids(1), at: 1, lastActivityAt: 1 }),
    fromW("job.usage", { ...ids(1), usageSeq: 1, model: "m", tokens: { input: 1, output: 1, reasoning: 5, cacheRead: 0, cacheWrite: 0 } }),
  ]) {
    const out = step(base, f);
    assert.deepEqual(out.state, base);
    assert.equal(sends(out.effects)[0].type, "job.cancel");
    assert.equal(only(out.effects, "bookUsage").length, 0);
  }
});

test("a frame from a future epoch or another job is logged and ignored", () => {
  const { state } = assigned();
  let out = step(state, fromW("job.state", { ...ids(9), state: "running", at: 1 }));
  assert.equal(out.state.status, "assigned");
  assert.equal(out.effects[0].log.level, "error");
  out = step(state, fromW("job.state", { jobId: "other", attempt: 1, epoch: 1, state: "running", at: 1 }));
  assert.equal(out.state.status, "assigned");
  assert.ok(out.effects[0].log);
});

test("terminal: accept/state/progress frames of the live epoch get a job.cancel; decline does not", () => {
  const { state } = running();
  const done = step(state, fromW("job.result", resultBody(1))).state;
  for (const f of [fromW("accept", ids(1)), fromW("job.state", { ...ids(1), state: "running", at: 1 }), fromW("job.progress", { ...ids(1), at: 1, lastActivityAt: 1 })]) {
    assert.equal(sends(step(done, f).effects)[0].type, "job.cancel");
  }
  assert.equal(step(done, fromW("decline", ids(1))).effects.length, 0);
});

test("assigned|running ─stop/pause→ same state + cancelRequested, job.cancel re-sent on every resync until the result", () => {
  for (const mk of [assigned, running]) {
    const before = mk().state;
    let out = step(before, cmd("stop"));
    assert.equal(out.state.status, before.status);
    assert.equal(out.state.cancelRequested, "stop");
    assert.deepEqual(sends(out.effects), [{ v: 1, type: "job.cancel", body: { ...ids(1), mode: "stop", reason: "requested" } }]);
    // pause after stop changes nothing; a second stop sends nothing new
    assert.equal(step(out.state, cmd("pause")).effects.length, 0);
    assert.equal(step(out.state, cmd("stop")).effects.length, 0);
    const re = step(out.state, cmd("resync"));
    assert.deepEqual(sends(re.effects).map((f) => f.type), before.status === "assigned" ? ["start", "job.cancel"] : ["job.cancel"]);
    const fin = step(out.state, fromW("job.result", resultBody(1, "stopped")));
    assert.equal(fin.state.status, "terminal");
    assert.equal(step(fin.state, cmd("resync")).effects.length, 0, "nothing re-sent after the result");
  }
  const p = step(running().state, cmd("pause"));
  assert.equal(p.state.cancelRequested, "pause");
  assert.equal(sends(p.effects)[0].body.mode, "pause");
  assert.equal(step(p.state, cmd("stop")).state.cancelRequested, "stop", "stop upgrades a pause");
});

test("stop/pause before the run started: terminal at once, synthetic result, offer withdrawn", () => {
  let out = step(initialRun(J), cmd("stop", { now: 77 }));
  assert.equal(out.state.status, "terminal");
  assert.deepEqual(out.effects, [{ deliverResult: { jobId: "job-1", attempt: 1, epoch: 1, workerId: null, outcome: "stopped", endCode: "cancelled-before-start", endReason: "stop before start", resultText: "", git: null, at: 77, synthetic: true, complete: false, stoppedCommands: [] } }]);
  out = step(offered().state, cmd("pause"));
  assert.equal(out.state.status, "terminal");
  assert.deepEqual(out.effects.map((e) => Object.keys(e)[0]), ["send", "clearTimer", "deliverResult"]);
  assert.equal(out.effects[0].send.type, "withdraw");
  assert.equal(out.effects[2].deliverResult.outcome, "paused");
  assert.equal(step(out.state, cmd("stop")).effects.length, 0, "stop in terminal does nothing");
});

test("assigned|running ─unreachable > remaining ceiling + 30 min→ terminal(failed 'machine unreachable')", () => {
  const { state } = running();
  const u = step(state, cmd("workerUnreachable", { remainingCeilingMs: 120000 }));
  assert.equal(u.state.status, "running");
  assert.equal(u.state.unreachable, true);
  assert.deepEqual(u.effects, [{ setTimer: { name: "unreachable", ms: 120000 + UNREACHABLE_GRACE_MS } }]);
  const t = step(u.state, { kind: "timer", name: "unreachable", now: 123 });
  assert.equal(t.state.status, "terminal");
  assert.equal(only(t.effects, "deliverResult")[0].outcome, "failed");
  assert.equal(only(t.effects, "deliverResult")[0].endReason, "machine unreachable");
  assert.equal(only(t.effects, "deliverResult")[0].synthetic, true);
  // the worker coming back first cancels it
  const back = step(u.state, cmd("workerReachable"));
  assert.deepEqual(back.effects, [{ clearTimer: "unreachable" }]);
  assert.equal(step(back.state, { kind: "timer", name: "unreachable" }).state.status, "running", "a stale timer does nothing");
  // and the real result after "machine unreachable" is a late report
  const late = step(t.state, fromW("job.result", resultBody(1)));
  assert.equal(only(late.effects, "storeLate").length, 1);
});

test("assigned|running ─worker gone (lost/revoked)→ terminal failed", () => {
  const out = step(running().state, cmd("workerGone", { reason: "revoked" }));
  assert.equal(out.state.status, "terminal");
  assert.equal(only(out.effects, "deliverResult")[0].endReason, "worker revoked");
});

test("waking: queued ─wake→ waking ─offer→ offered", () => {
  const w = step(initialRun(J), cmd("wake", { workerId: "home-1" }));
  assert.equal(w.state.status, "waking");
  assert.deepEqual(w.effects, [{ setTimer: { name: "wake", ms: WAKE_TIMEOUT_MS } }]);
  assert.equal(WAKE_TIMEOUT_MS, 5 * 60 * 1000);
  const o = step(w.state, cmd("offer", { workerId: "home-1", params: OFFER_PARAMS }));
  assert.equal(o.state.status, "offered");
  assert.deepEqual(o.effects.map((e) => Object.keys(e)[0]), ["clearTimer", "send", "setTimer"]);
  assert.equal(o.state.epoch, 1, "no offer was made while waking, so no epoch was burnt");
});

test("waking ─5 min without hello→ queued (same epoch); waking ─worker gone→ queued", () => {
  const w = step(initialRun(J), cmd("wake", { workerId: "home-1" })).state;
  const t = step(w, { kind: "timer", name: "wake" });
  assert.equal(t.state.status, "queued");
  assert.equal(t.state.epoch, 1);
  assert.equal(t.state.workerId, null);
  const g = step(w, cmd("workerGone"));
  assert.equal(g.state.status, "queued");
  assert.deepEqual(g.effects, [{ clearTimer: "wake" }]);
  // and the wake timer that was cleared does nothing if it fires anyway
  assert.equal(step(g.state, { kind: "timer", name: "wake" }).effects.length, 0);
});

test("resync re-sends the offer (offered) and the start (assigned); nothing in queued", () => {
  assert.deepEqual(sends(step(offered().state, cmd("resync")).effects).map((f) => f.type), ["offer"]);
  assert.deepEqual(sends(step(assigned().state, cmd("resync")).effects).map((f) => f.type), ["start"]);
  assert.equal(step(initialRun(J), cmd("resync")).effects.length, 0);
  assert.equal(step(running().state, cmd("resync")).effects.length, 0);
});

test("hello report: a run the worker has no record of — running fails, assigned goes back to queued", () => {
  const r = step(running().state, cmd("helloReport", { reported: null, now: 5 }));
  assert.equal(r.state.status, "terminal");
  assert.equal(only(r.effects, "deliverResult")[0].endReason, "job lost on worker");
  const a = step(assigned().state, cmd("helloReport", { reported: null }));
  assert.equal(a.state.status, "queued");
  assert.equal(a.state.epoch, 2);
  const o = step(offered().state, cmd("helloReport", { reported: null }));
  assert.equal(o.state.status, "offered", "an offer in flight is not lost, just not accepted yet");
  assert.equal(step(running().state, cmd("helloReport", { reported: { epoch: 1, state: "running" } })).effects.length, 0);
});

test("exactly one deliverResult per attempt however frames repeat or interleave", () => {
  const events = [
    cmd("offer", { workerId: "w1", params: OFFER_PARAMS }),
    fromW("accept", ids(1)), fromW("accept", ids(1)),
    fromW("job.result", resultBody(1)), fromW("job.result", resultBody(1)), fromW("job.result", resultBody(1, "failed")),
    cmd("stop"), cmd("workerGone"), { kind: "timer", name: "unreachable" },
  ];
  const r = run(...events);
  assert.equal(r.all.flatMap((e) => only(e, "deliverResult")).length, 1);
});

test("reconcileAction: continue / start / cancel / withdraw", () => {
  const live = (status, epoch = 1) => ({ ...initialRun(J), status, epoch });
  const rep = (epoch, state) => ({ epoch, state });
  assert.equal(reconcileAction(live("assigned"), rep(1, "accepted")), "start");
  assert.equal(reconcileAction(live("assigned"), rep(1, "preparing")), "continue");
  assert.equal(reconcileAction(live("running"), rep(1, "running")), "continue");
  assert.equal(reconcileAction(live("offered"), rep(1, "accepted")), "continue", "the accept is still in the journal");
  assert.equal(reconcileAction(live("queued", 2), rep(1, "accepted")), "withdraw", "offer lapsed, job never started");
  assert.equal(reconcileAction(live("queued", 2), rep(1, "running")), "cancel");
  assert.equal(reconcileAction(live("assigned", 2), rep(1, "preparing")), "cancel", "stale epoch");
  assert.equal(reconcileAction(live("assigned", 2), rep(1, "reported")), "continue", "its result will arrive as a late/ignored report");
  assert.equal(reconcileAction(live("running"), rep(1, "retained")), "report", "it ended, and this store never got the result");
  assert.equal(reconcileAction(live("terminal"), rep(1, "retained")), "continue");
  assert.equal(reconcileAction(live("assigned"), rep(2, "running")), "cancel", "from the future");
  assert.equal(reconcileAction(live("terminal"), rep(1, "running")), "cancel");
  assert.equal(reconcileAction(live("terminal"), rep(1, "reported")), "continue");
});

test("reducer is pure: input state untouched, unknown cmd logs", () => {
  const s = Object.freeze({ ...initialRun(J), timers: Object.freeze([]), holders: Object.freeze({}) });
  const out = step(s, cmd("offer", { workerId: "w1", params: OFFER_PARAMS }));
  assert.equal(s.status, "queued");
  assert.equal(out.state.status, "offered");
  assert.ok(step(s, cmd("dance")).effects[0].log);
  assert.ok(step(s, { kind: "bogus" }).effects[0].log);
  assert.equal(step(s, { kind: "tick", now: 1 }).effects.length, 0);
});

test("a frame counts only from the worker its epoch was offered to", () => {
  const before = running().state;
  for (const f of [fromW("job.result", resultBody(1), "w2"), fromW("job.usage", { ...ids(1), usageSeq: 1, model: "m", tokens: { input: 1, output: 1, reasoning: 5, cacheRead: 0, cacheWrite: 0 } }, "w2"), { ...frame("job.result", resultBody(1)) }]) {
    const out = step(before, f);
    assert.deepEqual(out.state, before);
    assert.deepEqual(out.effects.map((e) => Object.keys(e)[0]), ["log"]);
  }
});

test("a machine that is gone ends the run at once; a stop or pause that was asked for is still what the user gets", () => {
  const gone = (state) => only(step(state, cmd("workerGone", { reason: "machine deleted" })).effects, "deliverResult")[0];
  assert.deepEqual([gone(running().state).outcome, gone(running().state).endCode], ["failed", "machine-lost"]);
  assert.equal(gone(step(running().state, cmd("stop")).state).outcome, "stopped");
  assert.equal(gone(step(running().state, cmd("pause")).state).outcome, "paused");
});

test("restore after a coordinator restart arms the timers the state says were running", () => {
  assert.deepEqual(step(offered().state, cmd("restore")).effects, [{ setTimer: { name: "offer", ms: TIMERS.offerTimeoutMs } }]);
  const u = step(running().state, cmd("workerUnreachable", { remainingCeilingMs: 1000 })).state;
  assert.deepEqual(step(u, cmd("restore")).effects, [{ setTimer: { name: "unreachable", ms: 1000 + UNREACHABLE_GRACE_MS } }]);
  assert.deepEqual(step(running().state, cmd("restore")).effects, []);
});
