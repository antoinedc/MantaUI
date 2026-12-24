// Single-flight memo for the box's heavy agent reads (docs/superpowers/specs/2026-12-19-box-saturation.md §4 F1): the Needs-you read
// (`agentsEngine.needsYou()`), `agents:conversations` (one key per `lines` value) and `agents:tasks`. Every one of them lists sessions or
// merges several sources, and a busy box asks for each about once a second per client, so they must cost ONE computation, not one per caller.
//
// The rule, per read:
// - At most ONE computation runs at a time. Callers that arrive while it runs share its answer.
// - A fresh answer is kept for `ttlMs` (3 s).
// - `invalidate()` (the box calls it on every hint that says a question, a change, the fleet or the tracker moved) never discards the running read
//   and never starts a parallel one: it marks the running read stale. Callers that arrived BEFORE it get that read's answer; callers that arrive
//   AFTER wait for ONE trailing read, started when the running one ends and shared by all of them. A stale answer is never kept, so an answer
//   a person just gave is never read back from the memo, and a burst of N hints costs at most one extra read.
// - A failed read is shared with the callers waiting on it and never kept.
// - A read that does not answer within `READ_TIMEOUT_MS` fails like any other: its waiters get a timeout error and the next caller starts a fresh read
//   (otherwise one hung read would hold the single slot, and every caller after it, forever).

import { runInteractive } from "../ocLane.mjs";
import { runAsOcSource } from "../ocSource.mjs";

export const NEEDS_MEMO_MS = 3000;
export const READ_TIMEOUT_MS = 60_000;
/** The most opencode requests the Needs-you read has in flight. Below the interactive lane's 8 sockets: a person's clicks keep the rest. */
export const NEEDS_YOU_OC_CAP = 4;

/**
 * `read` in the people's lane to opencode (ocLane.mjs) under its own limit, whoever starts it. Home waits for the shared Needs-you read
 * and after a restart the notification sweep is usually first: without this it keeps the sweep's place in the main pool's queue, and
 * Home waits with it.
 * @template T
 * @param {() => Promise<T>} read
 * @returns {() => Promise<T>}
 */
export const inPeopleLane = (read) => () => runAsOcSource("needs-you", () => runInteractive(read), { cap: NEEDS_YOU_OC_CAP });

const INVALIDATING_KINDS = new Set(["taskQuestion", "agentChange", "agentFleet"]);

/** @param {{ read: () => Promise<object>, now?: () => number, ttlMs?: number }} deps */
export function createNeedsMemo({ read, now = Date.now, ttlMs = NEEDS_MEMO_MS }) {
  let kept = null; // { at, value }: the last answer of a read no hint overtook
  let running = null; // { promise, stale }: the one computation in flight
  let trailing = null; // { promise, resolve, reject }: the callers waiting for the read that follows a stale one

  function start() {
    const run = { stale: false, promise: null };
    running = run;
    run.promise = (async () => {
      let timer;
      try {
        const timedOut = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`the read did not answer within ${READ_TIMEOUT_MS / 1000} s`)), READ_TIMEOUT_MS); });
        const reading = Promise.resolve(read());
        reading.catch(() => {}); // (a read that fails after it timed out has no one left to tell)
        const value = await Promise.race([reading, timedOut]);
        if (!run.stale) kept = { at: now(), value }; // (overtaken by a hint while it ran: an answer for its callers, not one to keep)
        return value;
      } finally {
        clearTimeout(timer);
        if (running === run) running = null;
        if (trailing) {
          const waiting = trailing;
          trailing = null;
          start().promise.then(waiting.resolve, waiting.reject);
        }
      }
    })();
    return run;
  }

  return {
    get() {
      if (kept && now() - kept.at < ttlMs) return Promise.resolve(kept.value);
      if (!running) return start().promise;
      if (!running.stale) return running.promise;
      if (!trailing) {
        trailing = {};
        trailing.promise = new Promise((resolve, reject) => { trailing.resolve = resolve; trailing.reject = reject; });
      }
      return trailing.promise;
    },
    invalidate() {
      kept = null;
      if (running) running.stale = true;
    },
    /** A bus event: drops the memo when it says what Needs you shows has moved. */
    observe(evt) { if (INVALIDATING_KINDS.has(evt?.kind)) this.invalidate(); },
  };
}

/**
 * The box's keyed set of those memos: `get(key, read)` is the single-flight read of `key` (created on first use, its `read` taken from the latest call),
 * `invalidate()` marks every key stale, `observe(evt)` does so for the hints that say the fleet moved.
 * @param {{ now?: () => number, ttlMs?: number }} [deps]
 */
export function createReadMemos({ now = Date.now, ttlMs = NEEDS_MEMO_MS } = {}) {
  const memos = new Map();
  return {
    get(key, read) {
      let entry = memos.get(key);
      if (!entry) {
        entry = { read, memo: null };
        entry.memo = createNeedsMemo({ read: () => entry.read(), now, ttlMs });
        memos.set(key, entry);
      }
      entry.read = read;
      return entry.memo.get();
    },
    invalidate() { for (const { memo } of memos.values()) memo.invalidate(); },
    observe(evt) { if (INVALIDATING_KINDS.has(evt?.kind)) this.invalidate(); },
  };
}
