// blockProfiler.mjs — an automatic CPU profile whenever manta-server's main thread freezes for more than 2 seconds.
//
// WHY (send-responsiveness spec, step 2). The thread stops for 3–7 s every 2–3 minutes and the `[mem]` gauge only shows THAT it did. This
// shows WHERE it was (after a database read, which cannot be interrupted, the function that ran next, not the one that read): a watchdog worker (blockWatchdog.worker.mjs) sees the main thread's heartbeat stop, samples the frozen thread through an
// inspector session, and when the freeze lasts past the threshold writes the profile and logs one `[cpu-profile]` line with where
// the thread was when first interrupted and the top 10 functions by self time. Bounds and the privacy rule are in cpuProfile.mjs; the directory is `MANTA_PROFILE_DIR` (the box's data volume),
// else `cpu-profiles` inside the config's `trialDir` (the box's big-disk folder), else `~/.manta/cpu-profiles`. With under 5 GiB free
// there the sampling and the log line still happen, only the file is skipped.
//
// NO BUDGET. Every freeze over the threshold is profiled, however often; only the disk limits the files (cpuProfile.mjs).
//
// COST. A heartbeat stamp every 200 ms on the main thread and one shared-memory read every 200 ms in the worker. Starting the profiler is
// itself main-thread work, 1.1–2.4 s on the prod box (26 profiles; about 0.5 s at a 470 MB heap in a test VM), so it starts only once the
// heartbeat has been stale for 1.5 s; that cost is taken out of the freeze length it reports, and the worker warns (once an hour) when it
// passes 5% of an hour. Never throws; a failure is one log line.
//
// ON DEMAND. `startBlockProfiler(...).capture({seconds, intervalUs})` asks the worker (the owner of the one inspector session) for a profile
// of the next `seconds`, whatever the main thread is doing: it resolves `{file, bytes, line}`, or `{busy: true, current}` while a freeze
// or another capture is being profiled, and rejects when the worker cannot take it, has stopped, or has not answered
// within the capture's length + 60 s.

import { Worker } from "node:worker_threads";
import { START_AFTER_MS } from "./blockWatchdog.mjs";
import { DEFAULT_LIMITS, resolveProfileDir } from "./cpuProfile.mjs";

export const BLOCK_THRESHOLD_MS = 2000;
export const CAPTURE_MARGIN_MS = 60_000; // a capture's deadline is its length plus this: a lost answer can never hang the request
const WORKER_URL = new URL("./blockWatchdog.worker.mjs", import.meta.url);

/**
 * Start the watchdog; returns `stop()` with `stop.capture(...)` attached. Every number is overridable (tests); the defaults are the production values.
 * `MANTA_BLOCK_PROFILER=off` turns it off for a process (operator escape hatch, not a UI setting).
 */
export function startBlockProfiler({
  dir = resolveProfileDir(),
  log = (line) => console.log(line),
  warn = (line) => console.warn(line),
  env = process.env,
  thresholdMs = BLOCK_THRESHOLD_MS,
  startAfterMs = START_AFTER_MS,
  heartbeatMs = 200,
  pollMs = 200,
  maxWindowMs = 15_000,
  samplingIntervalUs = 2000,
  limits = {},
  workerUrl = WORKER_URL,
  captureMarginMs = CAPTURE_MARGIN_MS,
} = {}) {
  const unavailable = (why) => Object.assign(() => {}, { capture: () => Promise.reject(new Error(`the CPU profiler is ${why}`)) });
  if (String(env?.MANTA_BLOCK_PROFILER ?? "").toLowerCase() === "off") return unavailable("off (MANTA_BLOCK_PROFILER=off)");
  let worker;
  let timer;
  let workerGone = false;
  const captures = new Map();
  let nextCaptureId = 1;
  const WORKER_STOPPED = "the CPU profiler worker stopped";
  const rejectCaptures = (why) => {
    for (const c of captures.values()) c.reject(new Error(why));
    captures.clear();
  };
  try {
    const sab = new SharedArrayBuffer(BigInt64Array.BYTES_PER_ELEMENT);
    const beat = new BigInt64Array(sab);
    Atomics.store(beat, 0, process.hrtime.bigint());
    worker = new Worker(workerUrl, {
      workerData: { beat: sab, dir, thresholdMs, startAfterMs, pollMs, maxWindowMs, samplingIntervalUs, limits: { ...DEFAULT_LIMITS, ...limits } },
      resourceLimits: { maxOldGenerationSizeMb: 512 }, // the profile is parsed in this thread. Measured: a 300 s capture at 250 µs is ~0.87M samples and an 8–9 MB file, which fit in 128 MB; 512 leaves ~10× headroom for a bigger prod code base. It is a cap, not a reservation
      execArgv: [], // the watchdog needs none of the main thread's flags (an inherited one the worker does not accept would stop it at start)
    });
    worker.unref();
    worker.on("message", (m) => {
      if (m?.type === "log") (m.level === "warn" ? warn : log)(String(m.line));
      if (m?.type === "captured") {
        const c = captures.get(m.id);
        captures.delete(m.id);
        if (m.error) c?.reject(new Error(m.error));
        else if (m.busy) c?.resolve({ busy: true, current: m.current });
        else {
          log(String(m.line));
          c?.resolve({ file: m.file, bytes: m.bytes, line: m.line });
        }
      }
    });
    worker.on("error", (e) => {
      workerGone = true;
      clearInterval(timer);
      warn(`[cpu-profile] watchdog stopped: ${e?.message ?? e}`);
    });
    worker.on("exit", () => {
      workerGone = true;
      rejectCaptures(WORKER_STOPPED);
    });
    timer = setInterval(() => Atomics.store(beat, 0, process.hrtime.bigint()), heartbeatMs);
    timer.unref();
  } catch (e) {
    warn(`[cpu-profile] DISABLED: ${e?.message ?? e}`);
    clearInterval(timer);
    void worker?.terminate();
    return unavailable("disabled (it could not start)");
  }
  const stop = () => {
    clearInterval(timer);
    void worker.terminate();
  };
  const capture = ({ seconds, intervalUs }) =>
    new Promise((resolve, reject) => {
      if (workerGone) return reject(new Error(WORKER_STOPPED));
      const id = nextCaptureId++;
      const deadline = setTimeout(() => {
        captures.delete(id);
        reject(new Error(`the CPU profiler did not answer within ${seconds}s + ${captureMarginMs / 1000}s`));
      }, seconds * 1000 + captureMarginMs);
      deadline.unref();
      const settle = (fn) => (v) => {
        clearTimeout(deadline);
        fn(v);
      };
      captures.set(id, { resolve: settle(resolve), reject: settle(reject) });
      worker.postMessage({ type: "capture", id, seconds, intervalUs });
    });
  return Object.assign(stop, { capture });
}
