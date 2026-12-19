// Sweeps back off while opencode's main pool has a queue (box saturation 2026-12-19, F4).
//
// A sweep reads opencode through the same 16-socket main pool a person's list reads use. When requests already wait for a socket, one
// more sweep only adds to the queue, and its own reads time out in it ("The operation was aborted"): it costs the box and learns
// nothing. So a sweep checks first and skips the tick; the next tick tries again.
//
// Two limits keep that from hurting:
//   - after MAX_SKIPS skips in a row the sweep runs anyway (a pool that stays queued must not starve the supervisor for ever);
//   - the two sweeps that release work (the delegate settle pass, the missed-question rescue) only skip above a queue of
//     PRIORITY_QUEUE_THRESHOLD, not at the first waiting request.
// The journal gets the first skip, then at most one line a minute per sweep.
//
//   const skip = backoffWhileOcQueued("missed-question-sweep", { threshold: PRIORITY_QUEUE_THRESHOLD });   // once, where the sweep is wired
//   ... if (skip()) return;                                                                                // at the top of each tick (startPoller: `{ skip }`)

import { mainPoolQueued } from "./opencode.mjs";

export const MAX_SKIPS = 5;
export const PRIORITY_QUEUE_THRESHOLD = 4;
export const BACKOFF_LOG_EVERY_MS = 60_000;

/**
 * @param {string} label  the sweep's name, as it appears in `[latency] poller`
 * @param {{ threshold?: number, maxSkips?: number, queued?: () => number, log?: (line: string) => void, now?: () => number }} [deps]
 *   threshold: skip only while MORE than this many requests are queued (default 0: any queue)
 * @returns {() => boolean}  true when this tick must be skipped
 */
export function backoffWhileOcQueued(label, { threshold = 0, maxSkips = MAX_SKIPS, queued = mainPoolQueued, log = (line) => console.log(line), now = Date.now } = {}) {
  let inARow = 0;
  let lastLogAt = -Infinity;
  const say = (text) => {
    if (now() - lastLogAt < BACKOFF_LOG_EVERY_MS) return;
    lastLogAt = now();
    log(`[backoff] ${label}: ${text}`);
  };
  return () => {
    const n = queued();
    if (!(n > threshold)) {
      inARow = 0;
      return false;
    }
    const waiting = `${n} opencode request${n === 1 ? "" : "s"} queued in the main pool`;
    if (inARow >= maxSkips) {
      say(`running anyway after ${inARow} skips in a row, ${waiting}`);
      inARow = 0;
      return false;
    }
    inARow += 1;
    say(`skipped this tick (${inARow} in a row), ${waiting}`);
    return true;
  };
}
