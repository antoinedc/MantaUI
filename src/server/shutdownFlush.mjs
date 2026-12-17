// shutdownFlush.mjs — flush write-behind state on SIGTERM / SIGINT, then exit.
//
// Installing a signal listener switches off Node's default "terminate", so the
// handler must end the process itself. It does so with `process.exit(128 + n)`
// rather than re-raising the signal: re-raising only terminates when ours is the
// LAST listener, and any other listener (a library's, a later addition) would
// silently turn a stop into a hang. Runs once however many signals arrive, and
// the flush is capped so a stuck disk cannot hold a shutdown up.
//
// `target.drain` (optional, drain.mjs) runs FIRST: stop accepting, let the requests in flight finish, close the sockets.
// It bounds itself (its own deadline) and only ever runs on these two signals, so a crash never waits on it.

export const SHUTDOWN_FLUSH_CAP_MS = 3_000;
const EXIT_CODES = { SIGINT: 130, SIGTERM: 143 };

/**
 * @param {{flush: () => Promise<unknown>, drain?: () => Promise<unknown>}} target
 * @param {{proc?: {once: Function}, exit?: (code: number) => void, setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout, capMs?: number}} [deps]
 */
export function installShutdownFlush(target, { proc = process, exit = (code) => process.exit(code), setTimer = setTimeout, clearTimer = clearTimeout, capMs = SHUTDOWN_FLUSH_CAP_MS } = {}) {
  let ran = false;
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
