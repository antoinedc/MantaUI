// hangWatchdog.worker.mjs — the watcher thread of hangWatchdog.mjs. It runs while the main thread is stuck, so everything it does when the
// limit is reached avoids that thread: the line goes straight to fd 2 (a worker's console is relayed through the main thread).

import { writeSync } from "node:fs";
import { workerData } from "node:worker_threads";

const { beat, limitMs, tickMs } = workerData;
const limitTicks = Math.ceil(limitMs / tickMs);
let seen = Atomics.load(beat, 0);
let silentTicks = 0;

setInterval(() => {
  const now = Atomics.load(beat, 0);
  silentTicks = now === seen ? silentTicks + 1 : 0;
  seen = now;
  if (silentTicks < limitTicks) return;
  try {
    writeSync(2, `[hang-watch] main thread silent for ${Math.round((silentTicks * tickMs) / 1000)}s (a hang, or an out-of-memory snapshot being written); ending the server on purpose (SIGKILL) so it is restarted\n`);
  } finally {
    process.kill(process.pid, "SIGKILL"); // even if the log cannot be written
  }
}, tickMs);
