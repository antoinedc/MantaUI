// blockProfiler.mjs — an automatic CPU profile whenever manta-server's main thread freezes for more than 2 seconds.
//
// WHY (send-responsiveness spec, step 2). The thread stops for 3–7 s every 2–3 minutes and the `[mem]` gauge only shows THAT it did. This
// names WHO: a watchdog worker (blockWatchdog.worker.mjs) sees the main thread's heartbeat stop, samples the frozen thread through an
// inspector session, and when the freeze lasts past the threshold writes the profile and logs one `[cpu-profile]` line with the top 10
// functions by self time. Bounds and the privacy rule are in cpuProfile.mjs; the directory is `MANTA_PROFILE_DIR` (the box's data volume),
// else `cpu-profiles` inside the config's `trialDir` (the box's big-disk folder), else `~/.manta/cpu-profiles`. With under 5 GiB free
// there the sampling and the log line still happen, only the file is skipped.
//
// COST. A heartbeat stamp every 200 ms on the main thread and one shared-memory read every 200 ms in the worker. Starting the profiler is
// itself main-thread work, about 0.5 s at a 470 MB heap (measured), so it starts only once the heartbeat has been stale for 1.5 s and at most
// once per 5 minutes, kept or not; that cost is taken out of the freeze length it reports. Never throws; a failure is one log line.

import { Worker } from "node:worker_threads";
import { START_AFTER_MS, START_GAP_MS } from "./blockWatchdog.mjs";
import { DEFAULT_LIMITS, resolveProfileDir } from "./cpuProfile.mjs";

export const BLOCK_THRESHOLD_MS = 2000;
const WORKER_URL = new URL("./blockWatchdog.worker.mjs", import.meta.url);

/**
 * Start the watchdog; returns `stop()`. Every number is overridable (tests); the defaults are the production values.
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
  minGapMs = START_GAP_MS,
  limits = {},
  workerUrl = WORKER_URL,
} = {}) {
  if (String(env?.MANTA_BLOCK_PROFILER ?? "").toLowerCase() === "off") return () => {};
  let worker;
  let timer;
  try {
    const sab = new SharedArrayBuffer(BigInt64Array.BYTES_PER_ELEMENT);
    const beat = new BigInt64Array(sab);
    Atomics.store(beat, 0, process.hrtime.bigint());
    worker = new Worker(workerUrl, {
      workerData: { beat: sab, dir, thresholdMs, startAfterMs, pollMs, maxWindowMs, samplingIntervalUs, minGapMs, limits: { ...DEFAULT_LIMITS, ...limits } },
      resourceLimits: { maxOldGenerationSizeMb: 128 },
      execArgv: [], // the watchdog needs none of the main thread's flags (an inherited one the worker does not accept would stop it at start)
    });
    worker.unref();
    worker.on("message", (m) => {
      if (m?.type === "log") (m.level === "warn" ? warn : log)(String(m.line));
    });
    worker.on("error", (e) => {
      clearInterval(timer);
      warn(`[cpu-profile] watchdog stopped: ${e?.message ?? e}`);
    });
    timer = setInterval(() => Atomics.store(beat, 0, process.hrtime.bigint()), heartbeatMs);
    timer.unref();
  } catch (e) {
    warn(`[cpu-profile] DISABLED: ${e?.message ?? e}`);
    clearInterval(timer);
    void worker?.terminate();
    return () => {};
  }
  return () => {
    clearInterval(timer);
    void worker.terminate();
  };
}
