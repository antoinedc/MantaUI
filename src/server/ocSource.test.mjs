// Box saturation 2026-12-19, round 3: a poller (or one read) with hundreds of items never has more than its cap of opencode requests in
// flight, a pass that has more to do than its budget carries the rest to the next tick, and a burst from one source never queues in the
// main pool. The live evidence: `oc-main-queue` peaked at 172, 195 and 266 a minute while its latest value was 0.

import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import * as oc from "./opencode.mjs";
import { startPoller } from "./startPoller.mjs";
import { acquireOcSlot, createCarryOver, currentOcSourceLabel, DEFAULT_POLLER_CAP, mapWithLimit, ocSourceStats, ocSourceWaiting, runAsOcSource } from "./ocSource.mjs";
import { createForeignResumeWatch, SESSIONS_PER_SWEEP } from "./foreignResume.mjs";
import { createStatusReconciler, PERIODIC_SESSIONS_PER_PASS } from "./statusReconcile.mjs";
import { createStreamInterpreter } from "./streamInterp.mjs";
import { dispatch } from "./rpc.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const json = () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } });

/**
 * A stub transport that counts how many requests are in flight at once, and holds each for a tick.
 * `seen.holdUntil(n)` makes the requests that follow wait until n of them are in flight together (then all go): a request reaches the
 * transport only after ocFetch has read the password file, so without it the first ones can finish before the last one arrives and the
 * peak of an uncapped source depends on disk timing. The wait gives up after 2 s, so a cap that wrongly holds requests back fails on
 * the peak assertion instead of hanging.
 */
function countingTransport() {
  const seen = { now: 0, peak: 0, total: 0, gate: null, holdUntil: null };
  seen.holdUntil = (n) => {
    let open;
    const opened = new Promise((r) => (open = r));
    const timer = setTimeout(open, 2000);
    opened.then(() => clearTimeout(timer));
    seen.gate = { n, opened, open };
  };
  oc._setOcTransport(async () => {
    seen.now += 1;
    seen.total += 1;
    seen.peak = Math.max(seen.peak, seen.now);
    if (seen.gate) {
      if (seen.now >= seen.gate.n) seen.gate.open();
      await seen.gate.opened;
    } else {
      await sleep(1);
    }
    seen.now -= 1;
    return json();
  });
  return seen;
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
  const seen = countingTransport();
  try {
    let finished;
    const done = new Promise((r) => (finished = r));
    const p = startPoller(
      async () => {
        await Promise.all(Array.from({ length: 300 }, () => oc.listActiveSessionIds()));
        finished();
      },
      { intervalMs: 60_000, label: "cap-test-poller", recorder: { observe() {} } },
    );
    await done;
    p.stop();
    assert.equal(seen.total, 300, "every item was read");
    assert.equal(seen.peak, DEFAULT_POLLER_CAP, `never more than ${DEFAULT_POLLER_CAP} in flight (and the cap was really used)`);
  } finally {
    oc._setOcTransport(null);
  }
});

test("a poller can set its own cap, and a source without a cap is counted but not limited", async () => {
  const seen = countingTransport();
  try {
    await runAsOcSource("two-at-a-time", () => Promise.all(Array.from({ length: 40 }, () => oc.listActiveSessionIds())), { cap: 2 });
    assert.equal(seen.peak, 2);
    seen.peak = 0;
    seen.holdUntil(40);
    await runAsOcSource("uncapped", () => Promise.all(Array.from({ length: 40 }, () => oc.listActiveSessionIds())));
    assert.equal(seen.peak, 40, "no cap: as before");
    assert.ok(ocSourceStats().some((s) => s.label === "uncapped" && s.cap === null));
  } finally {
    oc._setOcTransport(null);
  }
});

test("a burst from one poller never queues in the main pool: its own queue holds the rest", async () => {
  const srv = await holdingServer();
  oc._setApiBase(srv.base);
  try {
    let queuedPeak = 0;
    const watch = setInterval(() => (queuedPeak = Math.max(queuedPeak, oc.mainPoolQueued())), 2);
    const burst = runAsOcSource("burst-test", () => Promise.all(Array.from({ length: 300 }, () => oc.listActiveSessionIds().catch(() => "failed"))), { cap: 3 });
    await sleep(150);
    assert.equal(srv.held(), 3, "opencode sees exactly the cap");
    assert.equal(oc.mainPoolQueued(), 0, "nothing waits in the main pool");
    assert.equal(ocSourceWaiting(), 297, "the rest wait in the poller's own queue");
    // work it off: each release frees the next ones
    for (let i = 0; i < 400 && srv.held() + ocSourceWaiting() > 0; i++) {
      srv.release();
      await sleep(3);
    }
    await burst;
    clearInterval(watch);
    assert.equal(queuedPeak, 0, "the main pool never had a queue");
    assert.ok(srv.peak() <= 3, `opencode never saw more than 3 at once (saw ${srv.peak()})`);
    assert.equal(ocSourceWaiting(), 0);
  } finally {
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
  const seen = countingTransport();
  try {
    const handlers = {
      "opencode:permissions": async () => Promise.all(Array.from({ length: 60 }, () => oc.listActiveSessionIds())),
      "opencode:sessions": async () => Promise.all(Array.from({ length: 60 }, () => oc.listActiveSessionIds())),
    };
    await dispatch(handlers, "opencode:permissions", ["ses_1", { background: true }]);
    assert.equal(seen.peak, 4, "the start-up fan-out has 4 reads in flight at most");
    seen.peak = 0;
    seen.holdUntil(60);
    await dispatch(handlers, "opencode:sessions", []);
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
  const seen = countingTransport();
  try {
    await runAsOcSource("keeps-its-cap", () => oc.listActiveSessionIds(), { cap: 2 });
    await runAsOcSource("keeps-its-cap", () => Promise.all(Array.from({ length: 30 }, () => oc.listActiveSessionIds())), { cap: null });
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
    await sleep(30);
    assert.equal(held.length, 4, "the flood has exactly 4 in flight");
    assert.equal(ocSourceWaiting(), 296);
    const person = dispatch(handlers, "opencode:permissions", ["ses_1"]);
    await sleep(30);
    assert.equal(held.length, 5, "the person's read reached opencode at once, beside the flood's 4");
    held.shift()(); // anyone's request answering must not change who is capped
    assert.equal(ocSourceStats().find((s) => s.label === "rpc:opencode:permissions:background").cap, 4);
    assert.equal(ocSourceStats().find((s) => s.label === "rpc:opencode:permissions").cap, null);
    for (let i = 0; i < 2000 && (held.length > 0 || ocSourceWaiting() > 0); i++) {
      held.splice(0).forEach((release) => release());
      await sleep(1);
    }
    await Promise.all([flood, person]);
    assert.ok(peak <= 5, `never more than the flood's 4 plus the person's 1 (saw ${peak})`);
  } finally {
    held.splice(0).forEach((release) => release());
    oc._setOcTransport(null);
  }
});
