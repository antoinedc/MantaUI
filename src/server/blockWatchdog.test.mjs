// The freeze profiler's decisions under a fake clock: when it starts, how long a freeze is said to be, what happens with no room.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createWatchdog, START_AFTER_MS } from "./blockWatchdog.mjs";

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

function harness({ verdict = { ok: true }, startCostMs = START_COST_MS, sleep } = {}) {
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
      now += BigInt(startCostMs) * NS;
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
    sleep: (waitMs) => (sleep ? sleep(h, waitMs) : ((now += BigInt(waitMs) * NS), Promise.resolve())),
    may: async () => verdict,
    write: async ({ blockedMs }) => {
      writes.push(blockedMs);
      return { file: "/profiles/cpu-x.cpuprofile", bytes: 2048 };
    },
  });
  const h = {
    wd,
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

test("no budget: three freezes ten seconds apart are all profiled, each with its own file and line", async () => {
  const h = harness();
  for (const t of [0, 10_000, 20_000]) {
    h.beatAt(t);
    await h.stuckUntil(t + 1600);
    await h.resumeAt(t + 4000);
  }
  assert.equal(h.starts(), 3);
  assert.equal(h.writes.length, 3);
  assert.equal(h.lines().filter((l) => /^\[cpu-profile\] main thread frozen/.test(l)).length, 3);
  assert.equal(h.lines().some((l) => /cap|cooldown|not profiled/.test(l)), false, h.lines().join("\n"));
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


test("start cost above 5% of an hour earns ONE warning line an hour, and never a refusal", async () => {
  const h = harness({ startCostMs: 2000 }); // 90 starts of 2 s = 180 s = 5% of an hour
  const warnings = () => h.posts.filter((p) => p.level === "warn").map((p) => p.line);
  let t = 0;
  const freeze = async () => {
    h.beatAt(t);
    await h.stuckUntil(t + 1600);
    await h.resumeAt(t + 4000);
    t += 10_000;
  };
  for (let i = 0; i < 90; i++) await freeze();
  assert.deepEqual(warnings(), [], "exactly 5% is not above it");
  await freeze();
  assert.equal(warnings().length, 1);
  assert.match(warnings()[0], /^\[cpu-profile\] starting the profiler cost the main thread 182s in the last hour \(5\.1% of it; warning above 5%\); profiling is never refused for that$/);
  for (let i = 0; i < 300; i++) await freeze(); // the rest of that hour, still over: no second line yet
  assert.equal(warnings().length, 1);
  assert.equal(h.starts(), 391, "every freeze was still profiled");
  for (let i = 0; i < 100; i++) await freeze(); // past one hour since the first warning, costs still over 5%
  assert.equal(warnings().length, 2);
});

test("a capture of 2 s starts the profiler, waits, stops it, writes the file and answers with it", async () => {
  const waited = [];
  const h = harness({ sleep: async (hh, waitMs) => { waited.push(waitMs); } });
  await h.wd.capture({ id: 7, seconds: 2, intervalUs: 500 });
  assert.deepEqual(waited, [2000]);
  assert.deepEqual(h.sent, ["Profiler.enable", "Profiler.setSamplingInterval", "Profiler.start", "Profiler.stop", "Profiler.disable"]);
  const done = h.posts.find((p) => p.type === "captured");
  assert.equal(done.id, 7);
  assert.equal(done.file, "/profiles/cpu-x.cpuprofile");
  assert.equal(done.bytes, 2048);
  assert.deepEqual(h.writes, [2000]);
  assert.match(done.line, /^\[cpu-profile\] capture 2s at 500µs \(starting the profiler cost 600ms\); sampled 3\.0s \(3000 samples, 0% idle\); top self time: readWholeStore server\/store\.mjs:10 100%; file=\/profiles\/cpu-x\.cpuprofile \(2KB\); no freeze during the capture$/);
});

test("a capture while a freeze is being profiled answers busy and starts nothing; so does a second capture", async () => {
  const h = harness();
  h.beatAt(0);
  await h.stuckUntil(1600); // an episode is running
  await h.wd.capture({ id: 1, seconds: 2, intervalUs: 1000 });
  const busy = h.posts.find((p) => p.type === "captured");
  assert.equal(busy.busy, true);
  assert.equal(busy.current.kind, "freeze");
  assert.equal(h.starts(), 1, "only the freeze's own start");

  const second = harness({ sleep: async (hh) => { await hh.wd.capture({ id: 2, seconds: 1, intervalUs: 1000 }); } });
  await second.wd.capture({ id: 1, seconds: 1, intervalUs: 1000 });
  const answers = second.posts.filter((p) => p.type === "captured");
  assert.equal(answers[0].id, 2);
  assert.equal(answers[0].busy, true);
  assert.equal(answers[0].current.kind, "capture");
  assert.equal(answers[1].id, 1);
  assert.ok(answers[1].file);
  assert.equal(second.starts(), 1);
});

test("a freeze inside a capture is noted in the capture's line and not profiled a second time", async () => {
  const h = harness({
    sleep: async (hh) => {
      hh.beatAt(10_000);
      await hh.stuckUntil(11_700); // the heartbeat goes stale during the capture
      await hh.resumeAt(13_200); // a 3.2 s freeze
    },
  });
  await h.wd.capture({ id: 3, seconds: 20, intervalUs: 1000 });
  assert.equal(h.starts(), 1, "the capture's own start only");
  assert.equal(h.writes.length, 1, "one file: the capture's");
  const done = h.posts.find((p) => p.type === "captured");
  assert.match(done.line, /; 1 freeze during the capture \(3\.2s\)$/);
  assert.deepEqual(h.lines().filter((l) => /main thread frozen/.test(l)), []);
});

test("a capture with no room for the file still samples and says why in its line; a profiler that will not start answers an error", async () => {
  const h = harness({ verdict: { ok: false, reason: "no-room", detail: "free 3072MB at /profiles, needs 5120MB" } });
  await h.wd.capture({ id: 4, seconds: 1, intervalUs: 1000 });
  const done = h.posts.find((p) => p.type === "captured");
  assert.equal(done.file, null);
  assert.deepEqual(h.writes, []);
  assert.match(done.line, /file=not written \(no room: free 3072MB at \/profiles, needs 5120MB\)/);

  const posts = [];
  const w = createWatchdog({
    beat: new BigInt64Array(new SharedArrayBuffer(8)), dir: "/profiles", thresholdMs: 2000, maxWindowMs: 60_000, samplingIntervalUs: 2000, limits: {},
    send: async () => { throw new Error("inspector gone"); }, post: (m) => posts.push(m), may: async () => ({ ok: true }), sleep: async () => {},
  });
  await w.capture({ id: 5, seconds: 1, intervalUs: 1000 });
  assert.deepEqual(posts, [{ type: "captured", id: 5, error: "inspector gone" }]);
});
