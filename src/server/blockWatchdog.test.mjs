// The freeze profiler's decisions under a fake clock: when it starts, how long a freeze is said to be, what happens with no room.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createWatchdog, START_AFTER_MS, START_GAP_MS } from "./blockWatchdog.mjs";

const NS = 1_000_000n;
const START_COST_MS = 600; // what starting the profiler costs the (fake) main thread: the clock jumps by this when the start command runs

/** A profile of a thread that was busy in one function the whole time (3000 samples of 1 ms). */
const busyProfile = (startTimeUs) => ({
  startTime: startTimeUs,
  nodes: [
    { id: 1, callFrame: { functionName: "(root)", url: "", lineNumber: -1 } },
    { id: 2, callFrame: { functionName: "readWholeStore", url: "file:///box/src/server/store.mjs", lineNumber: 9 } },
  ],
  samples: Array.from({ length: 3000 }, () => 2),
  timeDeltas: Array.from({ length: 3000 }, () => 1000),
});

const BASE_MS = 1000; // the fake clock starts here, so that no heartbeat is the 0n that means "not started"

function harness({ verdict = { ok: true } } = {}) {
  let now = 0n;
  const beat = new BigInt64Array(new SharedArrayBuffer(8));
  const sent = [];
  const posts = [];
  const writes = [];
  let startRanAt = 0n;
  const send = async (method) => {
    sent.push(method);
    if (method === "Profiler.start") {
      startRanAt = now; // V8 stamps profile.startTime here, when the command runs on the main thread
      now += BigInt(START_COST_MS) * NS;
    }
    return method === "Profiler.stop" ? { profile: busyProfile(Number(startRanAt) / 1000) } : {};
  };
  const wd = createWatchdog({
    beat,
    dir: "/profiles",
    thresholdMs: 2000,
    maxWindowMs: 60_000,
    samplingIntervalUs: 2000,
    limits: {},
    send,
    post: (m) => posts.push(m),
    nowNs: () => now,
    nowMs: () => Number(now / NS),
    may: async () => verdict,
    write: async ({ blockedMs }) => {
      writes.push(blockedMs);
      return { file: "/profiles/cpu-x.cpuprofile", bytes: 2048 };
    },
  });
  const h = {
    sent,
    posts,
    writes,
    starts: () => sent.filter((m) => m === "Profiler.start").length,
    lines: () => posts.filter((p) => p.type === "log").map((p) => p.line),
    /** The main thread heartbeats at `ms` (test time, from 0). */
    beatAt(ms) {
      now = BigInt(ms + BASE_MS) * NS;
      beat[0] = now;
      wd.tick();
    },
    /** The main thread is stuck since its last beat; the watchdog polls every 100 ms until `untilMs`. */
    async stuckUntil(untilMs) {
      for (let t = Number(now / NS) - BASE_MS; t <= untilMs; t += 100) {
        if (now < BigInt(t + BASE_MS) * NS) now = BigInt(t + BASE_MS) * NS;
        wd.tick();
        await wd.idle();
      }
    },
    /** The main thread comes back and beats at `ms`. */
    async resumeAt(ms) {
      h.beatAt(ms);
      await wd.idle();
    },
  };
  return h;
}

test("the profiler is started only once the heartbeat has been stale for 1.5 s", async () => {
  assert.equal(START_AFTER_MS, 1500);
  const h = harness();
  h.beatAt(0);
  await h.stuckUntil(1400);
  assert.equal(h.starts(), 0, "1.4 s stale: not yet");
  await h.stuckUntil(1600);
  assert.equal(h.starts(), 1);
});

test("the freeze length leaves out what starting the profiler cost: 2.9 s observed with a 0.6 s start is a 2.3 s freeze", async () => {
  const h = harness();
  h.beatAt(0);
  await h.stuckUntil(1600); // the start runs here and moves the clock to 2200 ms
  await h.resumeAt(2900);
  assert.deepEqual(h.writes, [2300]);
  assert.match(h.lines()[0], /^\[cpu-profile\] main thread frozen 2\.3s \(starting the profiler cost 600ms, not counted\); .*top self time: readWholeStore server\/store\.mjs:10 100%/);
});

test("a freeze that is over the threshold only because of the start cost is thrown away: 2.3 s observed, 1.7 s of it ours", async () => {
  const h = harness();
  h.beatAt(0);
  await h.stuckUntil(1600);
  await h.resumeAt(2300);
  assert.deepEqual(h.writes, []);
  assert.deepEqual(h.lines(), []);
});

test("every start, kept or thrown away, holds the next one off for 5 minutes", async () => {
  assert.equal(START_GAP_MS, 5 * 60_000);
  const h = harness();
  h.beatAt(0);
  await h.stuckUntil(1600);
  await h.resumeAt(2300); // thrown away
  assert.equal(h.starts(), 1);

  h.beatAt(120_000); // two minutes later another freeze, past 1.5 s
  await h.stuckUntil(121_800);
  await h.resumeAt(123_000);
  assert.equal(h.starts(), 1, "inside the 5-minute gap: no second start");

  h.beatAt(301_000); // past 5 minutes after the first start (1.6 s)
  await h.stuckUntil(302_800);
  assert.equal(h.starts(), 2);
});

test("with no room to write, the profiler still samples and the summary line is logged; only the file is skipped", async () => {
  const h = harness({ verdict: { ok: false, reason: "no-room", detail: "free 3072MB at /profiles, needs 5120MB" } });
  h.beatAt(0);
  await h.stuckUntil(1600);
  await h.resumeAt(4000);
  assert.equal(h.starts(), 1);
  assert.deepEqual(h.writes, []);
  assert.equal(h.lines().length, 1);
  assert.match(h.lines()[0], /top self time: readWholeStore server\/store\.mjs:10 100%; file=not written \(no room: free 3072MB at \/profiles, needs 5120MB\)$/);
});

test("inside the cooldown the profiler is not even started, but the freeze is logged with its length and why", async () => {
  const h = harness({ verdict: { ok: false, reason: "cooldown", detail: "x" } });
  h.beatAt(0);
  await h.stuckUntil(1600);
  await h.resumeAt(4000);
  assert.equal(h.starts(), 0);
  assert.deepEqual(h.lines(), ["[cpu-profile] main thread frozen 4.0s (not profiled: cooldown)"]);
});

test("past the daily cap the profiler is not started; the refusal is said ONCE, and every freeze is logged with its length (it used to be silent)", async () => {
  const h = harness({ verdict: { ok: false, reason: "daily-cap", detail: "12 profiles in the last 24h" } });
  h.beatAt(0);
  await h.stuckUntil(1600);
  await h.resumeAt(4000);
  assert.equal(h.starts(), 0);
  assert.equal(h.lines().length, 2);
  assert.match(h.lines()[0], /^\[cpu-profile\] a freeze was not profiled: the daily cap is reached \(12 profiles in the last 24h\)/);
  assert.equal(h.lines()[1], "[cpu-profile] main thread frozen 4.0s (not profiled: daily cap)");
  h.beatAt(301_000); // a second refused freeze, past the 5-minute gap: the cap is said once already, the freeze is not
  await h.stuckUntil(302_800);
  await h.resumeAt(305_000);
  assert.equal(h.starts(), 0);
  assert.deepEqual(h.lines().slice(2), ["[cpu-profile] main thread frozen 4.0s (not profiled: daily cap)"]);
});

test("a freeze under the threshold that was not profiled leaves no line; at most one such line is logged a minute; one inside the start gap keeps the refusal's reason", async () => {
  const h = harness({ verdict: { ok: false, reason: "cooldown", detail: "x" } });
  h.beatAt(0);
  await h.stuckUntil(1600);
  await h.resumeAt(1900); // 1.9 s: under the 2 s threshold
  assert.deepEqual(h.lines(), []);
  h.beatAt(10_000); // inside the 5-minute start gap of the first one
  await h.stuckUntil(11_600);
  await h.resumeAt(16_000); // 6 s
  h.beatAt(30_000); // 20 s after the line: inside the minute
  await h.stuckUntil(31_600);
  await h.resumeAt(36_000);
  assert.deepEqual(h.lines(), ["[cpu-profile] main thread frozen 6.0s (not profiled: cooldown)"]);
  h.beatAt(90_000); // a minute after the line
  await h.stuckUntil(91_600);
  await h.resumeAt(96_000);
  assert.deepEqual(h.lines(), Array(2).fill("[cpu-profile] main thread frozen 6.0s (not profiled: cooldown)"));
});
