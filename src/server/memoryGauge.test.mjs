import { test } from "node:test";
import assert from "node:assert/strict";
import { formatMemoryGauge, startMemoryGauge } from "./memoryGauge.mjs";

const MB = 1024 * 1024;

test("the gauge line names the live heap, its limit, native memory and the event-loop delay in plain numbers", () => {
  const line = formatMemoryGauge({
    mem: { rss: 2400 * MB, heapUsed: 1650 * MB, heapTotal: 2300 * MB, external: 90 * MB, arrayBuffers: 30 * MB },
    heap: { heap_size_limit: 4144 * MB, malloced_memory: 12 * MB, number_of_native_contexts: 4, number_of_detached_contexts: 0 },
    loop: { p99Ms: 120.4, maxMs: 903.1 },
  });
  assert.match(line, /^\[mem\] /);
  for (const part of ["rss=2400MB", "heapUsed=1650MB", "heapTotal=2300MB", "limit=4144MB", "used=40%", "external=90MB", "arrayBuffers=30MB", "contexts=4", "detached=0", "loopP99=120ms", "loopMax=903ms"]) {
    assert.ok(line.includes(part), `${part} missing in: ${line}`);
  }
});

test("it logs one line per interval, from the real numbers it is handed, and stops cleanly", () => {
  const lines = [];
  const ticks = [];
  let n = 0;
  const stop = startMemoryGauge({
    intervalMs: 60_000,
    log: (l) => lines.push(l),
    memoryUsage: () => ({ rss: ++n * MB, heapUsed: MB, heapTotal: MB, external: 0, arrayBuffers: 0 }),
    heapStatistics: () => ({ heap_size_limit: 100 * MB, malloced_memory: 0, number_of_native_contexts: 1, number_of_detached_contexts: 0 }),
    loopDelay: () => ({ p99Ms: 1, maxMs: 2 }),
    setTimer: (fn, ms) => { ticks.push({ fn, ms }); return { unref() {} }; },
    clearTimer: () => ticks.splice(0),
  });
  assert.equal(ticks.length, 1);
  assert.equal(ticks[0].ms, 60_000);
  ticks[0].fn();
  ticks[0].fn();
  assert.equal(lines.length, 2);
  assert.match(lines[1], /rss=2MB/);
  stop();
  assert.equal(ticks.length, 0);
});

test("a failing probe never throws out of the timer", () => {
  const ticks = [];
  startMemoryGauge({
    log: () => {},
    memoryUsage: () => { throw new Error("boom"); },
    loopDelay: () => ({ p99Ms: 0, maxMs: 0 }),
    setTimer: (fn) => { ticks.push(fn); return { unref() {} }; },
    clearTimer: () => {},
  });
  assert.doesNotThrow(() => ticks[0]());
});

test("index.mjs starts the gauge", async () => {
  const { readFile } = await import("node:fs/promises");
  const src = await readFile(new URL("./index.mjs", import.meta.url), "utf-8");
  assert.match(src, /startMemoryGauge\(\)/);
});
