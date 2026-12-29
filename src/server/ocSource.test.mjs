// Box saturation 2026-12-19, round 3: a poller (or one read) with hundreds of items never has more than its cap of opencode requests in
// flight, a pass that has more to do than its budget carries the rest to the next tick, and a burst from one source never queues in the
// main pool. The live evidence: `oc-main-queue` peaked at 172, 195 and 266 a minute while its latest value was 0.

import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import * as oc from "./opencode.mjs";
import { startPoller } from "./startPoller.mjs";
import { acquireOcSlot, createCarryOver, currentOcSourceLabel, DEFAULT_POLLER_CAP, mapWithLimit, ocSourceStats, ocSourceWaiting, runAsOcSource, runAsRouteOcSource } from "./ocSource.mjs";
import { latency } from "./latencyStats.mjs";
import { createForeignResumeWatch, SESSIONS_PER_SWEEP } from "./foreignResume.mjs";
import { createStatusReconciler, PERIODIC_SESSIONS_PER_PASS } from "./statusReconcile.mjs";
import { createStreamInterpreter } from "./streamInterp.mjs";
import { dispatch } from "./rpc.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const json = () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } });

/** A stub transport that counts how many requests are in flight at once, and holds each for a tick. */
function countingTransport() {
  const seen = { now: 0, peak: 0, total: 0 };
  oc._setOcTransport(async () => {
    seen.now += 1;
    seen.total += 1;
    seen.peak = Math.max(seen.peak, seen.now);
    await sleep(1);
    seen.now -= 1;
    return json();
  });
  return seen;
}

/** Poll until `cond()` is true; fail with `what` after `timeoutMs`. Waits for a state, never for a fixed time, so a slow runner only makes it slower. */
async function waitUntil(cond, what, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for: ${what}`);
    await sleep(1);
  }
}

/**
 * A stub transport that holds EVERY request until the test releases it, so what a source has in flight is exactly what it let through,
 * however slowly the runner gets requests to the transport (a request reaches it only after an async auth read: a transport that answers
 * on a timer can finish early requests before later ones arrive, and the peak then depends on the machine's speed).
 * `peak` is the most held at once; `arrived` how many reached the transport in all.
 */
function gatedTransport() {
  const held = [];
  const seen = { peak: 0, arrived: 0, held: () => held.length, releaseAll: () => held.splice(0).forEach((release) => release()) };
  oc._setOcTransport(() => new Promise((resolve) => {
    seen.arrived += 1;
    held.push(() => resolve(json()));
    seen.peak = Math.max(seen.peak, held.length);
  }));
  /** Release everything now and whatever arrives next, until `promise` settles. */
  seen.settle = (promise) => releaseUntilSettled(promise, seen.releaseAll);
  return seen;
}

/** Call `release()` over and over (each answer lets the next queued request through) until `promise` settles; resolves to its value. */
async function releaseUntilSettled(promise, release) {
  let finished = false;
  const done = promise.finally(() => (finished = true));
  await waitUntil(() => (release(), finished), "the held requests to be answered and the work to finish");
  return done;
}

/** A local opencode that holds every request until `release()`. */
async function holdingServer() {
  const held = [];
  let peak = 0;
  const server = createServer((req, res) => {
    held.push(res);
    peak = Math.max(peak, held.length);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    held: () => held.length,
    peak: () => peak,
    release: () => held.splice(0).forEach((res) => res.end("{}")),
    close: async () => {
      held.splice(0).forEach((res) => res.end("{}"));
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
}

test("a poller with 300 items never has more than its cap of opencode requests in flight, and gets through all of them", async () => {
  const seen = gatedTransport();
  let p;
  try {
    let finished;
    const done = new Promise((r) => (finished = r));
    p = startPoller(
      async () => {
        await Promise.all(Array.from({ length: 300 }, () => oc.listActiveSessionIds()));
        finished();
      },
      { intervalMs: 60_000, label: "cap-test-poller", recorder: { observe() {} } },
    );
    await waitUntil(() => seen.held() === DEFAULT_POLLER_CAP && ocSourceWaiting() === 300 - DEFAULT_POLLER_CAP, "the poller's cap to be full and the rest to wait");
    await seen.settle(done);
    assert.equal(seen.arrived, 300, "every item was read");
    assert.equal(seen.peak, DEFAULT_POLLER_CAP, `never more than ${DEFAULT_POLLER_CAP} in flight (and the cap was really used)`);
  } finally {
    p?.stop(); // also when an assert failed: a live interval would keep the test process from exiting
    oc._setOcTransport(null);
  }
});

test("a poller can set its own cap, and a source without a cap is counted but not limited", async () => {
  const seen = gatedTransport();
  try {
    const capped = runAsOcSource("two-at-a-time", () => Promise.all(Array.from({ length: 40 }, () => oc.listActiveSessionIds())), { cap: 2 });
    await waitUntil(() => seen.held() === 2 && ocSourceWaiting() === 38, "the cap of 2 to be full and the other 38 to wait");
    await seen.settle(capped);
    assert.equal(seen.arrived, 40);
    assert.equal(seen.peak, 2);
    seen.peak = 0;
    const uncapped = runAsOcSource("uncapped", () => Promise.all(Array.from({ length: 40 }, () => oc.listActiveSessionIds())));
    await waitUntil(() => seen.held() === 40, "all 40 uncapped requests to be in flight at once");
    await seen.settle(uncapped);
    assert.equal(seen.peak, 40, "no cap: as before");
    assert.ok(ocSourceStats().some((s) => s.label === "uncapped" && s.cap === null));
  } finally {
    oc._setOcTransport(null);
  }
});

test("a burst from one poller never queues in the main pool: its own queue holds the rest", async () => {
  const srv = await holdingServer();
  oc._setApiBase(srv.base);
  let watch;
  try {
    let queuedPeak = 0;
    watch = setInterval(() => (queuedPeak = Math.max(queuedPeak, oc.mainPoolQueued())), 2);
    const burst = runAsOcSource("burst-test", () => Promise.all(Array.from({ length: 300 }, () => oc.listActiveSessionIds().catch(() => "failed"))), { cap: 3 });
    await waitUntil(() => srv.held() === 3 && ocSourceWaiting() === 297, "opencode to hold the cap's 3 and the other 297 to wait in the poller's queue");
    assert.equal(srv.held(), 3, "opencode sees exactly the cap");
    assert.equal(oc.mainPoolQueued(), 0, "nothing waits in the main pool");
    assert.equal(ocSourceWaiting(), 297, "the rest wait in the poller's own queue");
    // work it off: each release frees the next ones
    await releaseUntilSettled(burst, srv.release);
    clearInterval(watch);
    assert.equal(queuedPeak, 0, "the main pool never had a queue");
    assert.ok(srv.peak() <= 3, `opencode never saw more than 3 at once (saw ${srv.peak()})`);
    assert.equal(ocSourceWaiting(), 0);
  } finally {
    clearInterval(watch); // also when an assert failed: a live interval would keep the test process from exiting
    oc._setApiBase(null);
    await srv.close();
  }
});

test("an aborted request leaves its source's queue and its slot is not lost", async () => {
  const seen = countingTransport();
  try {
    await runAsOcSource("abort-test", async () => {
      const holdA = await acquireOcSlot();
      const ctl = new AbortController();
      const waiting = acquireOcSlot({ signal: ctl.signal }).then(() => "got", (e) => e.name);
      await sleep(5);
      assert.equal(ocSourceStats().find((s) => s.label === "abort-test").waiting, 1);
      ctl.abort();
      assert.equal(await waiting, "AbortError");
      assert.equal(ocSourceStats().find((s) => s.label === "abort-test").waiting, 0);
      holdA();
      holdA(); // a second release does nothing
      const again = await acquireOcSlot();
      assert.equal(ocSourceStats().find((s) => s.label === "abort-test").inFlight, 1);
      again();
    }, { cap: 1 });
    assert.equal(seen.total, 0);
  } finally {
    oc._setOcTransport(null);
  }
});

test("every request is counted under its source in the minute's latency line", async () => {
  const { latency } = await import("./latencyStats.mjs");
  latency.drain();
  countingTransport();
  try {
    await runAsOcSource("count-me", () => Promise.all([oc.listActiveSessionIds(), oc.listActiveSessionIds(), oc.listActiveSessionIds()]), { cap: 2 });
    const row = (latency.drain()["oc-req"] ?? []).find((r) => r.name === "count-me");
    assert.equal(row?.n, 3);
    assert.equal(currentOcSourceLabel(), "(none)", "outside a source");
  } finally {
    oc._setOcTransport(null);
  }
});

test("the rpc dispatcher counts a channel under its name and caps the app's start-up fan-out (`background: true`) at a few reads", async () => {
  const seen = gatedTransport();
  try {
    const handlers = {
      "opencode:permissions": async () => Promise.all(Array.from({ length: 60 }, () => oc.listActiveSessionIds())),
      "opencode:sessions": async () => Promise.all(Array.from({ length: 60 }, () => oc.listActiveSessionIds())),
    };
    const fanOut = dispatch(handlers, "opencode:permissions", ["ses_1", { background: true }]);
    await waitUntil(() => seen.held() === 4 && ocSourceWaiting() === 56, "the start-up fan-out's 4 reads to be in flight and the other 56 to wait");
    await seen.settle(fanOut);
    assert.equal(seen.peak, 4, "the start-up fan-out has 4 reads in flight at most");
    seen.peak = 0;
    const own = dispatch(handlers, "opencode:sessions", []);
    await waitUntil(() => seen.held() === 60, "a person's own list read to have all 60 reads in flight at once");
    await seen.settle(own);
    assert.equal(seen.peak, 60, "a person's own list read is not held back");
    assert.ok(ocSourceStats().some((s) => s.label === "rpc:opencode:sessions"));
  } finally {
    oc._setOcTransport(null);
  }
});

test("mapWithLimit: at most `limit` run at once, results keep their order", async () => {
  let now = 0;
  let peak = 0;
  const out = await mapWithLimit(Array.from({ length: 50 }, (_, i) => i), 4, async (i) => {
    now += 1;
    peak = Math.max(peak, now);
    await sleep(1);
    now -= 1;
    return i * 2;
  });
  assert.equal(peak, 4);
  assert.deepEqual(out, Array.from({ length: 50 }, (_, i) => i * 2));
});

test("createCarryOver: what a tick had no room for comes first at the next one, and a full cycle reads every item once", () => {
  const items = Array.from({ length: 10 }, (_, i) => `s${i}`);
  const carry = createCarryOver(4);
  const first = carry.take(items);
  assert.deepEqual(first, ["s0", "s1", "s2", "s3"]);
  assert.equal(carry.pending(), 6);
  // an item that vanished meanwhile is dropped, a new one goes behind the owed ones
  const second = carry.take([...items.filter((x) => x !== "s5"), "s10"]);
  assert.deepEqual(second, ["s4", "s6", "s7", "s8"]);
  const third = carry.take(items);
  assert.deepEqual(third, ["s9", "s0", "s1", "s2"]);
});

test("foreign-resume: 300 running sessions are read 25 a sweep, and the rest are first in line at the next sweeps", async () => {
  const sessions = Array.from({ length: 300 }, (_, i) => `ses_${i}`);
  const reads = [];
  const watch = createForeignResumeWatch({ serveUptimeMs: async () => null, listRunning: async () => sessions, readSynthetics: async (sid) => (reads.push(sid), []) });
  await watch.sweep();
  assert.equal(reads.length, SESSIONS_PER_SWEEP, "the first sweep stops at its budget");
  for (let i = 0; i < 11; i++) await watch.sweep();
  assert.equal(reads.length, 300, "twelve sweeps read all 300");
  assert.equal(new Set(reads).size, 300, "each exactly once: none starved, none repeated before the rest were read");
});

test("status reconcile: a periodic pass over 100 active sessions reads the asks of 40, the next pass the rest; a reconnect pass reads them all", async () => {
  const active = Array.from({ length: 100 }, (_, i) => `ses_${i}`);
  const asked = [];
  const rec = createStatusReconciler({
    listActiveSessionIds: async () => active,
    listPermissions: async (sid) => (asked.push(sid), []),
    listQuestions: async () => [],
    interp: createStreamInterpreter({ publish() {}, now: () => 1 }),
    autoAllow: async () => false,
    ownsSession: () => false,
    isAutoAnswered: () => false,
  });
  await rec.run({ reason: "periodic" });
  assert.equal(asked.length, PERIODIC_SESSIONS_PER_PASS);
  await rec.run({ reason: "periodic" });
  await rec.run({ reason: "periodic" });
  assert.equal(new Set(asked).size, 100, "three periodic passes covered every session");
  asked.length = 0;
  await rec.run({ reason: "reconnect" });
  assert.equal(asked.length, 100, "a reconnect pass seeds the box from everything");
});

test("a source keeps the cap it was created with: a later call under the same label neither lifts nor lowers it", async () => {
  const seen = gatedTransport();
  try {
    await seen.settle(runAsOcSource("keeps-its-cap", () => oc.listActiveSessionIds(), { cap: 2 }));
    const second = runAsOcSource("keeps-its-cap", () => Promise.all(Array.from({ length: 30 }, () => oc.listActiveSessionIds())), { cap: null });
    await waitUntil(() => seen.held() === 2 && ocSourceWaiting() === 28, "the kept cap of 2 to be full and the other 28 to wait");
    await seen.settle(second);
    assert.equal(seen.peak, 2, "the second call did not lift the cap");
    assert.equal(ocSourceStats().find((s) => s.label === "keeps-its-cap").cap, 2);
  } finally {
    oc._setOcTransport(null);
  }
});

test("a person's ask read is let through at once during a capped start-up flood of 300, and the flood stays at 4 in flight", async () => {
  const held = [];
  let now = 0;
  let peak = 0;
  oc._setOcTransport(() => new Promise((resolve) => {
    now += 1;
    peak = Math.max(peak, now);
    held.push(() => { now -= 1; resolve(json()); });
  }));
  try {
    const handlers = {
      "opencode:permissions": async (_sid, opts) => Promise.all(Array.from({ length: opts?.background ? 300 : 1 }, () => oc.listActiveSessionIds())),
    };
    const flood = dispatch(handlers, "opencode:permissions", ["ses_1", { background: true }]);
    await waitUntil(() => held.length === 4 && ocSourceWaiting() === 296, "the flood's 4 to be in flight and the other 296 to wait");
    assert.equal(held.length, 4, "the flood has exactly 4 in flight");
    assert.equal(ocSourceWaiting(), 296);
    const person = dispatch(handlers, "opencode:permissions", ["ses_1"]);
    await waitUntil(() => held.length === 5, "the person's read to reach opencode beside the flood's 4");
    assert.equal(held.length, 5, "the person's read reached opencode at once, beside the flood's 4");
    held.shift()(); // anyone's request answering must not change who is capped
    assert.equal(ocSourceStats().find((s) => s.label === "rpc:opencode:permissions:background").cap, 4);
    assert.equal(ocSourceStats().find((s) => s.label === "rpc:opencode:permissions").cap, null);
    await releaseUntilSettled(Promise.all([flood, person]), () => held.splice(0).forEach((release) => release()));
    assert.ok(peak <= 5, `never more than the flood's 4 plus the person's 1 (saw ${peak})`);
  } finally {
    held.splice(0).forEach((release) => release());
    oc._setOcTransport(null);
  }
});

test("each /api request is counted under its own route name, holding no id, query or name from the path", async () => {
  latency.drain();
  const ask = async () => (await acquireOcSlot())();
  await runAsRouteOcSource("POST", "/api/command-check?sessionID=ses_abc123", ask);
  await runAsRouteOcSource("GET", "/api/agents/tool-set?x=secret", ask);
  await runAsRouteOcSource("POST", "/api/routines/ab12cd34/run", ask);
  await runAsRouteOcSource("POST", "/api/cap/deadbeef/log", ask);
  await runAsRouteOcSource("GET", "/events", ask);
  const names = latency.drain()["oc-req"].map((r) => r.name).sort();
  assert.deepEqual(names, ["(none)", "http:GET /api/agents/tool-set", "http:POST /api/cap/:id", "http:POST /api/command-check", "http:POST /api/routines/:id"]);
});
