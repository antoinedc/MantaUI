// The lock screen card (iPhone app spec C5, and the box half of C7): a fake clock and a fake gateway.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createActivityPush } from "./activityPush.mjs";
import { createFleetHint } from "./fleetHints.mjs";
import { createStreamInterpreter } from "./streamInterp.mjs";
import { buildHandlers } from "./rpc.mjs";

const T0 = 1_800_000_000_000;
const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const TOKEN = "ab".repeat(32);

function clock() {
  const c = { t: T0, timers: new Set() };
  c.now = () => c.t;
  c.setTimer = (fn, ms) => { const timer = { fn, at: c.t + ms, unref() {} }; c.timers.add(timer); return timer; };
  c.clearTimer = (timer) => c.timers.delete(timer);
  return c;
}

function world(t, { state = {}, gateway = null, file = null, c = clock() } = {}) {
  const dir = file ? null : mkdtempSync(join(tmpdir(), "activity-"));
  const path = file ?? join(dir, "activity-tokens.json");
  const w = { c, path, sent: [], warns: [], reads: 0, held: 0, quiet: false, state: { needs: 0, ready: 0, running: 1, finished: 0, ...state } };
  w.reply = gateway ?? ((body) => ({ status: 200, results: body.tokens.map((token) => ({ token, ok: true, prune: false })) }));
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    w.sent.push({ url, auth: init.headers.authorization, at: c.t, ...body });
    w.held += 1;
    const out = await Promise.resolve(w.reply(body, init)).finally(() => { w.held -= 1; });
    return { ok: out.status === 200, status: out.status, json: async () => ({ results: out.results }) };
  };
  w.push = createActivityPush({
    path, now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer, fetchImpl, gatewayBase: "http://gw",
    identity: async () => ({ box_id: "box1", gateway_token: "gw-secret" }),
    overview: async () => { w.reads += 1; return { overview: { v: 1, at: c.t, ...w.state }, quiet: w.quiet }; },
    log: () => {}, warn: (...a) => w.warns.push(a.join(" ")),
  });
  // the pass and its sends are done, writes included, however slow the disk is (only a send the gateway holds is not waited for)
  const flush = async () => {
    let done = false;
    const settled = w.push.settled().finally(() => { done = true; });
    for (let held = 0; !done && held < 10; held = w.held ? held + 1 : 0) await Promise.race([settled, new Promise((r) => setTimeout(r, 3))]);
  };
  /** Runs every timer due in the next `ms`, in order, letting each pass and its sends finish. */
  w.advance = async (ms) => {
    const end = c.t + ms;
    for (;;) {
      await flush();
      const [next] = [...c.timers].sort((a, b) => a.at - b.at);
      if (!next || next.at > end) break;
      c.timers.delete(next);
      c.t = Math.max(c.t, next.at);
      next.fn();
    }
    c.t = end;
    await flush();
  };
  w.register = async (over = {}) => { const out = await w.push.register({ activityId: "act-1", token: TOKEN, startedAt: c.t, ...over }); await w.advance(0); return out; };
  w.change = async (next) => { Object.assign(w.state, next); w.push.observe({ kind: "work.changed" }); await w.advance(0); };
  w.stored = () => JSON.parse(readFileSync(path, "utf8"));
  t.after(() => { w.push.stop(); if (dir) rmSync(dir, { recursive: true, force: true }); });
  return w;
}

test("a registered card is sent its state, with `staleAt` in Unix seconds and everything else in milliseconds", async (t) => {
  const w = world(t, { state: { needs: 1 } });
  assert.deepEqual(await w.register(), { ok: true });
  assert.equal(w.sent.length, 1);
  const [s] = w.sent;
  assert.deepEqual([s.url, s.auth, s.box_id, s.tokens, s.event], ["http://gw/push-activity", "Bearer gw-secret", "box1", [TOKEN], "update"]);
  assert.equal(s.staleAt, T0 / 1000 + 1800);
  assert.equal("dismissAt" in s, false);
  assert.equal(s.state.at, T0);
  assert.equal(s.priority, 10);
  const [card] = w.stored();
  assert.deepEqual([card.activityId, card.token, card.startedAt, card.lastSentAt], ["act-1", TOKEN, T0, T0]);
  assert.equal(typeof card.lastHash, "string");
});

test("at most one send per 15 s, and the latest state wins", async (t) => {
  const w = world(t);
  await w.register();
  await w.advance(SEC);
  await w.change({ running: 2 });
  await w.advance(SEC);
  await w.change({ running: 3 });
  await w.advance(12 * SEC);
  assert.equal(w.sent.length, 1, "14 s after the first send");
  await w.advance(SEC);
  assert.equal(w.sent.length, 2);
  assert.equal(w.sent[1].at, T0 + 15 * SEC);
  assert.equal(w.sent[1].state.running, 3);
});

test("the 15 s also hold for a new token and across a restart", async (t) => {
  const w = world(t);
  await w.register();
  await w.advance(5 * SEC);
  await w.register({ startedAt: T0, token: "cd".repeat(32) });
  assert.equal(w.sent.length, 1);
  await w.advance(10 * SEC);
  assert.deepEqual([w.sent.length, w.sent.at(-1).at], [2, T0 + 15 * SEC]);
  w.push.stop();
  w.c.timers.clear();
  w.c.t += SEC;
  const b = world(t, { file: w.path, c: w.c, state: { running: 9 } });
  b.push.start();
  await b.advance(13 * SEC);
  assert.equal(b.sent.length, 0);
  await b.advance(SEC);
  assert.deepEqual(b.sent.map((s) => s.at), [T0 + 30 * SEC]);
});

test("an identical state is sent only as the 10-minute heartbeat; priority 10 only when `needs` or `ready` changed", async (t) => {
  const w = world(t);
  await w.register();
  assert.equal(w.sent[0].priority, 5, "nothing needs the person and nothing is ready");
  await w.advance(MIN);
  await w.change({});
  await w.advance(8 * MIN);
  assert.equal(w.sent.length, 1, "identical: not sent (its reading time doesn't count)");
  await w.advance(MIN);
  assert.equal(w.sent.length, 2, "the heartbeat");
  assert.deepEqual([w.sent[1].at, w.sent[1].priority], [T0 + 10 * MIN, 5]);
  const next = async (change) => { await w.advance(MIN); await w.change(change); return w.sent.at(-1).priority; };
  assert.equal(await next({ running: 4 }), 5);
  assert.equal(await next({ needs: 1 }), 10);
  assert.equal(await next({ finished: 2 }), 5);
  assert.equal(await next({ ready: 1 }), 10);
  assert.equal(await next({ needs: 0 }), 10);
});

test("the card ends at 7 h 50 with `stopped: true`, dismissed four hours later", async (t) => {
  const w = world(t);
  await w.register();
  await w.advance(7 * HOUR + 50 * MIN - SEC);
  assert.ok(w.sent.every((s) => s.event === "update"));
  await w.advance(30 * SEC);
  const end = w.sent.at(-1);
  assert.equal(end.event, "end");
  assert.equal(end.state.stopped, true);
  assert.equal(end.at, T0 + 7 * HOUR + 50 * MIN);
  assert.equal(end.dismissAt, end.at / 1000 + 14_400);
  assert.equal(end.staleAt, end.at / 1000 + 1800);
  assert.deepEqual(w.stored(), []);
  const n = w.sent.length;
  await w.advance(HOUR);
  assert.equal(w.sent.length, n);
  assert.equal(w.c.timers.size, 0);
});

test("a quiet box ends the card after 15 minutes, dismissed at once; new work in that time keeps it", async (t) => {
  const w = world(t);
  await w.register();
  await w.advance(MIN);
  w.quiet = true;
  await w.change({ running: 0 });
  await w.advance(10 * MIN);
  w.quiet = false;
  await w.change({ running: 1 });
  await w.advance(20 * MIN);
  assert.ok(w.sent.every((s) => s.event === "update"));
  w.quiet = true;
  await w.change({ running: 0 });
  const quietAt = w.c.t;
  await w.advance(15 * MIN - SEC);
  assert.ok(w.sent.every((s) => s.event === "update"));
  await w.advance(30 * SEC);
  const end = w.sent.at(-1);
  assert.equal(end.event, "end");
  assert.equal("stopped" in end.state, false);
  assert.equal(end.at, quietAt + 15 * MIN);
  assert.equal(end.dismissAt, end.at / 1000);
  assert.deepEqual(w.stored(), []);
});

test("after a restart the cards continue: no duplicate send, and the same end time", async (t) => {
  const a = world(t);
  await a.register();
  a.push.stop();
  a.c.timers.clear();
  a.c.t = T0 + MIN;
  const b = world(t, { file: a.path, c: a.c });
  b.push.start();
  await b.advance(MIN);
  assert.equal(b.sent.length, 0, "the same state was already sent");
  await b.advance(8 * MIN);
  assert.deepEqual(b.sent.map((s) => s.at), [T0 + 10 * MIN], "the heartbeat, counted from the send before the restart");
  await b.advance(7 * HOUR + 40 * MIN);
  assert.deepEqual([b.sent.at(-1).event, b.sent.at(-1).at], ["end", T0 + 7 * HOUR + 50 * MIN]);
});

test("a restart does not restart the 15 quiet minutes", async (t) => {
  const a = world(t);
  a.quiet = true;
  await a.register();
  a.push.stop();
  a.c.timers.clear();
  a.c.t = T0 + 12 * MIN;
  const b = world(t, { file: a.path, c: a.c });
  b.quiet = true;
  b.push.start();
  await b.advance(3 * MIN);
  assert.equal(b.sent.at(-1).event, "end");
  assert.equal(b.sent.at(-1).at, T0 + 15 * MIN);
});

test("an old gateway (404): said once, tried again hourly, and nothing else breaks", async (t) => {
  const w = world(t, { gateway: () => ({ status: 404 }) });
  assert.deepEqual(await w.register(), { ok: true });
  await w.change({ needs: 1 });
  await w.advance(59 * MIN);
  await w.change({ needs: 2 });
  assert.equal(w.sent.length, 1);
  await w.advance(MIN);
  assert.equal(w.sent.length, 2);
  assert.equal(w.sent[1].state.needs, 2);
  await w.advance(HOUR);
  assert.equal(w.sent.length, 3);
  assert.equal(w.warns.filter((l) => l.includes("/push-activity")).length, 1);
  assert.equal(w.stored().length, 1, "the card is kept");
});

test("a gateway that never answers: the send gives up, and there are never two in flight for one card", async (t) => {
  let inFlight = 0;
  let most = 0;
  const w = world(t, {
    gateway: (_body, { signal }) => new Promise(() => { inFlight += 1; most = Math.max(most, inFlight); signal.addEventListener("abort", () => { inFlight -= 1; }); }),
  });
  await w.register();
  for (let i = 0; i < 3; i++) { await w.advance(5 * SEC); await w.change({ running: 10 + i }); }
  assert.equal(w.sent.length, 1, "nothing is sent beside the one still out");
  await w.advance(10 * SEC);
  assert.ok(w.warns.some((l) => l.includes("didn't answer")), "it gave up");
  assert.equal(inFlight, 0, "and aborted the request");
  await w.advance(2 * MIN);
  assert.ok(w.sent.length >= 2, "and tries again");
  assert.equal(most, 1);
});

test("a refused send is tried again a minute later, and the token is not in the log", async (t) => {
  const w = world(t, { gateway: (body) => ({ status: 200, results: [{ token: body.tokens[0], ok: false, prune: false, reason: `TooManyRequests ${body.tokens[0]}` }] }) });
  await w.register();
  await w.advance(MIN - SEC);
  assert.equal(w.sent.length, 1);
  await w.advance(SEC);
  assert.equal(w.sent.length, 2);
  assert.ok(w.warns.some((l) => l.includes("TooManyRequests")));
  assert.ok(!w.warns.join(" ").includes(TOKEN));
});

test("a gateway that keeps refusing a card is logged once, and again after it has worked in between", async (t) => {
  let ok = false;
  const w = world(t, { gateway: (body) => ({ status: 200, results: [{ token: body.tokens[0], ok, prune: false, reason: "TooManyRequests" }] }) });
  const refusals = () => w.warns.filter((l) => l.includes("TooManyRequests")).length;
  await w.register();
  await w.advance(5 * MIN);
  assert.ok(w.sent.length >= 5, "it is still tried every minute");
  assert.equal(refusals(), 1);
  ok = true;
  await w.advance(MIN);
  ok = false;
  await w.change({ running: 7 });
  await w.advance(5 * MIN);
  assert.equal(refusals(), 2);
});

test("a stored card with no last-sent time is sent once, not on a timer that fires constantly", async (t) => {
  const c = clock();
  const dir = mkdtempSync(join(tmpdir(), "activity-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "activity-tokens.json");
  writeFileSync(file, JSON.stringify([{ activityId: "act-1", token: TOKEN, startedAt: T0 }]));
  const w = world(t, { file, c });
  w.push.start();
  assert.ok([...c.timers].every((timer) => Number.isFinite(timer.at)), "the timer is set for a real time");
  await w.advance(MIN);
  assert.equal(w.sent.length, 1);
});

test("a second permission asked in the same chat, and its answer, reach the card", async (t) => {
  const w = world(t);
  const hint = createFleetHint({ publish: () => w.push.observe({ kind: "agentFleet" }), now: w.c.now, setTimer: w.c.setTimer, clearTimer: w.c.clearTimer });
  const interp = createStreamInterpreter({
    now: w.c.now,
    publish: (evt) => {
      w.state.needs = interp.getState("ses_1")?.permissions.length ?? 0;
      // the box's session status: a `windowStatus` frame only when the chat's KIND of attention moves
      hint.observe(evt.sub === "attention" ? { ...evt, sub: "windowStatus" } : evt);
    },
  });
  t.after(() => { hint.stop(); interp.dispose(); });
  const ask = (id) => interp.interpret({ type: "permission.asked", data: { id, sessionID: "ses_1", action: "shell", resources: ["ls"] } });
  await w.register();
  await w.advance(MIN);
  ask("per_1");
  await w.advance(MIN);
  assert.equal(w.sent.at(-1).state.needs, 1);
  ask("per_2");
  await w.advance(MIN);
  assert.equal(w.sent.at(-1).state.needs, 2);
  interp.interpret({ type: "permission.replied", data: { sessionID: "ses_1", requestID: "per_1", reply: "once" } });
  await w.advance(MIN);
  assert.equal(w.sent.at(-1).state.needs, 1);
});

test("a dead token is forgotten", async (t) => {
  const w = world(t, { gateway: (body) => ({ status: 200, results: [{ token: body.tokens[0], ok: false, prune: true, reason: "Unregistered" }] }) });
  await w.register();
  assert.deepEqual(w.stored(), []);
  await w.advance(HOUR);
  assert.equal(w.sent.length, 1);
  assert.equal(w.c.timers.size, 0);
});

test("an invalid registration is refused with INVALID; upper and lower case are one token", async (t) => {
  const w = world(t);
  for (const over of [{ token: "nope" }, { token: "ab".repeat(80) }, { token: undefined }, { activityId: "" }, { startedAt: "now" }, { startedAt: T0 - 8 * HOUR }]) {
    assert.deepEqual(await w.register(over), { ok: false, code: "INVALID" }, JSON.stringify(over));
  }
  assert.equal(w.sent.length, 0);
  await w.register({ activityId: "a", token: TOKEN.toUpperCase() });
  await w.register({ activityId: "b", token: TOKEN });
  assert.deepEqual(w.stored().map((c) => [c.activityId, c.token]), [["b", TOKEN]]);
});

test("a card registered again is not sent the same state twice; a new token is sent the state", async (t) => {
  const w = world(t);
  await w.register();
  await w.advance(MIN);
  await w.register({ startedAt: T0 });
  assert.equal(w.sent.length, 1);
  await w.register({ startedAt: T0, token: "cd".repeat(32) });
  assert.equal(w.sent.length, 2);
  assert.deepEqual(w.sent[1].tokens, ["cd".repeat(32)]);
});

test("an ended card is sent nothing more", async (t) => {
  const w = world(t);
  await w.register();
  assert.deepEqual(await w.push.end({ activityId: "act-1" }), { ok: true });
  await w.change({ needs: 3 });
  await w.advance(HOUR);
  assert.equal(w.sent.length, 1);
  assert.deepEqual(w.stored(), []);
  assert.deepEqual(await w.push.end({}), { ok: false, code: "INVALID" });
});

test("with no registered card no overview is read and no timer runs", async (t) => {
  const w = world(t);
  w.push.start();
  for (const kind of ["work.changed", "taskQuestion", "agentChange", "agentFleet"]) w.push.observe({ kind });
  await w.advance(HOUR);
  assert.equal(w.reads, 0);
  assert.equal(w.c.timers.size, 0);
  await w.register();
  await w.push.end({ activityId: "act-1" });
  assert.equal(w.c.timers.size, 0);
});

test("a burst of change events costs at most one read per 15 s", async (t) => {
  const w = world(t);
  await w.register();
  for (let i = 0; i < 60; i++) { w.push.observe({ kind: "agentFleet" }); await w.advance(SEC); }
  assert.equal(w.reads, 5, "the first, then one per 15 s of the minute");
});

test("the rpc channels reach the cards, and a store that can't be written is one safe sentence", async (t) => {
  const w = world(t);
  const deps = { tmux: {}, oc: {}, pty: {}, bus: { publish() {} }, local: {}, push: {} };
  const rpc = buildHandlers({ ...deps, activityCards: w.push });
  assert.deepEqual(await rpc["push:register-activity"]({ activityId: "a", token: TOKEN, startedAt: T0 }), { ok: true });
  assert.deepEqual(await rpc["push:end-activity"]({ activityId: "a" }), { ok: true });
  const broken = createActivityPush({ path: "/dev/null/no/activity-tokens.json", overview: async () => ({}), gatewayBase: "off" });
  t.after(() => broken.stop());
  await assert.rejects(buildHandlers({ ...deps, activityCards: broken })["push:register-activity"]({ activityId: "a", token: TOKEN, startedAt: Date.now() }),
    (e) => e.rpcStatus === 500 && e.message === "Couldn't save the lock screen card. Try again");
});
