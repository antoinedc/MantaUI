import test from "node:test";
import assert from "node:assert/strict";
import { LOST_AFTER_MS, TIMERS, WAKE_TIMEOUT_MS, initialWorker, reduceWorker } from "./index.mjs";
import { frame, only, sends, stepWith } from "./testkit.mjs";

const step = stepWith(reduceWorker);
const cmd = (name, extra = {}) => ({ kind: "cmd", name, ...extra });
const hello = (now, workerId = "w1") => ({ ...frame("hello", { protocol: 1, build: "1.4.0", workerId, capacity: { slots: 2, ptys: 4 } }), now });
const tick = (now) => ({ kind: "tick", now });

function online(now = 1000) {
  return step(initialWorker({ workerId: "w1", kind: "byo" }), hello(now)).state;
}
const names = (effects) => only(effects, "workerEvent").map((e) => e.name);

test("creating → booting → online (hello)", () => {
  let s = initialWorker({ workerId: "w1", kind: "freestyle-home" });
  assert.equal(s.status, "creating");
  s = step(s, cmd("created")).state;
  assert.equal(s.status, "booting");
  const out = step(s, hello(1000));
  assert.equal(out.state.status, "online");
  assert.equal(out.state.lastFrameAt, 1000);
  assert.deepEqual(out.state.capacity, { slots: 2, ptys: 4 });
  assert.deepEqual(out.effects, [{ workerEvent: { name: "online", workerId: "w1" } }]);
});

test("a BYO/local worker's first hello takes it straight from creating to online", () => {
  assert.equal(online().status, "online");
});

test("hello from another worker id is refused as unknown", () => {
  const out = step(initialWorker({ workerId: "w1", kind: "byo" }), hello(1, "w9"));
  assert.equal(out.state.status, "creating");
  assert.deepEqual(sends(out.effects), [{ v: 1, type: "refuse", body: { reason: "unknown" } }]);
  assert.deepEqual(only(out.effects, "close"), [{ code: 4401, reason: "unknown" }]);
});

test("online ↔ idle: worker.idle parks it, other traffic or a command wakes it", () => {
  let s = online();
  let out = step(s, { ...frame("worker.idle", { idleSince: 5 }), now: 2000 });
  assert.equal(out.state.status, "idle");
  assert.deepEqual(names(out.effects), ["idle"]);
  assert.equal(step(out.state, { ...frame("claim", { free: 1 }), now: 2500 }).state.status, "online");
  assert.equal(step(out.state, cmd("assigned")).state.status, "online");
  assert.equal(step(out.state, { ...frame("ping", { t: 1 }), now: 2500 }).state.status, "idle", "a ping is not work");
  s = out.state;
  assert.equal(step(s, { ...frame("worker.idle", { idleSince: 6 }), now: 3000 }).effects.length, 0, "idle while idle: nothing new");
});

test("online|idle ─45 s silence→ unreachable ─hello→ online", () => {
  for (const idle of [false, true]) {
    let s = online(1000);
    if (idle) s = step(s, { ...frame("worker.idle", { idleSince: 1 }), now: 1000 }).state;
    let out = step(s, tick(1000 + TIMERS.deadAfterMs - 1));
    assert.notEqual(out.state.status, "unreachable");
    out = step(s, tick(1000 + TIMERS.deadAfterMs));
    assert.equal(out.state.status, "unreachable");
    assert.equal(out.state.unreachableSince, 1000 + TIMERS.deadAfterMs);
    assert.deepEqual(names(out.effects), ["unreachable"]);
    out = step(out.state, hello(70000));
    assert.equal(out.state.status, "online");
    assert.equal(out.state.unreachableSince, null);
    assert.deepEqual(names(out.effects), ["online"]);
  }
});

test("frames from an unreachable worker that did not say hello first are ignored", () => {
  const u = step(online(1000), tick(50000)).state;
  const out = step(u, { ...frame("claim", { free: 1 }), now: 51000 });
  assert.equal(out.state.status, "unreachable");
  assert.ok(out.effects[0].log);
});

test("heartbeat: ping after 15 s without frames, then at most one per 15 s; a ping is answered with a pong", () => {
  const s = online(0);
  assert.equal(step(s, tick(14999)).effects.length, 0);
  let out = step(s, tick(15000));
  assert.deepEqual(sends(out.effects), [{ v: 1, type: "ping", body: { t: 15000 } }]);
  out = step(out.state, tick(16000));
  assert.equal(out.effects.length, 0);
  out = step(out.state, tick(30000));
  assert.equal(sends(out.effects).length, 1);
  const pong = step(s, { ...frame("ping", { t: 77 }), now: 100 });
  assert.deepEqual(sends(pong.effects), [{ v: 1, type: "pong", body: { t: 77 } }]);
  assert.equal(pong.state.lastFrameAt, 100);
  assert.equal(step(step(s, tick(15000)).state, { ...frame("pong", { t: 1 }), now: 15500 }).state.lastFrameAt, 15500);
});

test("unreachable ─24 h→ lost; task VMs use their own deadline (ceiling + 30 min)", () => {
  const u = step(online(0), tick(TIMERS.deadAfterMs)).state;
  let out = step(u, tick(TIMERS.deadAfterMs + LOST_AFTER_MS - 1));
  assert.equal(out.state.status, "unreachable");
  out = step(u, tick(TIMERS.deadAfterMs + LOST_AFTER_MS));
  assert.equal(out.state.status, "lost");
  assert.deepEqual(names(out.effects), ["lost"]);
  const task = initialWorker({ workerId: "w1", kind: "freestyle-task", lostAfterMs: 3600000 + 1800000 });
  const t = step(step(task, hello(0)).state, tick(TIMERS.deadAfterMs)).state;
  assert.equal(step(t, tick(TIMERS.deadAfterMs + 5400000)).state.status, "lost");
  assert.equal(step(t, tick(TIMERS.deadAfterMs + 5399999)).state.status, "unreachable");
  assert.equal(step(out.state, tick(1e12)).effects.length, 0, "lost stays lost");
});

test("online|idle → pausing → paused → waking → online; a wake that gets no hello in 5 min is unreachable", () => {
  let s = online();
  s = step(s, cmd("pause")).state;
  assert.equal(s.status, "pausing");
  s = step(s, cmd("paused")).state;
  assert.equal(s.status, "paused");
  assert.equal(step(s, tick(1e9)).effects.length, 0, "a paused worker is not 'silent'");
  const w = step(s, cmd("wake"));
  assert.equal(w.state.status, "waking");
  assert.deepEqual(w.effects, [{ setTimer: { name: "wake", ms: WAKE_TIMEOUT_MS } }]);
  const up = step(w.state, hello(5000));
  assert.equal(up.state.status, "online");
  assert.deepEqual(up.effects, [{ clearTimer: "wake" }, { workerEvent: { name: "online", workerId: "w1" } }]);
  const late = step(w.state, { kind: "timer", name: "wake", now: 400000 });
  assert.equal(late.state.status, "unreachable");
  assert.equal(late.state.unreachableSince, 400000);
  assert.deepEqual(names(late.effects), ["unreachable"]);
  assert.equal(step(s, cmd("wake")).state.status, "waking");
  assert.equal(step(online(), cmd("wake")).state.status, "online", "wake only applies to a paused worker");
  assert.equal(step(online(), cmd("paused")).state.status, "online");
});

test("any ─revoke→ revoked: revoke frame out, and from then on only a refusal (I5)", () => {
  for (const mk of [() => initialWorker({ workerId: "w1", kind: "byo" }), online, () => step(online(), cmd("pause")).state, () => step(online(), tick(60000)).state]) {
    const out = step(mk(), cmd("revoke", { reason: "removed by owner" }));
    assert.equal(out.state.status, "revoked");
    assert.deepEqual(sends(out.effects), [{ v: 1, type: "revoke", body: { reason: "removed by owner" } }]);
    assert.deepEqual(names(out.effects), ["revoked"]);
    const again = step(out.state, hello(9000));
    assert.equal(again.state.status, "revoked");
    assert.deepEqual(sends(again.effects), [{ v: 1, type: "refuse", body: { reason: "revoked" } }]);
    assert.deepEqual(only(again.effects, "close"), [{ code: 4401, reason: "revoked" }]);
    assert.equal(step(out.state, { ...frame("claim", { free: 1 }), now: 9100 }).effects.length, 0);
    assert.equal(step(out.state, tick(1e12)).state.status, "revoked");
    assert.equal(step(out.state, cmd("revoke")).effects.length, 0, "revoking twice is a no-op");
  }
  assert.deepEqual(sends(step(online(), cmd("revoke")).effects), [{ v: 1, type: "revoke", body: {} }]);
});

test("purity and unknown input", () => {
  const s = Object.freeze({ ...initialWorker({ workerId: "w1", kind: "byo" }), timers: Object.freeze([]) });
  assert.equal(step(s, hello(1)).state.status, "online");
  assert.equal(s.status, "creating");
  assert.ok(step(s, cmd("dance")).effects[0].log);
  assert.ok(step(s, { kind: "bogus" }).effects[0].log);
});
