import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createLatencyRecorder, httpRouteKey, MAX_KEYS, MAX_PRINTED, OTHER_KEY, startGaugeSampler, startLatencyReporter, trackHttpLatency } from "./latencyStats.mjs";

test("drain: per name n, p50, p95, max and sum (nearest rank), busiest first, then the window starts over", () => {
  const r = createLatencyRecorder();
  // 20 samples of 10..200 ms: nearest-rank p50 = 10th = 100, p95 = 19th = 190
  for (let i = 1; i <= 20; i++) r.observe("rpc", "opencode:prompt", i * 10);
  r.observe("rpc", "tmux:list", 5);
  const rows = r.drain().rpc;
  assert.deepEqual(rows, [
    { name: "opencode:prompt", n: 20, p50: 100, p95: 190, max: 200, sum: 2100 },
    { name: "tmux:list", n: 1, p50: 5, p95: 5, max: 5, sum: 5 },
  ]);
  assert.deepEqual(r.drain(), {});
});

test("flush: one line per kind, `[latency] <kind> 60s | name n= p50= p95= max= sum=`, nothing for a quiet window", () => {
  const r = createLatencyRecorder();
  const lines = [];
  r.flush((l) => lines.push(l));
  assert.deepEqual(lines, []);
  r.observe("rpc", "agents:question-answer", 120);
  r.observe("rpc", "agents:question-answer", 480.4);
  r.observe("poller", "delegate", 2500);
  r.flush((l) => lines.push(l));
  assert.deepEqual(lines, [
    "[latency] rpc 60s | agents:question-answer n=2 p50=120ms p95=480ms max=480ms sum=600ms",
    "[latency] poller 60s | delegate n=1 p50=2500ms p95=2500ms max=2500ms sum=2500ms",
  ]);
});

test("flush: past MAX_PRINTED names the rest is folded into one (rest) entry", () => {
  const r = createLatencyRecorder();
  for (let i = 0; i < MAX_PRINTED + 3; i++) r.observe("rpc", `c${i}`, 100 - i);
  const lines = [];
  r.flush((l) => lines.push(l));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].split(" | ").length, 1 + MAX_PRINTED + 1);
  assert.match(lines[0], /\(rest\) names=3 n=3 max=80ms sum=237ms$/);
});

test("names are bounded: past MAX_KEYS new names are counted under (other), existing names keep counting", () => {
  const r = createLatencyRecorder();
  for (let i = 0; i < MAX_KEYS; i++) r.observe("http", `GET /p${i}`, 1);
  r.observe("http", "GET /scanner-1", 7);
  r.observe("http", "GET /scanner-2", 9);
  r.observe("http", "GET /p0", 1);
  const rows = Object.fromEntries(r.drain().http.map((x) => [x.name, x]));
  assert.equal(Object.keys(rows).length, MAX_KEYS + 1);
  assert.equal(rows[OTHER_KEY].n, 2);
  assert.equal(rows[OTHER_KEY].max, 9);
  assert.equal(rows["GET /p0"].n, 2);
});

test("a bad duration (NaN, negative) is ignored", () => {
  const r = createLatencyRecorder();
  r.observe("rpc", "x", Number.NaN);
  r.observe("rpc", "x", -1);
  assert.deepEqual(r.drain(), {});
});

test("time(): records a sync result, an async result, and a throw or rejection, and passes the outcome through", async () => {
  const r = createLatencyRecorder();
  assert.equal(r.time("poller", "a", () => 7), 7);
  assert.equal(await r.time("poller", "b", async () => { await new Promise((x) => setTimeout(x, 30)); return 8; }), 8);
  assert.throws(() => r.time("poller", "c", () => { throw new Error("boom"); }), /boom/);
  await assert.rejects(r.time("poller", "d", async () => { throw new Error("nope"); }), /nope/);
  const byName = Object.fromEntries(r.drain().poller.map((x) => [x.name, x]));
  assert.deepEqual(Object.keys(byName).sort(), ["a", "b", "c", "d"]);
  assert.ok(byName.b.max >= 25, `async duration was ${byName.b.max}`);
});

test("httpRouteKey: method + first three segments, ids masked, query and fragment dropped (no token or value is ever a name)", () => {
  assert.equal(httpRouteKey("get", "/api/version"), "GET /api/version");
  assert.equal(httpRouteKey("POST", "/api/voice/0123456789abcdef0123456789abcdef/retry"), "POST /api/voice/:id");
  assert.equal(httpRouteKey("GET", "/api/download?path=/home/dev/.manta-secrets/x&token=SECRET"), "GET /api/download");
  assert.equal(httpRouteKey("GET", "/api/requests/42/files"), "GET /api/requests/:id");
  assert.equal(httpRouteKey("GET", "/a/b/c/d/e"), "GET /a/b/c");
  assert.equal(httpRouteKey("GET", "relative"), "GET (invalid)");
});

test("trackHttpLatency: records a finished request once under its route; /events, /pty and /rpc/* are not recorded here", () => {
  const r = createLatencyRecorder();
  const res = new EventEmitter();
  trackHttpLatency({ method: "GET" }, res, "/api/version?x=1", r);
  res.emit("finish");
  res.emit("close");
  for (const skipped of ["/events", "/pty", "/rpc/opencode:prompt"]) {
    const other = new EventEmitter();
    trackHttpLatency({ method: skipped === "/events" ? "GET" : "POST" }, other, skipped, r);
    other.emit("finish");
  }
  const closed = new EventEmitter();
  trackHttpLatency({ method: "POST" }, closed, "/api/upload", r);
  closed.emit("close"); // the client went away mid-request: still a duration
  const rows = r.drain().http;
  assert.deepEqual(rows.map((x) => [x.name, x.n]).sort(), [["GET /api/version", 1], ["POST /api/upload", 1]]);
});

test("startLatencyReporter prints the window every interval and stops; a throwing log never escapes", () => {
  const r = createLatencyRecorder();
  const ticks = [];
  const lines = [];
  const stop = startLatencyReporter({
    intervalMs: 60_000,
    recorder: r,
    log: (l) => lines.push(l),
    setTimer: (fn, ms) => { ticks.push({ fn, ms }); return { unref() {} }; },
    clearTimer: () => ticks.splice(0),
  });
  assert.equal(ticks[0].ms, 60_000);
  r.observe("rpc", "x", 3);
  ticks[0].fn();
  assert.equal(lines.length, 1);
  const stop2 = startLatencyReporter({ recorder: r, log: () => { throw new Error("log failed"); }, setTimer: (fn) => { ticks.push({ fn }); return { unref() {} }; }, clearTimer: () => {} });
  r.observe("rpc", "x", 3);
  assert.doesNotThrow(() => ticks[ticks.length - 1].fn());
  stop();
  assert.equal(ticks.length, 0); // stop() cleared the timer
  stop2();
});

test("gauge: the minute's line carries each level's peak and latest value (the pool queue depth); a window of zeros prints nothing", () => {
  const r = createLatencyRecorder();
  const lines = [];
  for (const q of [0, 3, 14, 6]) r.gauge("oc-main-queue", q);
  for (const q of [0, 0, 0, 0]) r.gauge("oc-interactive-queue", q);
  r.flush((l) => lines.push(l));
  assert.deepEqual(lines, ["[latency] gauge 60s | oc-main-queue max=14 last=6 | oc-interactive-queue max=0 last=0"]);
  r.gauge("oc-main-queue", 0);
  r.flush((l) => lines.push(l));
  assert.equal(lines.length, 1, "the next window started over, and a quiet one is not printed");
});

test("startGaugeSampler: samples into the recorder every interval; a throwing sample never escapes; stop() clears the timer", () => {
  const r = createLatencyRecorder();
  const ticks = [];
  let level = 2;
  const stop = startGaugeSampler({ sample: () => ({ q: level }), recorder: r, intervalMs: 1000, setTimer: (fn, ms) => (ticks.push({ fn, ms }), { unref() {} }), clearTimer: () => ticks.splice(0) });
  assert.equal(ticks[0].ms, 1000);
  ticks[0].fn();
  level = 9;
  ticks[0].fn();
  const lines = [];
  r.flush((l) => lines.push(l));
  assert.match(lines[0], /q max=9 last=9$/);
  const stop2 = startGaugeSampler({ sample: () => { throw new Error("no"); }, recorder: r, setTimer: (fn) => (ticks.push({ fn }), { unref() {} }), clearTimer: () => {} });
  assert.doesNotThrow(() => ticks[ticks.length - 1].fn());
  stop();
  assert.equal(ticks.filter((t) => t.ms === 1000).length, 0);
  stop2();
});
