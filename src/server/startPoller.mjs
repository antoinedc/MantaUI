// Shared periodic-task runner — the poller/sweeper shape that schedule.mjs,
// delegate.mjs and capabilities.mjs each hand-rolled (immediate first tick,
// an inFlight re-entrancy guard, `timer.unref()`, and the sweep function as
// the injected unit). Extracted so a new module (e.g. progress.mjs) does not
// become a fourth copy; existing pollers can be converted one at a time.
//
// The caller's `run` owns its I/O + its clock (injected deps); this wrapper
// owns only the timer discipline: run once immediately, then on a cadence,
// never re-entering an in-flight tick, never keeping the process alive.
import { performance } from "node:perf_hooks";
import { latency } from "./latencyStats.mjs";
import { runAsOcSource, DEFAULT_POLLER_CAP } from "./ocSource.mjs";

// setInterval/setTimeout store the delay as a signed 32-bit int: anything above
// ~24.8 days is silently clamped to 1 ms (Node prints a TimeoutOverflowWarning).
// A "monthly" 30-day poller therefore fired ~1000×/s and pinned the CPU. Long
// cadences are run off a short check timer against an absolute due time.
export const MAX_TIMER_MS = 2 ** 31 - 1;
export const LONG_INTERVAL_CHECK_MS = 60 * 60 * 1000;

/**
 * `skip` (optional): asked at the start of every tick, after the in-flight guard; a true answer skips this tick (the caller logs why:
 * ocBackoff.mjs). The next tick asks again.
 *
 * `ocCap`: the most opencode requests this poller's tick may have in flight at once (default DEFAULT_POLLER_CAP); the rest wait in the
 * poller's own queue, never in opencode's pool (ocSource.mjs). `null` counts the requests without limiting them.
 */
export function startPoller(run, { intervalMs, label = "poller", immediate = true, now = Date.now, recorder = latency, skip = null, ocCap = DEFAULT_POLLER_CAP } = {}) {
  let inFlight = false;
  const tick = async () => {
    if (inFlight) return;
    if (skip?.()) return;
    inFlight = true;
    const t0 = performance.now();
    try {
      await runAsOcSource(label, run, { cap: ocCap });
    } catch (e) {
      console.warn(`[${label}] tick failed:`, e?.message ?? e);
    } finally {
      inFlight = false;
      // how long this sweep took, failed or not: the `[latency] poller` line (latencyStats.mjs) is how a slow sweep is found
      recorder.observe("poller", label, performance.now() - t0);
    }
  };
  if (immediate) void tick();
  let timer;
  if (Number(intervalMs) > MAX_TIMER_MS) {
    let dueAt = now() + intervalMs;
    timer = setInterval(() => {
      if (now() < dueAt) return;
      dueAt = now() + intervalMs;
      void tick();
    }, LONG_INTERVAL_CHECK_MS);
  } else {
    timer = setInterval(() => void tick(), intervalMs);
  }
  timer.unref();
  return {
    stop() {
      clearInterval(timer);
    },
  };
}

/** A sweep the box starts once and can stop: run now, then on a cadence. `sweep` guards its own re-entry and is returned for tests. */
export function sweepTimer(sweep, intervalMs) {
  let timer = null;
  return {
    start() {
      void sweep();
      timer = setInterval(() => void sweep(), intervalMs);
      if (timer.unref) timer.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
    sweep,
  };
}
