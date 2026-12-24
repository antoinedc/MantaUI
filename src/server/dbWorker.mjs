// dbWorker.mjs — the worker_thread side of dbOffload.mjs. Owns its OWN read-only
// DatabaseSync, so a multi-second synchronous query blocks only this thread.
// Protocol: parent → {id, task, path, storePath, args}; worker → {id, ok, result} | {id, ok:false, error}.
// Read-only is a hard invariant: the handle is opened { readOnly: true } and no
// task here writes.

import { parentPort } from "node:worker_threads";
import { TASKS, runOverFiles } from "./dbTasks.mjs";
import { openStoreReader } from "../coordinator/store/readers.mjs";
import { archiveStamp, attachArchive } from "./historyArchiveFile.mjs";

let handle = null;
let handlePath = null;
let handleArchive = null;
let sqlite = null;

async function openFor(path) {
  if (!path) throw new Error("no readable opencode.db");
  if (handle && handlePath === path && handle.isOpen !== false && archiveStamp(path) === handleArchive) return handle;
  drop();
  sqlite ??= await import("node:sqlite");
  handle = new sqlite.DatabaseSync(path, { readOnly: true });
  handlePath = path;
  try {
    handle.exec("PRAGMA busy_timeout = 5000");
  } catch {
    /* non-fatal, same as opencodeDb */
  }
  try {
    handleArchive = attachArchive(handle, path);
  } catch (e) {
    drop();
    throw e;
  }
  return handle;
}

function drop() {
  try {
    handle?.close();
  } catch {
    /* already closed */
  }
  handle = null;
}

parentPort.on("message", async (msg) => {
  const { id, task, path, storePath, args } = msg ?? {};
  try {
    const fn = TASKS[task];
    if (typeof fn !== "function") throw new Error(`unknown db task: ${task}`);
    let result;
    if (storePath) {
      // the file is opened here and a failure handed on: the store still answers when OpenCode's database can't
      const engine = await openFor(path).then((db) => () => db, (e) => () => {
        throw e;
      });
      result = runOverFiles(task, args ?? {}, { engine, store: () => openStoreReader(storePath) });
      if (result.unreadable.includes("opencode")) drop(); // the handle may be left in a bad state
    } else result = fn(await openFor(path), args ?? {});
    parentPort.postMessage({ id, ok: true, result });
  } catch (e) {
    // A failed query may leave the handle in a bad state; reopen next time.
    drop();
    parentPort.postMessage({ id, ok: false, error: { message: String(e?.message ?? e), code: e?.code ?? null } });
  }
});
