// memoryGauge.mjs — one journal line a minute with the numbers a memory investigation needs and the box otherwise cannot give
// without a heap snapshot (which freezes the server): how much of the V8 heap is live, how close that is to its limit, how much is
// native / external, how many contexts (workers) exist, and how long the event loop was blocked. 2026-11-30: manta-server sat at
// 2–3 GB RSS of a 4 GB heap limit for hours, and /proc could say how much memory but never what kind.

import { monitorEventLoopDelay } from "node:perf_hooks";
import { getHeapStatistics } from "node:v8";

const mb = (n) => `${Math.round((Number(n) || 0) / 1048576)}MB`;

/** One line, pure. `loop` = { p99Ms, maxMs } of the event-loop delay since the last line. */
export function formatMemoryGauge({ mem, heap, loop }) {
  const limit = Number(heap?.heap_size_limit) || 0;
  const used = limit > 0 ? Math.round((100 * (Number(mem?.heapUsed) || 0)) / limit) : 0;
  return [
    "[mem]",
    `rss=${mb(mem?.rss)}`,
    `heapUsed=${mb(mem?.heapUsed)}`,
    `heapTotal=${mb(mem?.heapTotal)}`,
    `limit=${mb(limit)}`,
    `used=${used}%`,
    `external=${mb(mem?.external)}`,
    `arrayBuffers=${mb(mem?.arrayBuffers)}`,
    `malloced=${mb(heap?.malloced_memory)}`,
    `contexts=${heap?.number_of_native_contexts ?? 0}`,
    `detached=${heap?.number_of_detached_contexts ?? 0}`,
    `loopP99=${Math.round(loop?.p99Ms ?? 0)}ms`,
    `loopMax=${Math.round(loop?.maxMs ?? 0)}ms`,
  ].join(" ");
}

/**
 * Start the gauge; returns `stop()`. Every probe is injectable (tests); the defaults read the live process. A probe that throws
 * is skipped — a gauge must never be the reason the server misbehaves.
 */
export function startMemoryGauge({
  intervalMs = 60_000,
  log = (line) => console.log(line),
  memoryUsage = () => process.memoryUsage(),
  heapStatistics = () => getHeapStatistics(),
  loopDelay,
  setTimer = (fn, ms) => setInterval(fn, ms),
  clearTimer = (h) => clearInterval(h),
} = {}) {
  let histogram = null;
  let readLoop = loopDelay;
  if (!readLoop) {
    try {
      histogram = monitorEventLoopDelay({ resolution: 20 });
      histogram.enable();
      readLoop = () => {
        const out = { p99Ms: histogram.percentile(99) / 1e6, maxMs: histogram.max / 1e6 };
        histogram.reset();
        return out;
      };
    } catch {
      readLoop = () => ({ p99Ms: 0, maxMs: 0 });
    }
  }
  const timer = setTimer(() => {
    try {
      log(formatMemoryGauge({ mem: memoryUsage(), heap: heapStatistics(), loop: readLoop() }));
    } catch {
      /* skipped */
    }
  }, intervalMs);
  timer?.unref?.();
  return () => {
    clearTimer(timer);
    try { histogram?.disable(); } catch { /* already off */ }
  };
}
