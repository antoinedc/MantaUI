// dbOffload.mjs — run a heavy READ-ONLY opencode.db task (dbTasks.mjs) OFF the
// main thread, in a worker_thread with its own read-only DatabaseSync.
//
// The contract callers rely on:
//   • the event loop never waits on the query (the worker owns the synchronous
//     node:sqlite call);
//   • a hard wall-clock timeout per job: past it the caller is released with a
//     DbOffloadError("timeout") and that worker is abandoned (a native call can't
//     be interrupted; the thread dies when it returns) and replaced — so one
//     pathological query can't wedge every later job;
//   • at most MAX_WORKERS live workers + a cap on abandoned ones, so a stuck
//     query can't turn into unbounded threads (new jobs then fail fast with
//     "busy" and the caller degrades).
// Two LANES, each with its own workers, queue and abandoned count (design:
// docs/reviews/2026-12-22-fix-design-db-read-lane.md). "user" is for the short
// reads a person is waiting on: they never queue behind a background history
// scan, and their limit runs from the call, queue time included. "background"
// (the default) is everything else; its limit starts when a job gets a worker.
// Text search is background even though a person waits on it: it can take
// seconds, and one starts at every typing pause.
// The caller names the lane at the read; workers are never borrowed between lanes.
// Tasks also carry their own cooperative `budgetMs`, so the normal path is a
// partial-but-prompt answer; the timeout here is only the backstop.
//
// Modes: "worker" (default) or "inline" (run the task on the main thread — for
// tests and `MANTA_DB_OFFLOAD=inline`; never for production).

import { Worker } from "node:worker_threads";
import { getDb, currentDbPath, isSharedHandle } from "./opencodeDb.mjs";
import { TASKS, runOverFiles } from "./dbTasks.mjs";
import { openStoreReader, storeFile } from "../coordinator/store/readers.mjs";

export class DbOffloadError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "DbOffloadError";
    this.code = code;
  }
}

const MAX_WORKERS = 2;
const MAX_ABANDONED = 3;
const GRACE_MS = 10_000; // on top of a task's own budget

let mode = process.env.MANTA_DB_OFFLOAD === "inline" ? "inline" : "worker";
let workerFactory = () => new Worker(new URL("./dbWorker.mjs", import.meta.url));
let nextId = 1;
const newLane = () => ({ pool: [] /* { worker, busy: job|null } */, queue: [] /* pending jobs */, abandoned: 0 });
const lanes = { user: newLane(), background: newLane() };
const allLanes = Object.values(lanes);

export function _setOffloadMode(m) {
  mode = m === "inline" ? "inline" : "worker";
}
/** Test seam: a worker factory (e.g. one that never answers). */
export function _setWorkerFactory(f) {
  workerFactory = f ?? (() => new Worker(new URL("./dbWorker.mjs", import.meta.url)));
}
export function _stats() {
  const total = (of) => allLanes.reduce((n, lane) => n + of(lane), 0);
  return { workers: total((l) => l.pool.length), queued: total((l) => l.queue.length), abandoned: total((l) => l.abandoned) };
}
/** Test/shutdown: drop every worker. */
export async function _shutdownOffload() {
  const all = allLanes.flatMap((lane) => lane.pool.splice(0));
  for (const lane of allLanes) {
    for (const job of lane.queue.splice(0)) {
      clearTimeout(job.timer);
      job.reject(new DbOffloadError("closed", "offload shut down"));
    }
  }
  await Promise.all(all.map((s) => s.worker.terminate().catch(() => {})));
}
/** The same, for the history-file rebuild: a worker's own handle must not outlive the file it opened (historyShrink.mjs). */
export const closeDbWorkers = _shutdownOffload;

function spawn(lane) {
  const worker = workerFactory();
  const slot = { worker, busy: null };
  worker.on("message", (m) => {
    const job = slot.busy;
    if (!job || m?.id !== job.id) return; // a late answer from an abandoned job
    finish(lane, slot, job);
    if (m.ok) job.resolve(m.result);
    else job.reject(new DbOffloadError("task_failed", m.error?.message ?? "db task failed"));
  });
  const onDead = (err) => {
    const i = lane.pool.indexOf(slot);
    if (i >= 0) lane.pool.splice(i, 1);
    const job = slot.busy;
    if (job) {
      finish(lane, slot, job);
      job.reject(new DbOffloadError("worker_failed", `db worker exited: ${err?.message ?? "exit"}`));
    }
    pump(lane);
  };
  worker.on("error", onDead);
  worker.on("exit", () => {
    if (slot.abandoned) lane.abandoned = Math.max(0, lane.abandoned - 1);
    onDead();
  });
  // After the listeners: adding a 'message' listener re-refs the port, and an idle
  // db worker must never keep the process (a test run, a clean shutdown) alive.
  worker.unref?.();
  lane.pool.push(slot);
  return slot;
}

function finish(lane, slot, job) {
  clearTimeout(job.timer);
  if (slot.busy === job) {
    slot.busy = null;
    slot.worker.unref?.(); // idle workers never keep the process alive
  }
  pump(lane);
}

const timeoutError = (job) => new DbOffloadError("timeout", `db task ${job.task} exceeded ${job.timeoutMs} ms`);

// The job's time is up: still queued, it just leaves the queue (no worker is stopped for it); running, its worker is abandoned.
function expire(lane, job) {
  const queued = lane.queue.indexOf(job);
  if (queued >= 0) {
    lane.queue.splice(queued, 1);
    job.reject(timeoutError(job));
    return;
  }
  const slot = lane.pool.find((s) => s.busy === job);
  if (!slot) return;
  // Abandon: the caller is released NOW; the thread is replaced.
  slot.abandoned = true;
  lane.abandoned++;
  slot.busy = null;
  lane.pool.splice(lane.pool.indexOf(slot), 1);
  slot.worker.terminate().catch(() => {});
  job.reject(timeoutError(job));
  pump(lane);
}

function arm(lane, job, ms) {
  job.timer = setTimeout(() => expire(lane, job), ms);
  job.timer.unref?.();
}

function pump(lane) {
  while (lane.queue.length) {
    // A deadline can pass before its timer gets to run (a busy main thread): don't start such a job just to abandon its worker.
    if (Date.now() >= lane.queue[0].deadlineAt) {
      const late = lane.queue.shift();
      clearTimeout(late.timer);
      late.reject(timeoutError(late));
      continue;
    }
    let slot = lane.pool.find((s) => !s.busy && !s.abandoned);
    if (!slot && lane.pool.filter((s) => !s.abandoned).length < MAX_WORKERS) slot = spawn(lane);
    if (!slot) return;
    const job = lane.queue.shift();
    slot.busy = job;
    slot.worker.ref?.(); // an in-flight job keeps the process alive until it answers or times out
    if (!job.timer) arm(lane, job, job.timeoutMs); // background: the limit starts now
    slot.worker.postMessage({ id: job.id, task: job.task, path: job.path, storePath: job.storePath, storeOnly: job.storeOnly, args: job.args });
  }
}

/**
 * Run `task` (a key of TASKS) with `args` against the CURRENT opencode.db.
 * Resolves the task's result; rejects with DbOffloadError (code: "no_db" |
 * "busy" | "timeout" | "worker_failed" | "task_failed" | "closed" |
 * "superseded"). Callers degrade on any rejection — never throw it to a client.
 * `lane`: "user" for a short read a person is waiting on (own workers,
 * `timeoutMs` counted from this call), else "background".
 * `replaceKey`: this job makes any job with the same key that is still QUEUED
 * pointless; those are rejected "superseded" (a running one can't be stopped).
 * `replaceOrder`: the caller's own counter for that key. Only a job with a
 * LOWER number is pointless (a late older one must not drop a newer one); with
 * no number on either side nothing is dropped.
 * `store`: also read the coordinator's store when its file exists (dbTasks `runOverFiles`; the history readers only). The result then
 * has `unreadable`, and an unreadable opencode.db is no rejection as long as the store answers.
 * `store: "only"`: the task reads the coordinator's store alone (abandoned attempts included) and OpenCode's database is never opened;
 * resolves `null` when there is no store file.
 */
export async function runDbTask(task, args = {}, { timeoutMs, lane: laneName = "background", replaceKey, replaceOrder, store = false } = {}) {
  const askedAt = Date.now();
  if (typeof TASKS[task] !== "function") throw new DbOffloadError("task_failed", `unknown db task: ${task}`);
  const lane = Object.hasOwn(lanes, laneName) ? lanes[laneName] : null;
  if (!lane) throw new DbOffloadError("task_failed", `unknown db lane: ${laneName}`);
  const storeOnly = store === "only";
  // getDb() applies the V2-schema guard and tracks the current path; the worker
  // opens the same file by path.
  const db = storeOnly ? null : await getDb();
  const storePath = store ? storeFile() : null;
  if (storeOnly && !storePath) return null;
  if (!db && !storePath) throw new DbOffloadError("no_db", "no readable opencode.db");
  if (mode === "inline") {
    if (!storePath) return TASKS[task](db, args);
    if (storeOnly) {
      const only = openStoreReader(storePath, { abandoned: true });
      try {
        return TASKS[task](only, args);
      } finally {
        only.close();
      }
    }
    const engine = () => {
      if (!db) throw new DbOffloadError("no_db", "no readable opencode.db");
      return db;
    };
    return runOverFiles(task, args, { engine, store: () => openStoreReader(storePath) });
  }
  const path = db ? currentDbPath() : null;
  if (!path && !storePath) throw new DbOffloadError("no_db", "no readable opencode.db");
  if (lane.abandoned >= MAX_ABANDONED) throw new DbOffloadError("busy", "too many abandoned db workers; refusing new jobs");
  const budget = Number.isFinite(args.budgetMs) ? args.budgetMs : 15_000;
  return new Promise((resolve, reject) => {
    const job = { id: nextId++, task, path, storePath, storeOnly, args, resolve, reject, replaceKey, replaceOrder, timeoutMs: timeoutMs ?? budget + GRACE_MS, deadlineAt: Infinity, timer: null };
    if (replaceKey) {
      for (const old of lane.queue.filter((j) => j.replaceKey === replaceKey && replaceOrder > j.replaceOrder)) {
        lane.queue.splice(lane.queue.indexOf(old), 1);
        clearTimeout(old.timer);
        old.reject(new DbOffloadError("superseded", `db task ${old.task} replaced by a newer one`));
      }
    }
    if (lane === lanes.user) {
      job.deadlineAt = askedAt + job.timeoutMs;
      arm(lane, job, Math.max(0, job.deadlineAt - Date.now()));
    }
    lane.queue.push(job);
    pump(lane);
  });
}

/**
 * Like runDbTask, for a caller that was HANDED a handle. The shared handle →
 * the worker (same file, off-thread); any other handle (a test fixture, an
 * in-memory DB) → the task runs inline against it, since a worker can't open it.
 */
export async function runOnHandle(db, task, args = {}, opts = {}) {
  if (isSharedHandle(db)) return runDbTask(task, args, opts);
  if (typeof TASKS[task] !== "function") throw new DbOffloadError("task_failed", `unknown db task: ${task}`);
  return TASKS[task](db, args);
}
