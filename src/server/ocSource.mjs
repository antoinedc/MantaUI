// Who an opencode request is for, and how many of one source's requests may be in flight (box saturation 2026-12-19, round 3).
//
// Round 2 made the sweeps skip a tick when opencode's main pool has a queue. That does not stop one sweep or one read from putting
// hundreds of requests in the queue AT ONCE (the gauge peaked at 172, 195 and 266 a minute while `last` was 0): the check is made at the
// start of a pass, and the pass then fans out. So the bound lives here, at the one place every opencode request goes through (ocFetch):
//
//   - SOURCE: the call chain says who is asking (`runAsOcSource("tracker-sweep", fn)`; startPoller does it for every poller, the rpc
//     dispatcher for every channel), the same way the interactive lane follows the call chain (ocLane.mjs). A request made outside any
//     source is "(none)".
//   - CAP: a source with a cap has at most that many requests in flight; the rest wait HERE, in the source's own queue, never in the pool's.
//     So a poller with 300 items occupies at most `cap` sockets of the main pool, and a person's list read never waits behind it.
//   - COUNT: every request is recorded per source (`[latency] oc-req 60s | <source> n= p50= ...`): the minute's line names who asks
//     opencode for how much, which the pool gauge alone can't.
//
// A slot is held for the request's whole life, response body included (the socket is busy until the body is read), and a request that
// is aborted while it waits for a slot leaves the queue and fails with an abort error, exactly as it would in the pool's queue.

import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";
import { httpRouteKey, latency } from "./latencyStats.mjs";

/** At most this many opencode requests in flight per poller, unless the poller says otherwise (`startPoller({ ocCap })`). */
export const DEFAULT_POLLER_CAP = 4;
/** What an rpc read that arrives with `{ background: true }` (the app's start-up fan-out over every session) may have in flight. */
export const BACKGROUND_RPC_CAP = 4;

const store = new AsyncLocalStorage();

/** @type {Map<string, { label: string, cap: number|null, inFlight: number, peak: number, waiting: { grant: () => void }[] }>} */
const sources = new Map();

// A source keeps the cap it was created with. Two kinds of caller must never share a name with different caps (a person's read and a
// background flood under one label made one of them queue behind the other, or lifted the cap): give each its own label.
function sourceFor(label, cap) {
  let s = sources.get(label);
  if (!s) {
    s = { label, cap, inFlight: 0, peak: 0, waiting: [] };
    sources.set(label, s);
  }
  return s;
}

const NONE = sourceFor("(none)", null);

/**
 * Run `fn` with every opencode request it makes (however deep) attributed to `label`. `cap`: the most that may be in flight at once
 * (null: counted, not limited); only the call that creates a label sets it, later calls under the same label keep that cap. Returns what
 * `fn` returns.
 */
export function runAsOcSource(label, fn, { cap = null } = {}) {
  return store.run(sourceFor(String(label), Number.isInteger(cap) && cap > 0 ? cap : null), fn);
}

const ROUTE_WORD = /^[a-z]+(?:-[a-z]+)*$/;
const HEX_ID = /^[0-9a-f]{8,}$/;

/**
 * Run an HTTP request's handler with its opencode requests counted under `http:<METHOD> <route>`; a path outside /api runs as is. The
 * route is the `[latency] http` line's, and any segment that is not a plain route word is masked too (8-hex job ids, names). Not limited,
 * and not kept in the registry of sources: a scanner's random paths must not grow it.
 */
export function runAsRouteOcSource(method, rawPath, fn) {
  // A regex, not a string literal: the app-contract inventory reads a quoted prefix here as a route that serves everything under it.
  if (!/^\/api\//.test(String(rawPath ?? ""))) return fn();
  const [verb, path] = httpRouteKey(method, rawPath).split(" ");
  const route = path.split("/").map((s) => (s === "" || (ROUTE_WORD.test(s) && !HEX_ID.test(s)) ? s : ":id")).join("/");
  return store.run({ label: `http:${verb} ${route}`, cap: null, inFlight: 0, peak: 0, waiting: [] }, fn);
}

/** The label requests made now are attributed to. */
export function currentOcSourceLabel() {
  return (store.getStore() ?? NONE).label;
}

function pump(s) {
  while (s.waiting.length > 0 && (s.cap === null || s.inFlight < s.cap)) s.waiting.shift().grant();
}

function abortError(signal) {
  const e = new Error("The operation was aborted", signal?.reason !== undefined ? { cause: signal.reason } : undefined);
  e.name = "AbortError";
  e.code = "ABORT_ERR"; // what node's own aborted requests carry
  return e;
}

/**
 * Take a slot for one opencode request of the current source. Resolves to `release()` (call it once the response is finished; calling it
 * again does nothing). Rejects with an abort error when `signal` aborts while the request waits.
 * @param {{ signal?: AbortSignal | null }} [opts]
 * @returns {Promise<() => void>}
 */
export function acquireOcSlot({ signal = null } = {}) {
  const s = store.getStore() ?? NONE;
  return new Promise((resolve, reject) => {
    const grant = () => {
      s.inFlight += 1;
      if (s.inFlight > s.peak) s.peak = s.inFlight;
      const t0 = performance.now();
      let released = false;
      resolve(() => {
        if (released) return;
        released = true;
        s.inFlight -= 1;
        latency.observe("oc-req", s.label, performance.now() - t0);
        pump(s);
      });
    };
    if (signal?.aborted) return reject(abortError(signal));
    if (s.cap === null || s.inFlight < s.cap) return grant();
    const onAbort = () => {
      const at = s.waiting.indexOf(waiter);
      if (at >= 0) s.waiting.splice(at, 1);
      reject(abortError(signal));
    };
    const waiter = {
      grant: () => {
        signal?.removeEventListener("abort", onAbort);
        grant();
      },
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    s.waiting.push(waiter);
  });
}

/** Requests held back in their source's own queue right now, across all sources (the `[latency] gauge` line shows its peak). */
export function ocSourceWaiting() {
  let n = 0;
  for (const s of sources.values()) n += s.waiting.length;
  return n;
}

/** Read-only view of every source seen: cap, in flight, waiting, highest in flight. For tests and diagnostics. */
export function ocSourceStats() {
  return [...sources.values()].map((s) => ({ label: s.label, cap: s.cap, inFlight: s.inFlight, waiting: s.waiting.length, peak: s.peak }));
}

/**
 * A rotating budget for a pass that has more items than one tick should read: `take(items)` returns at most `budget` of them, the ones
 * left over first in line at the NEXT call (items that disappeared meanwhile are dropped), so a big backlog is worked off over several
 * ticks and nothing is starved. `pending()` is how many the last call left over.
 * @template T
 * @param {number} budget
 * @param {(item: T) => string} [keyOf]
 */
export function createCarryOver(budget, keyOf = (x) => String(x)) {
  /** @type {string[]} */
  let leftover = [];
  return {
    /** @param {T[]} items */
    take(items) {
      const byKey = new Map(items.map((x) => [keyOf(x), x]));
      const first = leftover.filter((k) => byKey.has(k));
      const firstSet = new Set(first);
      const ordered = [...first, ...[...byKey.keys()].filter((k) => !firstSet.has(k))];
      leftover = ordered.slice(budget);
      return ordered.slice(0, budget).map((k) => byKey.get(k));
    },
    pending: () => leftover.length,
  };
}

/**
 * `items.map(fn)` with at most `limit` calls running at once; results in the order of `items`. For a read that has one opencode request
 * per item (a window, a session, a job): `Promise.all(items.map(fn))` would put them all in the pool's queue at once.
 * @template T, R
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T, index: number) => Promise<R>} fn
 * @returns {Promise<R[]>}
 */
export async function mapWithLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
