// shutdownFlush.mjs — flush write-behind state on SIGTERM / SIGINT, then exit.
//
// Installing a signal listener switches off Node's default "terminate", so the
// handler must end the process itself. Re-raising the signal is not enough: it
// only terminates when ours is the LAST listener, and any other listener (a
// library's, a later addition) would silently turn a stop into a hang. Runs once
// however many signals arrive, and the flush is capped so a stuck disk cannot
// hold a shutdown up.
//
// It does NOT end with `process.exit()` either (`endProcess`): on Node 24 that
// joins V8's background threads and can deadlock (nodejs/node#66171), until
// systemd's stop timeout. `--no-maglev --no-concurrent-sparkplug` does not close
// every path into it, so the process SIGKILLs itself, after the flush: nothing is
// joined. SIGKILL rather than SIGTERM because systemd counts a SIGTERM death as
// clean, and `Restart=on-failure` would then no longer restart after a plain
// `kill`. The Node we ship now has the fix, but `process.exit` can come back only when no supported box runs an older Node.
//
// NO EXIT WAITS FOR A DEBUGGER. Once someone has opened the debugger port (SIGUSR1), Node ends the process only when every inspector session
// is gone, and the freeze profiler's never is: the exit hangs, and an uncaught error is never printed. So each way out closes the inspector
// first: `endProcess` before its kill, and an uncaught error or rejection after writing itself to stderr.
//
// `target.drain` (optional, drain.mjs) runs FIRST: stop accepting, let the requests in flight finish, close the sockets.
// It bounds itself (its own deadline) and only ever runs on these two signals, so a crash never waits on it.

import { writeSync } from "node:fs";
import inspector from "node:inspector";
import { inspect } from "node:util";

export const SHUTDOWN_FLUSH_CAP_MS = 3_000;
const EXIT_CODES = { SIGINT: 130, SIGTERM: 143 };

function closeInspector() {
  try {
    inspector.close();
  } catch (e) {
    console.warn("[shutdown] could not close the inspector:", e?.message ?? e);
  }
}

/** The observer of an uncaught error or rejection: Node still ends the process as a failure afterwards. */
function reportFatal(error) {
  try {
    writeSync(2, `[fatal] ${inspect(error)}\n`); // synchronous: whatever follows may block
  } catch {
    // stderr is full or gone: a throw here would replace the original error
  }
  closeInspector();
}

/**
 * End the process without Node's exit path: 'exit' listeners, then SIGKILL to itself. `code` reaches the listeners, and is the exit
 * status only if the kill did not end the process (pid 1 ignores its own signals).
 */
export function endProcess(code, { proc = process } = {}) {
  try {
    proc.emit("exit", code);
  } catch (e) {
    console.warn("[shutdown] exit listener failed:", e?.message ?? e);
  }
  // So the journal's "status=9/KILL" after a stop is not read as the hang, or as the kernel's out-of-memory killer.
  console.log("[shutdown] done; ending with SIGKILL on purpose (nodejs/node#66171)");
  closeInspector();
  try {
    proc.kill(proc.pid, "SIGKILL");
  } catch (e) {
    console.warn("[shutdown] could not kill own process:", e?.message ?? e);
  }
  proc.exit(code);
}

/**
 * @param {{flush: () => Promise<unknown>, drain?: () => Promise<unknown>}} target
 * @param {{proc?: {once: Function}, exit?: (code: number) => void, setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout, capMs?: number}} [deps]
 */
export function installShutdownFlush(target, { proc = process, exit = endProcess, setTimer = setTimeout, clearTimer = clearTimeout, capMs = SHUTDOWN_FLUSH_CAP_MS } = {}) {
  let ran = false;
  proc.on?.("uncaughtExceptionMonitor", reportFatal);
  for (const signal of Object.keys(EXIT_CODES)) {
    proc.once(signal, () => {
      if (ran) return;
      ran = true;
      let exited = false;
      let cap = null;
      const finish = () => {
        if (exited) return;
        exited = true;
        if (cap !== null) clearTimer(cap);
        exit(EXIT_CODES[signal]);
      };
      Promise.resolve()
        .then(() => target.drain?.())
        .catch((e) => console.warn("[shutdown] drain failed:", e?.message ?? e))
        .then(() => {
          cap = setTimer(finish, capMs);
          return target.flush();
        })
        .then(finish, finish);
    });
  }
}
