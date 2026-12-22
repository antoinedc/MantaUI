// latencyStats.mjs — how long each kind of request and each background sweep takes, one journal line per kind per minute.
//
// WHY (docs/superpowers/specs/2026-12-17-send-responsiveness.md, step 2). The box's main thread is saturated and nobody can say which
// request or sweep is the cost: the `[mem]` gauge says THAT the loop lags, the server logged no per-route latency at all, and A2 ("the box
// acknowledges a send in < 500 ms p95") had no number to be checked against. This records a duration per (kind, name) and flushes
// `[latency] <kind> 60s | <name> n= p50= p95= max= sum= | ...` once a minute, busiest first. Pure memory, no I/O besides the log line.
//
// WHAT IS RECORDED: a kind ("rpc", "http", "poller"), a NAME and milliseconds. The name is an rpc channel the server knows, a normalised
// route (ids masked, query string dropped) or a poller label: never a request body, a header, a token or a query value. Cardinality is
// bounded (MAX_KEYS per kind per window, the rest rolled into "(other)") so a scanner hitting random paths cannot grow it.

import { performance } from "node:perf_hooks";

export const LATENCY_WINDOW_MS = 60_000;
/** Distinct names per kind per window; further names are counted under OTHER_KEY. */
export const MAX_KEYS = 80;
/** Durations kept per name per window for the percentiles (n, sum and max stay exact beyond it). */
export const MAX_SAMPLES = 4096;
/** Names printed per line; the remainder is folded into one "(rest)" entry. */
export const MAX_PRINTED = 20;
/** Kinds whose line is cut shorter than MAX_PRINTED and printed with one decimal: the spawn line lists the top 12 callers by cost (B2a). */
export const MAX_PRINTED_BY_KIND = { spawn: 12 };
export const OTHER_KEY = "(other)";

/** Nearest-rank percentile of an ascending list. */
function pick(sorted, q) {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
}

const ms = (n) => `${Math.round(n)}ms`;
/** One decimal: a child-process start is a few milliseconds through the helper, and "0ms" would hide the difference that B2 exists to show. */
const ms1 = (n) => `${(Math.round(n * 10) / 10).toFixed(1)}ms`;

function stat(entry) {
  const sorted = entry.samples.slice().sort((a, b) => a - b);
  return { n: entry.n, p50: pick(sorted, 0.5), p95: pick(sorted, 0.95), max: entry.max, sum: entry.sum };
}

function fmt(name, s, f = ms) {
  return `${name} n=${s.n} p50=${f(s.p50)} p95=${f(s.p95)} max=${f(s.max)} sum=${f(s.sum)}`;
}

/**
 * A recorder. `observe(kind, name, durationMs)` adds one sample; `drain()` returns {kind: [{name, n, p50, p95, max, sum}]} for the window
 * and starts the next one; `flush(log)` prints the window, one line per kind that saw anything, and starts the next.
 */
export function createLatencyRecorder({ windowMs = LATENCY_WINDOW_MS } = {}) {
  /** @type {Map<string, Map<string, {n:number,sum:number,max:number,samples:number[]}>>} */
  let kinds = new Map();
  /** @type {Map<string, {max:number,last:number}>} the window's levels (a queue depth): the highest value seen and the latest */
  let gauges = new Map();
  /** @type {Map<string, number>} the window's plain numbers (`name=N` on the gauge line): a latest value (`set`) or a total (`add`) */
  let counts = new Map();

  const set = (name, value) => void counts.set(String(name), value);
  const add = (name, n) => void counts.set(String(name), (counts.get(String(name)) ?? 0) + n);

  /** Record a level sampled now (e.g. requests waiting in a pool). The window keeps the highest and the latest value per name. */
  function gauge(name, value) {
    const v = Number(value);
    if (!Number.isFinite(v) || v < 0) return;
    const key = String(name);
    const g = gauges.get(key);
    if (g) {
      g.last = v;
      if (v > g.max) g.max = v;
    } else if (gauges.size < MAX_KEYS) {
      gauges.set(key, { max: v, last: v });
    }
  }

  function observe(kind, name, durationMs) {
    const d = Number(durationMs);
    if (!Number.isFinite(d) || d < 0) return;
    let byName = kinds.get(kind);
    if (!byName) kinds.set(kind, (byName = new Map()));
    let key = String(name);
    if (!byName.has(key) && byName.size >= MAX_KEYS) key = OTHER_KEY;
    let e = byName.get(key);
    if (!e) byName.set(key, (e = { n: 0, sum: 0, max: 0, samples: [] }));
    e.n += 1;
    e.sum += d;
    if (d > e.max) e.max = d;
    if (e.samples.length < MAX_SAMPLES) e.samples.push(d);
  }

  /** Time `fn()` (sync or async) and record it under (kind, name), also when it throws or rejects. Returns what `fn` returns. */
  function time(kind, name, fn) {
    const t0 = performance.now();
    const done = () => observe(kind, name, performance.now() - t0);
    let out;
    try {
      out = fn();
    } catch (e) {
      done();
      throw e;
    }
    if (out && typeof out.then === "function") return out.finally(done);
    done();
    return out;
  }

  function drain() {
    const out = {};
    for (const [kind, byName] of kinds) {
      out[kind] = [...byName].map(([name, e]) => ({ name, ...stat(e) })).sort((a, b) => b.sum - a.sum);
    }
    kinds = new Map();
    return out;
  }

  function flush(log) {
    const levels = gauges;
    gauges = new Map();
    const numbers = [...counts].map(([name, n]) => `${name}=${n}`).join(" ");
    counts = new Map();
    // a window where every level stayed at zero and nothing was counted says nothing: no line on a quiet box
    if (numbers || [...levels.values()].some((g) => g.max > 0)) {
      const parts = [...levels].map(([name, g]) => `${name} max=${g.max} last=${g.last}`);
      if (numbers) parts.push(numbers);
      log(`[latency] gauge ${Math.round(windowMs / 1000)}s | ${parts.join(" | ")}`);
    }
    const window = drain();
    for (const [kind, rows] of Object.entries(window)) {
      if (rows.length === 0) continue;
      const printed = MAX_PRINTED_BY_KIND[kind] ?? MAX_PRINTED;
      const f = kind in MAX_PRINTED_BY_KIND ? ms1 : ms;
      const shown = rows.slice(0, printed).map((r) => fmt(r.name, r, f));
      const rest = rows.slice(printed);
      if (rest.length) {
        shown.push(
          `(rest) names=${rest.length} n=${rest.reduce((a, r) => a + r.n, 0)} max=${f(Math.max(...rest.map((r) => r.max)))} sum=${f(rest.reduce((a, r) => a + r.sum, 0))}`,
        );
      }
      log(`[latency] ${kind} ${Math.round(windowMs / 1000)}s | ${shown.join(" | ")}`);
    }
  }

  return { observe, time, gauge, set, add, drain, flush };
}

/** The process-wide recorder: startPoller, the rpc dispatcher and the http entry feed it; `startLatencyReporter` prints it. */
export const latency = createLatencyRecorder();

/** Print the process-wide window every `intervalMs` (a minute). Returns `stop()`. Never throws. */
export function startLatencyReporter({
  intervalMs = LATENCY_WINDOW_MS,
  log = (line) => console.log(line),
  recorder = latency,
  setTimer = (fn, every) => setInterval(fn, every),
  clearTimer = (h) => clearInterval(h),
} = {}) {
  const timer = setTimer(() => {
    try {
      recorder.flush(log);
    } catch {
      /* a statistics line must never be the reason the server misbehaves */
    }
  }, intervalMs);
  timer?.unref?.();
  return () => clearTimer(timer);
}

/**
 * Sample levels once a `intervalMs` (default 1 s) into `recorder.gauge`, so the minute's line shows the peak, not the value at the
 * moment it printed. `sample()` returns `{name: value}`. Never throws; returns `stop()`.
 */
export function startGaugeSampler({
  sample,
  intervalMs = 1000,
  recorder = latency,
  setTimer = (fn, every) => setInterval(fn, every),
  clearTimer = (h) => clearInterval(h),
} = {}) {
  const timer = setTimer(() => {
    try {
      for (const [name, value] of Object.entries(sample())) recorder.gauge(name, value);
    } catch {
      /* a statistics sample must never be the reason the server misbehaves */
    }
  }, intervalMs);
  timer?.unref?.();
  return () => clearTimer(timer);
}

const ID_SEGMENT = /^(?:[0-9a-f]{12,}|\d+|(?:ses|msg|prt|job|itm|req|que|per|tpc)_[A-Za-z0-9]+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/**
 * The name an HTTP request is recorded under: `METHOD /first/three/segments`, ids masked as `:id`, the query string and fragment dropped.
 * Pure. A path that is not a plain path yields "METHOD (invalid)".
 */
export function httpRouteKey(method, rawPath) {
  const m = String(method ?? "GET").toUpperCase();
  const path = String(rawPath ?? "").split(/[?#]/)[0];
  if (!path.startsWith("/")) return `${m} (invalid)`;
  const segs = path
    .split("/")
    .filter(Boolean)
    .slice(0, 3)
    .map((s) => (ID_SEGMENT.test(s) ? ":id" : s.slice(0, 40)));
  return `${m} /${segs.join("/")}`;
}

/**
 * Record how long a plain HTTP request took, from now until the response is finished (or the connection closed under it). The
 * long-lived streams are not requests in this sense: /events (SSE) and /pty (upgrade) are skipped, and /rpc/<channel> is recorded by the
 * rpc dispatcher under its channel instead. Call once at the top of the request handler.
 */
export function trackHttpLatency(req, res, rawPath, recorder = latency) {
  const path = String(rawPath ?? "").split(/[?#]/)[0];
  if (path === "/events" || path === "/pty" || path.startsWith("/rpc/")) return;
  const t0 = performance.now();
  const key = httpRouteKey(req.method, path);
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    recorder.observe("http", key, performance.now() - t0);
  };
  res.once("finish", finish);
  res.once("close", finish);
}
