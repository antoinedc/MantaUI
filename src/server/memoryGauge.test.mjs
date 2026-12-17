import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { formatMemoryGauge, startMemoryGauge, createSpawnCounter, spawnLabel } from "./memoryGauge.mjs";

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

test("a spawn is labelled by command and subcommand only: option values, paths and branch names never reach the line", () => {
  assert.equal(spawnLabel("git", ["git", "-C", "/home/u/secret-repo", "merge-base", "--is-ancestor", "feat/x", "HEAD"]), "git+merge-base");
  assert.equal(spawnLabel("git", ["git", "-c", "user.name=x", "log", "-1"]), "git+log");
  assert.equal(spawnLabel("/usr/bin/tmux", ["tmux", "-L", "sock", "list-windows", "-a"]), "tmux+list-windows");
  assert.equal(spawnLabel("/bin/sh", ["/bin/sh", "-c", "rm -rf /home/u/private"]), "sh", "a shell command string is not a subcommand");
  assert.equal(spawnLabel("cat", ["cat", "/home/u/private.txt"]), "cat", "a path is not a subcommand");
  assert.equal(spawnLabel("node", ["node"]), "node");
  assert.equal(spawnLabel(null, undefined), "unknown");
});

test("the counter counts real child processes, busiest first, and starts again after each drain", async () => {
  const counter = createSpawnCounter();
  try {
    const run = (file, args) => new Promise((resolve) => execFile(file, args, () => resolve()));
    await Promise.all([run("git", ["--version"]), run("git", ["--version"]), run("git", ["-C", "/nonexistent-dir", "status"]), run("node", ["-e", "0"])]);
    const first = counter.drain();
    assert.equal(first.total, 4);
    assert.deepEqual(first.top, [["git", 2], ["git+status", 1], ["node", 1]]);
    assert.deepEqual(counter.drain(), { total: 0, top: [] }, "the count starts again");
  } finally {
    counter.stop();
  }
  await new Promise((resolve) => execFile("node", ["-e", "0"], () => resolve()));
  assert.equal(counter.drain().total, 0, "stopped: nothing more is counted");
});

test("the [mem] line carries spawns=<n>/min and the three busiest commands; without a counter it has no spawns field", () => {
  const base = { mem: {}, heap: {}, loop: {} };
  const line = formatMemoryGauge({ ...base, spawns: { total: 466, top: [["git+merge-base", 200], ["git+cherry", 90], ["tmux+list-windows", 60]] } });
  assert.match(line, / spawns=466\/min top=git\+merge-base:200,git\+cherry:90,tmux\+list-windows:60$/);
  assert.match(formatMemoryGauge({ ...base, spawns: { total: 0, top: [] } }), / spawns=0\/min top=-$/);
  assert.ok(!formatMemoryGauge(base).includes("spawns="));
});

test("each interval's line reports the spawns since the previous one", () => {
  const lines = [];
  const ticks = [];
  const drains = [{ total: 5, top: [["git+log", 5]] }, { total: 0, top: [] }];
  startMemoryGauge({
    log: (l) => lines.push(l),
    memoryUsage: () => ({}),
    heapStatistics: () => ({}),
    loopDelay: () => ({ p99Ms: 0, maxMs: 0 }),
    spawnCounter: { drain: () => drains.shift(), stop() {} },
    setTimer: (fn) => { ticks.push(fn); return { unref() {} }; },
    clearTimer: () => {},
  });
  ticks[0]();
  ticks[0]();
  assert.match(lines[0], /spawns=5\/min top=git\+log:5$/);
  assert.match(lines[1], /spawns=0\/min top=-$/);
});
