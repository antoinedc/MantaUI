// Sweeps back off while opencode's main pool has a queue (box saturation 2026-12-19, F4).
//
// A sweep reads opencode through the same 16-socket main pool a person's list reads use. When requests already wait for a socket, one
// more sweep only adds to the queue, and its own reads time out in it ("The operation was aborted"): it costs the box and learns
// nothing. So a sweep checks first and skips the tick, saying so in one journal line; the next tick tries again.
//
//   const skip = backoffWhileOcQueued("missed-question-sweep");   // once, where the sweep is wired
//   ... if (skip()) return;                                         // at the top of each tick (startPoller: `{ skip }`)

import { mainPoolQueued } from "./opencode.mjs";

/**
 * @param {string} label  the sweep's name, as it appears in `[latency] poller`
 * @param {{ queued?: () => number, log?: (line: string) => void }} [deps]
 * @returns {() => boolean}  true when this tick must be skipped
 */
export function backoffWhileOcQueued(label, { queued = mainPoolQueued, log = (line) => console.log(line) } = {}) {
  return () => {
    const n = queued();
    if (!(n > 0)) return false;
    log(`[backoff] ${label}: skipped this tick, ${n} opencode request${n === 1 ? "" : "s"} queued in the main pool`);
    return true;
  };
}
