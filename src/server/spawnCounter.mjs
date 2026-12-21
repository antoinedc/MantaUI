// spawnCounter.mjs — how many child processes the server starts, from where, and what each start costs the main thread.
//
// WHY (docs/reviews/2026-12-20-fix-design-backend-speed.md §2, brief B2a). 56% of the sampled freeze time was inside `spawn`: on Linux
// Node 22 (libuv 1.51) starts a child with fork(), whose cost grows with the parent's memory (1–2 GB here), and the server starts ~465
// children a minute. Nobody could say WHICH callers. This wraps `child_process.spawn` / `execFile` / `exec`, times the SYNCHRONOUS part
// of each call (the part that blocks the event loop; the child's own run time is not counted) and records it under the caller, so the
// minute's `[latency] spawn 60s | <caller> n= p50= p95= max= sum=` line names the top spawners by cost.
//
// CALLER = the label set with `withSpawnSource()` when there is one (simple-git spawns from inside node_modules, where no `src/` frame
// is on the stack; the label says what is run: `knowledge/gitRunner.mjs git rev-parse`), else the first `src/` frame of the call's stack
// that is not a shared runner, and the program started: `server/status.mjs:120 tmux`. The runners every tmux command and 11 modules'
// git calls go through (`tmux.mjs`, `gitExec.mjs`) are skipped, since they would put every caller under one name; a call made from
// nothing but runner frames is named by the first of them. Never an argument, a path of the user or an environment value.
// Cardinality is bounded by the recorder (MAX_KEYS, the rest under "(other)").
//
// No behaviour change: every call is passed through with its own `this` and arguments, and the return value is the original's.
// `exec` calls `execFile` through the module object, so only the outermost call of a nest is counted (one start, one sample).

import { AsyncLocalStorage } from "node:async_hooks";
import { basename } from "node:path";
import { performance } from "node:perf_hooks";
import { definePromisifiedExec } from "./execPromisified.mjs";
import { latency } from "./latencyStats.mjs";

export const SPAWN_KIND = "spawn";
/** The caller name when no `src/` frame and no label say where a start came from. */
export const UNKNOWN_CALLER = "(no src frame)";

const sourceStore = new AsyncLocalStorage();

/**
 * Run `fn` with `label` as the caller of every child process started from it (also from later ticks it schedules: the label follows
 * the async chain). For code that starts a process from inside a library, where the stack names no `src/` frame.
 */
export function withSpawnSource(label, fn) {
  return sourceStore.run(String(label), fn);
}

const SRC_FRAME = /[\\/]src[\\/]((?:server|shared)[\\/][^:)\s]+\.(?:mjs|js|ts|cjs)):(\d+)/;
const SELF_FILE = /spawnCounter\.mjs|execPromisified\.mjs|spawnHelper\.mjs|spawnSeam\.mjs/;
/** Files whose only job is to run a command for someone else: the caller is the frame above them. */
const SHARED_RUNNER = /^server\/(?:tmux|gitExec)\.mjs:/;

/** The first `src/` frame of a stack text that is not this seam's own file or a shared runner, as `server/file.mjs:47`, or null. */
export function callerFromStack(stack) {
  let runner = null;
  for (const line of String(stack ?? "").split("\n")) {
    if (SELF_FILE.test(line)) continue;
    const m = SRC_FRAME.exec(line);
    if (!m) continue;
    const frame = `${m[1].replaceAll("\\", "/")}:${m[2]}`;
    if (!SHARED_RUNNER.test(frame)) return frame;
    runner ??= frame;
  }
  return runner;
}

/** The program a call starts, for the caller name: `git` for `/usr/bin/git`, the first word of an `exec` command line. */
export function programOf(name, args) {
  const first = args[0];
  if (typeof first !== "string" || first === "") return "?";
  const word = name === "exec" ? first.trim().split(/\s+/)[0] : first;
  return basename(word).slice(0, 40) || "?";
}

function captureStack() {
  const holder = {};
  const before = Error.stackTraceLimit;
  Error.stackTraceLimit = 20;
  Error.captureStackTrace(holder, captureStack);
  Error.stackTraceLimit = before;
  return holder.stack;
}

/**
 * Wrap `cp.spawn`, `cp.execFile` and `cp.exec` (the child_process module object, or a stand-in in a test) so each outermost call is
 * timed into `recorder.observe("spawn", caller, ms)`. Returns `uninstall()`. The ES-module view of the builtin must be refreshed by
 * the caller (`module.syncBuiltinESMExports()`, see spawnSeam.mjs): this only replaces properties.
 */
export function installSpawnCounter({ cp, recorder = latency, now = () => performance.now() } = {}) {
  const originals = {};
  let depth = 0;

  function wrap(name) {
    const orig = cp[name];
    originals[name] = orig;
    const wrapped = function (...args) {
      if (depth > 0) return orig.apply(this, args);
      depth += 1;
      const t0 = now();
      let t1;
      try {
        return orig.apply(this, args);
      } finally {
        t1 = now();
        depth -= 1;
        // after the clock stopped: naming the caller must not count as the cost it measures
        const caller = sourceStore.getStore() ?? `${callerFromStack(captureStack()) ?? UNKNOWN_CALLER} ${programOf(name, args)}`;
        recorder.observe(SPAWN_KIND, caller, t1 - t0);
      }
    };
    Object.defineProperty(wrapped, "name", { value: name });
    cp[name] = wrapped;
    return wrapped;
  }

  wrap("spawn");
  const wrappedExecFile = wrap("execFile");
  const wrappedExec = wrap("exec");

  // `promisify(execFile)` / `promisify(exec)` resolve `{stdout, stderr}` through a custom function bound to the ORIGINAL; give the
  // wrappers one that goes through them (same result shape as Node's: `.child` on the promise, stdout/stderr on a rejection).
  definePromisifiedExec(wrappedExecFile);
  definePromisifiedExec(wrappedExec);

  return function uninstall() {
    for (const [name, orig] of Object.entries(originals)) cp[name] = orig;
  };
}
