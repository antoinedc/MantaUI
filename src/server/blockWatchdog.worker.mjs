// blockWatchdog.worker.mjs — the worker thread of the freeze profiler (blockProfiler.mjs starts it; the decisions are in blockWatchdog.mjs).
// It keeps running while the main thread is frozen, which is the point: it connects an inspector session to the main thread
// (`connectToMainThread`) and, through createWatchdog, samples a freeze from outside. While the main thread is healthy it costs one
// shared-memory read every `pollMs`; no profiler runs and nothing touches the disk.

import { Session } from "node:inspector";
import { parentPort, workerData } from "node:worker_threads";
import { createWatchdog } from "./blockWatchdog.mjs";

const { beat: sab, pollMs, ...config } = workerData;

const session = new Session();
session.connectToMainThread();
const send = (method, params) =>
  new Promise((resolve, reject) => session.post(method, params, (err, res) => (err ? reject(err) : resolve(res))));

const watchdog = createWatchdog({ ...config, beat: new BigInt64Array(sab), send, post: (msg) => parentPort.postMessage(msg) });
setInterval(watchdog.tick, pollMs);
parentPort.on("message", (m) => {
  if (m?.type === "capture") watchdog.capture(m).catch((e) => parentPort.postMessage({ type: "captured", id: m.id, error: String(e?.message ?? e) }));
});
