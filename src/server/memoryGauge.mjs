// memoryGauge.mjs — one journal line a minute with the numbers a memory investigation needs and the box otherwise cannot give
// without a heap snapshot (which freezes the server): how much of the V8 heap is live, how close that is to its limit, how much is
// native / external, how many contexts (workers) exist, and how long the event loop was blocked. 2026-11-30: manta-server sat at
// 2–3 GB RSS of a 4 GB heap limit for hours, and /proc could say how much memory but never what kind.

import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { getHeapStatistics } from "node:v8";

const mb = (n) => `${Math.round((Number(n) || 0) / 1048576)}MB`;

// Spawn counter (#60): every child process this server starts costs its main thread ~12 ms (fork of a ~1 GB process), and a timer-driven
// caller that quietly spawns a few processes a second showed up only in a freeze profile. Node publishes one message on the
// "child_process" diagnostics channel per asynchronous spawn (spawnSync is not published), so counting needs no wrapper around any call
// site. The count is by command and subcommand ("git+merge-base"), never by argument: paths and branch names stay out of the journal.
const SPAWN_CHANNEL = "child_process";
const SPAWN_KEYS_MAX = 100; // a pass names a few dozen at most; the cap only stops a pathological caller growing the map
const SPAWN_TOP = 3;
const VALUE_OPTIONS = {
  git: new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace"]),
  tmux: new Set(["-L", "-S", "-f", "-c", "-T"]),
};
const SUBCOMMAND = /^[a-z][a-z0-9-]{0,23}$/;

/** "git+merge-base" for `git -C /some/dir merge-base …`; the bare executable when no plain subcommand word follows. Pure. */
export function spawnLabel(spawnfile, spawnargs) {
  const exe = String(spawnfile ?? "").split("/").pop() || "unknown";
  const skipValue = VALUE_OPTIONS[exe];
  const args = Array.isArray(spawnargs) ? spawnargs.slice(1) : [];
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (skipValue?.has(a)) { i++; continue; }
    if (a.startsWith("-")) continue;
    return SUBCOMMAND.test(a) ? `${exe}+${a}` : exe;
  }
  return exe;
}

/** Counts spawns since the last `drain()`. `stop()` unsubscribes. */
export function createSpawnCounter() {
  const counts = new Map();
  let total = 0;
  const onSpawn = (message) => {
    const child = message?.process;
    // the message is published before the child's file and argv are set on it; they are there once the spawn call returns
    queueMicrotask(() => {
      total++;
      const label = spawnLabel(child?.spawnfile, child?.spawnargs);
      if (counts.has(label) || counts.size < SPAWN_KEYS_MAX) counts.set(label, (counts.get(label) ?? 0) + 1);
    });
  };
  subscribe(SPAWN_CHANNEL, onSpawn);
  return {
    /** `{ total, top: [[label, n], …] }` (the busiest first) since the last drain; the counts start again. */
    drain() {
      const top = [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, SPAWN_TOP);
      const out = { total, top };
      counts.clear();
      total = 0;
      return out;
    },
    stop() { unsubscribe(SPAWN_CHANNEL, onSpawn); },
  };
}

/** One line, pure. `loop` = { p99Ms, maxMs } of the event-loop delay since the last line; `spawns` = `drain()`'s answer (omitted: no field). */
export function formatMemoryGauge({ mem, heap, loop, spawns }) {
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
    ...(spawns ? [`spawns=${spawns.total}/min`, `top=${spawns.top.map(([label, n]) => `${label}:${n}`).join(",") || "-"}`] : []),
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
  spawnCounter,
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
  let counter = spawnCounter;
  if (!counter) {
    try {
      counter = createSpawnCounter();
    } catch {
      counter = null; // no counter: the line simply has no spawns field
    }
  }
  const timer = setTimer(() => {
    try {
      log(formatMemoryGauge({ mem: memoryUsage(), heap: heapStatistics(), loop: readLoop(), spawns: counter?.drain() }));
    } catch {
      /* skipped */
    }
  }, intervalMs);
  timer?.unref?.();
  return () => {
    clearTimer(timer);
    try { histogram?.disable(); } catch { /* already off */ }
    try { counter?.stop(); } catch { /* already off */ }
  };
}
