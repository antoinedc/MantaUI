// historyArchiveWorker.mjs — every write to the conversation archive happens here, in a worker thread of its own (historyArchiveFile.mjs):
// a full-sync write of a long conversation must never hold the server's event loop. Writes are rare and run one at a time.

import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { copyVerified, removeFromArchive, verifyArchived } from "./historyArchiveFile.mjs";

const OPS = { copy: copyVerified, verify: verifyArchived, remove: removeFromArchive };

let queue = Promise.resolve();

/** Run one write op (`copy` | `verify` | `remove`) with `args`, after those already asked for. */
export function runArchiveWrite(op, args) {
  const run = () =>
    new Promise((resolve, reject) => {
      const worker = new Worker(new URL(import.meta.url), { workerData: { historyArchiveWrite: { op, args } } });
      worker.once("message", (m) => (m.ok ? resolve(m.result) : reject(new Error(m.error))));
      worker.once("error", reject);
      // after a message this rejects an already-settled promise, which is nothing
      worker.once("exit", (code) => reject(new Error(`the archive writer exited (${code}) without an answer`)));
    });
  const next = queue.then(run, run);
  queue = next;
  return next;
}

if (!isMainThread && workerData?.historyArchiveWrite) {
  const { op, args } = workerData.historyArchiveWrite;
  try {
    const sqlite = await import("node:sqlite");
    parentPort.postMessage({ ok: true, result: OPS[op](sqlite, args) });
  } catch (e) {
    parentPort.postMessage({ ok: false, error: String(e?.message ?? e) });
  }
}
