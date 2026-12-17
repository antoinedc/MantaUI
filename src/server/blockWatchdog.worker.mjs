// blockWatchdog.worker.mjs — runs in a worker thread, so it keeps running while the main thread is frozen. Started by blockProfiler.mjs.
//
// The main thread stamps a heartbeat into shared memory every few hundred ms. When the stamp has not moved for `startAfterMs` the main
// thread is stuck in synchronous work: this worker connects an inspector session to the main thread (`connectToMainThread`: V8 runs the
// Profiler commands in an interrupt, i.e. in the middle of the frozen JS) and samples it until the heartbeat moves again. A freeze that
// ends up shorter than `thresholdMs` is thrown away; a longer one is written (cpuProfile.mjs) and summarised to the main thread's log.
// While the main thread is healthy this costs one shared-memory read every `pollMs`; no profiler runs and nothing touches the disk.

import { Session } from "node:inspector";
import { parentPort, workerData } from "node:worker_threads";
import { formatProfileLine, mayProfile, summarizeProfile, writeProfile } from "./cpuProfile.mjs";

const { beat: sab, dir, thresholdMs, startAfterMs, pollMs, maxWindowMs, samplingIntervalUs, minGapMs, limits } = workerData;
const beat = new BigInt64Array(sab);
const post = (msg) => parentPort.postMessage(msg);

const session = new Session();
session.connectToMainThread();
const send = (method, params) =>
  new Promise((resolve, reject) => session.post(method, params, (err, res) => (err ? reject(err) : resolve(res))));

let lastAttemptAt = 0;
let lastStartAt = 0;
let disabledReported = false;
/** The freeze being handled: { from: the heartbeat stamp it froze at, profiling, closing, started: Promise<boolean> }. */
let episode = null;

const ms = (ns) => Number(ns) / 1e6;

async function begin(ep) {
  if (Date.now() - lastStartAt < minGapMs) return false; // a run of short freezes does not start the profiler over and over
  lastStartAt = Date.now();
  const verdict = await mayProfile({ dir, lastAttemptAt, limits });
  if (!verdict.ok) {
    if (verdict.reason !== "cooldown" && verdict.reason !== "daily-cap" && !disabledReported) {
      disabledReported = true;
      post({ type: "log", level: "warn", line: `[cpu-profile] not profiling: ${verdict.detail}` });
    }
    return false;
  }
  // One batch, not three round trips: V8 serves the main thread's inspector queue in an interrupt, and inside a native-heavy freeze (JSON.parse,
  // a big sqlite read) an interrupt can take most of a second to be served, so each awaited step would cost that again. Messages run in order.
  try {
    await Promise.all([
      send("Profiler.enable"),
      send("Profiler.setSamplingInterval", { interval: samplingIntervalUs }),
      send("Profiler.start"),
    ]);
    ep.profiling = true;
    return true;
  } catch (e) {
    post({ type: "log", level: "warn", line: `[cpu-profile] could not start the profiler: ${e?.message ?? e}` });
    return false;
  }
}

async function finish(ep, blockedMs) {
  const profiling = await ep.started;
  if (!profiling) return;
  let profile = null;
  try {
    profile = (await send("Profiler.stop")).profile;
    await send("Profiler.disable");
  } catch (e) {
    post({ type: "log", level: "warn", line: `[cpu-profile] could not stop the profiler: ${e?.message ?? e}` });
    return;
  }
  if (blockedMs < thresholdMs) return; // a short freeze: the sampling window was cheap, nothing is kept
  // From here on the freeze counts against the cooldown (a short one that was thrown away above does not).
  lastAttemptAt = Date.now();
  const summary = summarizeProfile(profile, 10);
  if (summary.totalMs <= 0 || summary.idleMs / summary.totalMs > 0.5) {
    // the machine slept, or the thread was not busy during the window: nothing worth keeping, but say so once per freeze
    post({ type: "log", level: "log", line: `[cpu-profile] main thread silent for ${(blockedMs / 1000).toFixed(1)}s but the profile is ${Math.round((100 * summary.idleMs) / Math.max(summary.totalMs, 1))}% idle over ${summary.samples} samples; not kept` });
    return;
  }
  const written = await writeProfile({ dir, profile, blockedMs, limits });
  post({ type: "log", level: "log", line: formatProfileLine({ blockedMs, summary, file: written.file, bytes: written.bytes, why: written.why }) });
}

setInterval(() => {
  const stamped = Atomics.load(beat, 0);
  if (stamped === 0n) return;
  const staleMs = ms(process.hrtime.bigint() - stamped);
  if (!episode) {
    if (staleMs < startAfterMs) return;
    const ep = { from: stamped, profiling: false, closing: false, started: null };
    ep.started = begin(ep);
    episode = ep;
    return;
  }
  const ep = episode;
  if (stamped !== ep.from) {
    // the main thread is back: the freeze lasted from its last heartbeat to this one
    episode = null;
    if (!ep.closing) void finish(ep, ms(stamped - ep.from)).catch((e) => post({ type: "log", level: "warn", line: `[cpu-profile] failed: ${e?.message ?? e}` }));
    return;
  }
  if (staleMs >= maxWindowMs && !ep.closing) {
    // still frozen after the longest window we sample: take what we have, then wait for the thread to come back before looking again
    ep.closing = true;
    void finish(ep, staleMs).catch((e) => post({ type: "log", level: "warn", line: `[cpu-profile] failed: ${e?.message ?? e}` }));
  }
}, pollMs);
