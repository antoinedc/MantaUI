// A wall-clock deadline for a child process that stays right when manta-server's OWN main thread freezes.
//
// A bare `setTimeout(kill, ms)` armed at spawn judges the child by the clock alone. If the main thread is blocked for longer
// than `ms`, Node runs the expired timer BEFORE it reads the child's exit and closed pipes (those arrive as I/O, read later in
// the same loop turn), so a child that finished in 10 ms is killed and reported as timed out. The tracker saw 15 such
// "tmux timed out after 10s" in 3 days, 14 of them in a minute where the server's loop was blocked for 10 s or more.
//
// So when the timer fires this waits one `setImmediate` (the check phase, after the poll phase has read pending child I/O),
// then decides:
//   1. the caller already cleared the deadline (the child closed while we waited): nothing to do;
//   2. the child has exited but its `close` hasn't come (a grandchild holds a pipe open), or it hasn't started yet (the spawn
//      helper, spawnHelper.mjs, only gets the request once our loop runs, so a freeze delays the start itself), or the timer
//      fired more than LATE_MS late (our thread was frozen; a child blocked writing to a full pipe has only just been read):
//      one grace of GRACE_MS, then decide again;
//   3. otherwise, or after the grace: `onExpire()`: the caller kills the child and rejects.
// A child that has already exited is never killed here. The grace is given at most once, so a real hang dies by ms + GRACE_MS
// (plus the stall). Every timer is unref'd.
//
// `child` is read for `exitCode` / `signalCode` / `pid` only (a ChildProcess or the helper's look-alike, whose `pid` is
// undefined until the process has started; a fake without these counts as started and still running).
// Limit: a child that writes more than a pipe holds, with a freeze ending less than LATE_MS past `ms`, still times out.
//
// The runners stay separate (env, progress, abort and error words differ); this is only the deadline they share.

export const LATE_MS = 1000;
export const GRACE_MS = 2000;

/** `armChildDeadline(child, ms, { onExpire, label })` → `{ clear() }`. `label` names the runner in the one log line. */
export function armChildDeadline(child, ms, { onExpire, label = "child" } = {}) {
  let done = false;
  let graceGiven = false;
  let timer = null;
  let armedAt = Date.now();
  let armedFor = ms;

  const hasExited = () => child.exitCode != null || child.signalCode != null;

  const notStarted = () => "pid" in child && child.pid === undefined;

  const arm = (delay) => {
    armedAt = Date.now();
    armedFor = delay;
    timer = setTimeout(onTimer, delay);
    timer.unref();
  };

  function onTimer() {
    const lateMs = Date.now() - armedAt - armedFor;
    setImmediate(() => decide(lateMs));
  }

  function decide(lateMs) {
    if (done) return;
    if (!graceGiven && hasExited()) {
      graceGiven = true;
      arm(GRACE_MS);
      return;
    }
    if (!graceGiven && (notStarted() || lateMs > LATE_MS)) {
      graceGiven = true;
      console.warn(`[${label}] deadline fired ${Math.round(lateMs / 1000)}s late (main thread busy); waiting ${GRACE_MS / 1000}s more`);
      arm(GRACE_MS);
      return;
    }
    done = true;
    onExpire();
  }

  arm(ms);
  return {
    clear() {
      done = true;
      if (timer) clearTimeout(timer);
    },
  };
}
