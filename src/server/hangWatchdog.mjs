// hangWatchdog.mjs — a hung manta-server ends itself, so the service manager restarts it
// (docs/superpowers/specs/2026-12-24-server-hang-recovery.md).
//
// The main thread bumps a counter in shared memory; a worker thread of its own (hangWatchdog.worker.mjs) reads it every `tickMs`. After
// `limitMs` worth of reads in a row with no change it writes one line and SIGKILLs the process: a failure, so `Restart=on-failure` applies.
// Silence is COUNTED, never measured between clock times: on macOS the clock Node reads runs on during sleep, and a long wake would
// otherwise end a healthy server. The graceful stop (shutdownFlush.mjs) only ever waits asynchronously, so the counter keeps moving.
// Not shared with the freeze profiler: that thread parses large profiles and can run out of memory, and it can be switched off.

import { Worker } from "node:worker_threads";

export const HANG_LIMIT_MS = 120_000;
export const HANG_TICK_MS = 1000;
const WORKER_URL = new URL("./hangWatchdog.worker.mjs", import.meta.url);

/** Start watching the calling thread. The arguments are for tests. A watcher that cannot start or dies is one log line, never a failure. */
export function startHangWatchdog({ limitMs = HANG_LIMIT_MS, tickMs = HANG_TICK_MS, workerUrl = WORKER_URL, warn = (line) => console.warn(line) } = {}) {
  let timer;
  let reported = false;
  const stopped = (why) => {
    clearInterval(timer);
    if (reported) return;
    reported = true;
    warn(`[hang-watch] the watcher stopped, a hung server will not be restarted: ${why}`);
  };
  try {
    const beat = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    const worker = new Worker(workerUrl, { workerData: { beat, limitMs, tickMs }, execArgv: [] });
    worker.on("error", (e) => stopped(e?.message ?? e));
    worker.on("exit", (code) => stopped(`its thread exited (${code})`));
    worker.unref();
    timer = setInterval(() => Atomics.add(beat, 0, 1), tickMs / 2);
    timer.unref();
  } catch (e) {
    stopped(e?.message ?? e);
  }
}
