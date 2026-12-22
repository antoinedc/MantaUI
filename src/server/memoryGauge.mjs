// memoryGauge.mjs — one journal line a minute with the numbers a memory investigation needs and the box otherwise cannot give
// without a heap snapshot (which freezes the server): how much of the V8 heap is live, how close that is to its limit, how much is
// native / external, how many contexts (workers) exist, and how long the event loop was blocked. 2026-11-30: manta-server sat at
// 2–3 GB RSS of a 4 GB heap limit for hours, and /proc could say how much memory but never what kind.

import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { basename } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { getHeapStatistics } from "node:v8";

const mb = (n) => `${Math.round((Number(n) || 0) / 1048576)}MB`;

// ---- child processes started by this process (2026-12-18, #60: every spawn costs ~12 ms of the main thread at ~0.8 GB RSS) ----
// What a spawn is called in the journal: the program and, when the first plain word after its options is a subcommand, that word
// ("git log", "tmux list-windows"). Never the full argument list: paths, branch names and prompts stay out of the journal.
const VALUE_OPTIONS = { git: new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace"]), tmux: new Set(["-L", "-S", "-f", "-c", "-T"]) };
const SUBCOMMAND_RE = /^[a-z][a-z-]{0,30}$/;

/** `{program} {subcommand}` of one spawn (`file` + its `args`, program first), or just the program. Pure. */
export function spawnLabel(file, args) {
  const program = basename(String(file ?? "")).replace(/[^A-Za-z0-9._+-]/g, "").slice(0, 40) || "?";
  const takesValue = VALUE_OPTIONS[program] ?? new Set();
  const rest = Array.isArray(args) ? args.slice(1).map(String) : [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (takesValue.has(a)) {
      i++; // its value (a path, a config line) is skipped
      continue;
    }
    if (a.startsWith("-")) continue;
    return SUBCOMMAND_RE.test(a) ? `${program} ${a}` : program;
  }
  return program;
}

/**
 * Counts the child processes this process starts, by label. `take(elapsedMs)` returns `{ perMin, top }` since the last take (top = the
 * three most frequent labels) and starts a new count. Reads Node's `child_process` diagnostics channel, which fires once per spawn;
 * `subscribeSpawns(onSpawn)` is the seam for tests and returns the unsubscribe.
 */
export function createSpawnCounter({ subscribeSpawns = defaultSubscribeSpawns } = {}) {
  let counts = new Map();
  let total = 0;
  const stop = subscribeSpawns((label) => {
    counts.set(label, (counts.get(label) ?? 0) + 1);
    total++;
  });
  return {
    take(elapsedMs) {
      const minutes = Number(elapsedMs) > 0 ? elapsedMs / 60_000 : 1;
      const top = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([name, count]) => ({ name, count }));
      const out = { perMin: Math.round(total / minutes), top };
      counts = new Map();
      total = 0;
      return out;
    },
    stop,
  };
}

function defaultSubscribeSpawns(onSpawn) {
  // the channel publishes before the child's program and arguments are set; they are there one microtask later
  const handler = ({ process: child }) => queueMicrotask(() => onSpawn(spawnLabel(child?.spawnfile, child?.spawnargs)));
  subscribe("child_process", handler);
  return () => unsubscribe("child_process", handler);
}

/** One line, pure. `loop` = { p99Ms, maxMs } of the event-loop delay since the last line; `spawns` = { perMin, top } from `createSpawnCounter`. */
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
    ...(spawns ? [`spawns=${spawns.perMin}/min`, ...(spawns.top?.length ? [`top=${spawns.top.map((t) => `${t.name}:${t.count}`).join(",")}`] : [])] : []),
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
  subscribeSpawns,
  now = Date.now,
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
  let spawnCounter = null;
  try {
    spawnCounter = createSpawnCounter(subscribeSpawns ? { subscribeSpawns } : {});
  } catch {
    /* no spawn count: the rest of the line is still worth having */
  }
  let lastAt = now();
  const timer = setTimer(() => {
    try {
      const t = now();
      const spawns = spawnCounter?.take(t - lastAt);
      lastAt = t;
      log(formatMemoryGauge({ mem: memoryUsage(), heap: heapStatistics(), loop: readLoop(), spawns }));
    } catch {
      /* skipped */
    }
  }, intervalMs);
  timer?.unref?.();
  return () => {
    clearTimer(timer);
    try { spawnCounter?.stop(); } catch { /* already off */ }
    try { histogram?.disable(); } catch { /* already off */ }
  };
}
