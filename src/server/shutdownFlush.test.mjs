import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { endProcess, installShutdownFlush } from "./shutdownFlush.mjs";

function fakeProc() {
  const handlers = new Map();
  return { once: (sig, fn) => handlers.set(sig, fn), emit: (sig) => handlers.get(sig)?.() };
}
const settle = () => new Promise((r) => setImmediate(r));

test("SIGTERM flushes, then exits 143; SIGINT exits 130 — it ends the process itself instead of re-raising the signal", async () => {
  for (const [signal, code] of [["SIGTERM", 143], ["SIGINT", 130]]) {
    const proc = fakeProc();
    const exits = [];
    let flushed = 0;
    installShutdownFlush({ flush: async () => void flushed++ }, { proc, exit: (c) => exits.push(c) });
    proc.emit(signal);
    await settle();
    assert.equal(flushed, 1);
    assert.deepEqual(exits, [code]);
  }
});

test("a flush that never finishes is cut off by the cap; a flush that throws still exits", async () => {
  const proc = fakeProc();
  const exits = [];
  const timers = [];
  installShutdownFlush({ flush: () => new Promise(() => {}) }, { proc, exit: (c) => exits.push(c), setTimer: (fn, ms) => (timers.push([fn, ms]), timers.length), clearTimer: () => {}, capMs: 3_000 });
  proc.emit("SIGTERM");
  await settle();
  assert.deepEqual(exits, [], "still waiting for the flush");
  assert.equal(timers[0][1], 3_000);
  timers[0][0]();
  assert.deepEqual(exits, [143]);

  const proc2 = fakeProc();
  const exits2 = [];
  installShutdownFlush({ flush: async () => { throw new Error("disk"); } }, { proc: proc2, exit: (c) => exits2.push(c) });
  proc2.emit("SIGINT");
  await settle();
  assert.deepEqual(exits2, [130]);
});

test("it runs once: a second signal, or the other signal, does not flush or exit again", async () => {
  const proc = fakeProc();
  const exits = [];
  let flushed = 0;
  installShutdownFlush({ flush: async () => void flushed++ }, { proc, exit: (c) => exits.push(c) });
  proc.emit("SIGTERM");
  proc.emit("SIGTERM");
  proc.emit("SIGINT");
  await settle();
  assert.equal(flushed, 1);
  assert.deepEqual(exits, [143]);
});

test("the drain runs first and is waited for; the flush and the exit come after it", async () => {
  const proc = fakeProc();
  const exits = [];
  const order = [];
  let finishDrain;
  installShutdownFlush(
    {
      drain: () => new Promise((resolve) => { order.push("drain:start"); finishDrain = () => { order.push("drain:end"); resolve(); }; }),
      flush: async () => void order.push("flush"),
    },
    { proc, exit: (c) => exits.push(c) },
  );
  proc.emit("SIGTERM");
  await settle();
  assert.deepEqual(order, ["drain:start"], "no flush and no exit while requests are still draining");
  assert.deepEqual(exits, []);
  finishDrain();
  await settle();
  assert.deepEqual(order, ["drain:start", "drain:end", "flush"]);
  assert.deepEqual(exits, [143]);
});

test("a drain that throws is reported and the flush and the exit still happen", async () => {
  const proc = fakeProc();
  const exits = [];
  let flushed = 0;
  const warnings = [];
  const realWarn = console.warn;
  console.warn = (...a) => warnings.push(a.join(" "));
  try {
    installShutdownFlush({ drain: async () => { throw new Error("socket stuck"); }, flush: async () => void flushed++ }, { proc, exit: (c) => exits.push(c) });
    proc.emit("SIGTERM");
    await settle();
  } finally {
    console.warn = realWarn;
  }
  assert.equal(flushed, 1);
  assert.deepEqual(exits, [143]);
  assert.match(warnings.join("\n"), /drain failed: socket stuck/);
});

test("the flush cap starts after the drain, so a long drain does not eat the flush's time", async () => {
  const proc = fakeProc();
  const timers = [];
  let finishDrain;
  installShutdownFlush(
    { drain: () => new Promise((r) => (finishDrain = r)), flush: () => new Promise(() => {}) },
    { proc, exit: () => {}, setTimer: (fn, ms) => (timers.push([fn, ms]), timers.length), clearTimer: () => {}, capMs: 3_000 },
  );
  proc.emit("SIGTERM");
  await settle();
  assert.equal(timers.length, 0);
  finishDrain();
  await settle();
  assert.deepEqual(timers.map(([, ms]) => ms), [3_000]);
});

function endFake({ kill } = {}) {
  const calls = [];
  const proc = {
    pid: 4242,
    emit: (...a) => calls.push(["emit", ...a]),
    kill: (...a) => { calls.push(["kill", ...a]); kill?.(); },
    exit: (c) => calls.push(["exit", c]),
  };
  return { proc, calls };
}

test("ending the process runs the 'exit' listeners, then SIGKILLs itself; process.exit is only for a kill that did not end it", () => {
  const { proc, calls } = endFake();
  endProcess(143, { proc });
  // exit comes after kill here only because a fake kill does not end anything (a real pid 1 ignores its own signal too)
  assert.deepEqual(calls, [["emit", "exit", 143], ["kill", 4242, "SIGKILL"], ["exit", 143]]);
});

test("an 'exit' listener or a kill that throws is reported and the process still ends", () => {
  const warnings = [];
  const realWarn = console.warn;
  console.warn = (...a) => warnings.push(a.join(" "));
  try {
    const a = endFake();
    a.proc.emit = () => { throw new Error("bad listener"); };
    endProcess(130, { proc: a.proc });
    assert.deepEqual(a.calls, [["kill", 4242, "SIGKILL"], ["exit", 130]]);
    const b = endFake({ kill: () => { throw new Error("EPERM"); } });
    endProcess(143, { proc: b.proc });
    assert.deepEqual(b.calls.at(-1), ["exit", 143]);
  } finally {
    console.warn = realWarn;
  }
  assert.match(warnings.join("\n"), /bad listener/);
  assert.match(warnings.join("\n"), /EPERM/);
});

// The recipe of nodejs/node's test-process-exit-background-gc.js (nodejs/node#66171): a threadpool job keeps the main thread out
// of JS while --stress-concurrent-allocation parks a V8 worker waiting for a GC. On Node 24, process.exit() then hangs for good.
const HANGING_EXIT = `
import { pbkdf2, pbkdf2Sync } from "node:crypto";
import { installShutdownFlush } from ${JSON.stringify(new URL("./shutdownFlush.mjs", import.meta.url).href)};
installShutdownFlush({ flush: async () => console.log("flushed") });
process.once("exit", (code) => console.log("exit listener " + code));
const keep = [];
for (let i = 0; i < 1e5; i++) keep.push({ i });
const start = process.hrtime.bigint();
pbkdf2Sync("top secret", "0123456789abcdef", 2e5, 64, "sha512");
const iterations = Math.ceil(1e9 / (Number(process.hrtime.bigint() - start) / 2e5));
setTimeout(() => {
  pbkdf2("top secret", "0123456789abcdef", iterations, 64, "sha512", () => {});
  for (let i = 0; i < 40; i++) new Array(1e5).fill(i);
  process.emit("SIGTERM");
}, 300);
`;

test("e2e: a stop ends the process even in the state where process.exit() deadlocks, after the flush and the 'exit' listeners", async () => {
  const child = spawn(process.execPath, ["--stress-concurrent-allocation", "--input-type=module", "-e", HANGING_EXIT], { stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  child.stdout.on("data", (c) => (out += c));
  let timer;
  try {
    const { code, signal } = await Promise.race([
      new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal }))),
      new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`the process did not exit; output: ${out}`)), 30_000))),
    ]);
    assert.deepEqual({ code, signal }, { code: null, signal: "SIGKILL" });
    assert.match(out, /flushed\nexit listener 143\n/);
  } finally {
    clearTimeout(timer);
    child.kill("SIGKILL");
  }
});
