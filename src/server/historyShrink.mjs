// historyShrink.mjs — give the conversation history file's free space back to the disk, ONCE, offline.
//
// Deleting conversations (retention, #93) only marks pages inside opencode's SQLite file as free for opencode to reuse: the file never
// gets smaller. A rebuild is the only way to hand the space back, so when enough of the file is free the box rebuilds it by itself, at night,
// with nothing running: stop opencode cleanly → `VACUUM INTO` a new file → check it → swap it in → start opencode → delete the old file.
// Spec: docs/superpowers/specs/2026-12-21-history-file-one-time-shrink.md (FR/US ids below).
//
// Manta stays a READER of the live file: the rebuild reads the stopped file and writes only a new one; the original is never modified and
// any failure before the swap leaves it, and opencode running on it, exactly as they were. After the swap the old file stays as a hard link
// until opencode answers on the new one, so a start failure can still be rolled back.
//
// All I/O that is not the file system is injected (`deps`), so the flow and every failure path are tested against real temporary files with
// fake services. The real wiring is historyShrinkIo.mjs.

import { dirname } from "node:path";
import { chmod, link, open, realpath, rename, rm, stat } from "node:fs/promises";

// ------------------------------------------------------------------ constants (spec FR-001, FR-003, FR-004, FR-006)

export const MIN_FREE_FRACTION = 0.25;
export const MIN_FREE_BYTES = 1_000_000_000;
export const COOLDOWN_MS = 7 * 24 * 3_600_000;
export const WINDOW_START_HOUR = 2; // box local time, [2, 5)
export const WINDOW_END_HOUR = 5;
export const DISK_FACTOR = 1.1;
export const DISK_EXTRA_BYTES = 1_000_000_000;
export const STOP_WAIT_MS = 60_000;
export const START_TIMEOUT_MS = 120_000;
export const BUDGET_FLOOR_MS = 10 * 60_000;
export const BUDGET_FACTOR = 3;
/**
 * Bytes of live content the rebuild (VACUUM INTO + integrity check + row counts) gets through per second, for the time budget. Measured on a throwaway VM
 * with scripts/opencode-v2/shrink-measure.mjs (synthetic file, 21 GB with half of it free → 10.7 GB in use): 120 MB/s (89 s), 180 MB/s on a 1 GB file
 * in cache. The box's history sits on a network volume that was not measured, so the budget uses 20 MB/s (6× slower than measured): a 7 GB rebuild
 * gets 17.5 minutes, and the floor is 10. Revisit with the first real run (its time is in the log line, spec §11).
 */
export const REBUILD_BYTES_PER_SECOND = 20_000_000;

/** The one sentence a client sees while the rebuild runs (US-5, FR-007: class 1, a fixed safe literal). */
export const COMPACTING_MESSAGE = "Your box is compacting its conversation history. Try again in a few minutes.";

const SKIP_TEXT = Object.freeze({
  "outside-window": "outside the 02:00-05:00 window",
  cooldown: "cooling down after the last attempt",
  "not-worth-it": "not enough free space inside the file to be worth a rebuild",
  "not-enough-disk": "not enough free disk for a second copy",
  busy: "work is running",
  "no-db": "no readable history file",
  "unsupported-service": "opencode has no service definition to restart it from",
});

// ----------------------------------------------------------------------------------------------- pure helpers

const gb = (n) => `${(n / 1e9).toFixed(1)} GB`;

/** Page facts from the first 100 bytes of an SQLite file (read-only, no connection, no lock). Null when it isn't an SQLite file. */
export function parseSqliteHeader(buf, fileSize) {
  if (!buf || buf.length < 100 || buf.toString("latin1", 0, 16) !== "SQLite format 3\0") return null;
  const raw = buf.readUInt16BE(16);
  const pageSize = raw === 1 ? 65536 : raw;
  if (pageSize < 512 || (pageSize & (pageSize - 1)) !== 0) return null;
  const declared = buf.readUInt32BE(28);
  // the in-header size is only trustworthy when the change counter matches "version-valid-for"; otherwise the file length is the truth
  const headerValid = declared > 0 && buf.readUInt32BE(24) === buf.readUInt32BE(92);
  const pageCount = headerValid ? declared : Math.floor(fileSize / pageSize);
  const freePages = Math.min(buf.readUInt32BE(36), pageCount);
  return { pageSize, pageCount, freePages };
}

/** The file's own numbers: size, free space inside it, space in use. */
export function describeFacts({ pageSize, pageCount, freePages }) {
  const totalBytes = pageCount * pageSize;
  const freeBytes = freePages * pageSize;
  return { pageSize, pageCount, freePages, totalBytes, freeBytes, inUseBytes: totalBytes - freeBytes };
}

/** FR-001: at least 25 % of the file and at least 1 GB of it free. */
export function isWorthIt(facts, minFreeBytes = MIN_FREE_BYTES) {
  return facts.totalBytes > 0 && facts.freeBytes >= minFreeBytes && facts.freeBytes >= facts.totalBytes * MIN_FREE_FRACTION;
}

/** FR-003: free disk needed for the second copy. */
export function diskNeededBytes(facts, extraBytes = DISK_EXTRA_BYTES) {
  return Math.ceil(facts.inUseBytes * DISK_FACTOR + extraBytes);
}

/** FR-004: 02:00 up to (not including) 05:00 box local time. */
export function inWindow(date) {
  const h = date.getHours();
  return h >= WINDOW_START_HOUR && h < WINDOW_END_HOUR;
}

/** FR-006: max(10 min, 3 × the measured time for this much live content). */
export function rebuildBudgetMs(inUseBytes) {
  return Math.max(BUDGET_FLOOR_MS, Math.ceil(BUDGET_FACTOR * (inUseBytes / REBUILD_BYTES_PER_SECOND) * 1000));
}

// ------------------------------------------------------------------------------------------------ file helpers

async function statOrNull(path) {
  try {
    return await stat(path);
  } catch (e) {
    if (e?.code === "ENOENT") return null;
    throw e;
  }
}

/** Read the page facts of the file at `path` (null when it is missing or not an SQLite file). */
export async function readPageFacts(path) {
  const st = await statOrNull(path);
  if (!st) return null;
  const fh = await open(path, "r");
  try {
    const buf = Buffer.alloc(100);
    const { bytesRead } = await fh.read(buf, 0, 100, 0);
    const head = parseSqliteHeader(buf.subarray(0, bytesRead), st.size);
    return head ? describeFacts(head) : null;
  } finally {
    await fh.close();
  }
}

async function fsyncFile(path) {
  const fh = await open(path, "r+");
  try {
    await fh.sync();
  } finally {
    await fh.close();
  }
}

/** A new file's possible companions (a rollback journal or WAL of the half-built file). */
const companions = (p) => [p, `${p}-wal`, `${p}-shm`, `${p}-journal`];
async function removeAll(paths) {
  for (const p of paths) await rm(p, { force: true });
}

function freshState() {
  return { version: 1, step: "idle", lastAttemptAt: null, lastResult: null, error: null };
}

// ----------------------------------------------------------------------------------------------------- engine

/**
 * @param {object} deps
 * @param {() => number} [deps.now]
 * @param {() => string|null} deps.dbPath                       the file every Manta reader uses (resolveDbPath)
 * @param {(dir: string) => Promise<number>} deps.freeDiskBytes  free bytes on the volume of `dir`
 * @param {{ supervisor: string, stop: () => Promise<void>, start: () => Promise<void>, isRunning: () => Promise<boolean> }} deps.service  opencode
 * @param {() => Promise<string|null>} deps.busy                 why work is running right now (a sentence for the log), or null; throws when it can't tell
 * @param {{ pauseBackground: () => Promise<void>, resumeBackground: () => Promise<void> }} deps.background
 * @param {{ close: () => Promise<void>|void, open: () => void }} deps.readers   Manta's own readers of the history file
 * @param {(message: string|null) => void} deps.gate             refuse requests that need opencode with `message` (null: stop refusing)
 * @param {(a: { src: string, dest: string, timeoutMs: number, onPid: (pid: number) => void }) => Promise<{ srcBytes: number, destBytes: number, tables: object, ms: number }>} deps.rebuild  throws on failure
 * @param {(a: { timeoutMs: number }) => Promise<boolean>} deps.waitAnswering  true once opencode answers
 * @param {() => Promise<object|null>} deps.loadState
 * @param {(state: object) => Promise<void>} deps.saveState
 * @param {(pid: number) => Promise<void>|void} [deps.killRebuild]
 * @param {(line: string) => void} [deps.log]
 * @param {(ms: number) => Promise<void>} [deps.sleep]
 */
export function createHistoryShrink(deps) {
  const {
    now = () => Date.now(),
    dbPath,
    freeDiskBytes,
    service,
    busy,
    background,
    readers,
    gate,
    rebuild,
    waitAnswering,
    loadState,
    saveState,
    killRebuild = () => {},
    log = () => {},
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    stopWaitMs = STOP_WAIT_MS,
    turnPollMs = 2000,
    startTimeoutMs = START_TIMEOUT_MS,
    minFreeBytes = MIN_FREE_BYTES, // overridable only so a test does not need a 1 GB file
    diskExtraBytes = DISK_EXTRA_BYTES,
  } = deps;

  let state = freshState();
  let loaded = false;
  let inFlight = null;
  const logged = new Set();

  const say = (line) => log(`[history-shrink] ${line}`);
  const dayKey = () => new Date(now()).toDateString();

  async function ensureLoaded() {
    if (loaded) return;
    const raw = await loadState();
    state = { ...freshState(), ...(raw && typeof raw === "object" ? raw : {}) };
    loaded = true;
  }

  async function save({ strict = false } = {}) {
    const p = saveState(state);
    if (strict) await p;
    else await p.catch((e) => say(`could not persist its state: ${e?.message ?? e}`));
  }

  // FR-009: one line per decision, once a day per outcome, no conversation content.
  function logDecision(reason, line) {
    const key = `${dayKey()}:${reason}`;
    if (logged.has(key)) return;
    logged.add(key);
    if (logged.size > 50) logged.delete(logged.values().next().value);
    say(line);
  }

  // --------------------------------------------------------------------------------------------- the decision

  /** Walk FR-001..FR-004 in the cheap-first order. `{ run: true, db, facts }` or `{ run: false, reason, line }`. */
  async function evaluate() {
    const t = new Date(now());
    const skip = (reason, line) => ({ run: false, reason, line: `skipped: ${SKIP_TEXT[reason]}${line ? ` (${line})` : ""}` });
    if (!inWindow(t)) return skip("outside-window");
    if (state.lastAttemptAt != null && now() - state.lastAttemptAt < COOLDOWN_MS) return skip("cooldown");
    if (service.supervisor !== "systemd" && service.supervisor !== "launchd") return skip("unsupported-service");
    const path = dbPath();
    if (!path) return skip("no-db");
    let db;
    let facts;
    try {
      db = await realpathOrNull(path);
      facts = db ? await readPageFacts(db) : null;
    } catch (e) {
      return skip("no-db", `could not read the file: ${e?.code ?? "error"}`);
    }
    if (!db || !facts) return skip("no-db");
    const numbers = `file ${gb(facts.totalBytes)}, free inside ${gb(facts.freeBytes)} (${((facts.freeBytes / facts.totalBytes) * 100).toFixed(1)} %), in use ${gb(facts.inUseBytes)}`;
    if (!isWorthIt(facts, minFreeBytes)) return skip("not-worth-it", numbers);
    const need = diskNeededBytes(facts, diskExtraBytes);
    const have = await freeDiskBytes(dirname(db));
    if (have < need) return skip("not-enough-disk", `${numbers}; needs ${gb(need)} free disk, has ${gb(have)}`);
    let why;
    try {
      why = await busy();
    } catch (e) {
      why = `could not tell whether work is running: ${e?.message ?? e}`;
    }
    if (why) return skip("busy", why);
    return { run: true, db, facts, line: `rebuilding: ${numbers}, free disk ${gb(have)}` };
  }

  /** The nightly check (call it every few minutes). Never throws. */
  async function check() {
    if (inFlight) return { run: false, reason: "running" };
    try {
      await ensureLoaded();
      if (state.step !== "idle" && state.step !== "done" && state.step !== "failed") return { run: false, reason: "interrupted" };
      const d = await evaluate();
      logDecision(d.run ? "run" : d.reason, d.line);
      if (!d.run) return { run: false, reason: d.reason };
      inFlight = execute(d).catch((e) => say(`unexpected: ${e?.stack ?? e}`)).finally(() => {
        inFlight = null;
      });
      return { run: true };
    } catch (e) {
      say(`check failed: ${e?.message ?? e}`);
      return { run: false, reason: "error" };
    }
  }

  async function waitQuiet() {
    const deadline = now() + stopWaitMs;
    for (;;) {
      let why;
      try {
        why = await busy();
      } catch (e) {
        why = `could not tell whether work is running: ${e?.message ?? e}`;
      }
      if (!why) return null;
      if (now() >= deadline) return why;
      await sleep(turnPollMs);
    }
  }

  // ------------------------------------------------------------------------------------------------ the rebuild

  async function startAndConfirm() {
    await service.start();
    return waitAnswering({ timeoutMs: startTimeoutMs });
  }

  /** The new file is in place: start opencode on it, and if it won't answer put the old file back. */
  async function finishAfterSwap({ downtimeFrom }) {
    const { db, backup } = state;
    let up = false;
    try {
      up = await startAndConfirm();
    } catch (e) {
      say(`opencode did not start on the new file: ${e?.message ?? e}`);
    }
    if (up) {
      await rm(backup, { force: true });
      return { ok: true, downtimeMs: now() - downtimeFrom };
    }
    // roll back: the old file is still there as a hard link
    say("opencode did not answer on the new file; putting the original back");
    await service.stop().catch((e) => say(`stop during rollback failed: ${e?.message ?? e}`));
    await removeAll([`${db}-wal`, `${db}-shm`]);
    try {
      await rename(backup, db);
    } catch (e) {
      throw new Error(`opencode did not answer on the rebuilt file and the original could not be put back (${e?.code ?? "error"}); it is still at ${backup}`);
    }
    const back = await startAndConfirm().catch(() => false);
    if (!back) say("opencode did not answer on the original file either; check the opencode service");
    return { ok: false, error: "opencode did not answer on the rebuilt file; the original was put back" };
  }

  async function execute({ db, facts }) {
    const tmp = `${db}.shrink-new`;
    const backup = `${db}.pre-shrink`;
    let stopped = false;
    let swapped = false;
    let outcome = null;
    let downtimeFrom = null;
    let attempted = false; // the 7-day wait starts only once the attempt is on record
    try {
      // quiet: nothing may be running, and nothing new may start
      await background.pauseBackground();
      const why = await waitQuiet();
      if (why) {
        logDecision("busy-at-stop", `skipped: ${SKIP_TEXT.busy} (${why})`);
        return;
      }
      state = { ...freshState(), step: "stopping", db, tmp, backup, startedAt: now(), lastAttemptAt: now() };
      attempted = true;
      await save({ strict: true });
      // Manta's own readers first: a connection left open would stop opencode's last close from removing the WAL
      gate(COMPACTING_MESSAGE);
      await readers.close();
      downtimeFrom = now();
      await service.stop();
      stopped = true;

      const wal = await statOrNull(`${db}-wal`);
      if (wal && wal.size > 0) throw new Error("a WAL file is still there after the stop, so opencode did not close cleanly");
      const exact = await readPageFacts(db);
      if (!exact || !isWorthIt(describeFacts(exact), minFreeBytes)) throw new Error("after the stop the file is no longer worth a rebuild");
      const now1 = describeFacts(exact);
      const need = diskNeededBytes(now1, diskExtraBytes);
      const have = await freeDiskBytes(dirname(db));
      if (have < need) throw new Error(`after the stop: needs ${gb(need)} free disk, has ${gb(have)}`);
      const fingerprint = await stat(db);

      await removeAll(companions(tmp));
      state.step = "rebuilding";
      await save();
      const result = await rebuild({
        src: db,
        dest: tmp,
        timeoutMs: rebuildBudgetMs(now1.inUseBytes),
        onPid: (pid) => {
          state.pid = pid;
          void save();
        },
      });
      state.pid = null;
      if (!(result.destBytes < fingerprint.size)) throw new Error(`the rebuilt file (${gb(result.destBytes)}) is not smaller than the original (${gb(fingerprint.size)})`);
      await fsyncFile(tmp);
      // the rebuild writes a world-readable file; the swapped-in history must be as private as the original (mirror its mode, never assume one)
      await chmod(tmp, fingerprint.mode & 0o7777);

      // still the file we rebuilt? (a restart of opencode meanwhile would have written to it)
      if (await service.isRunning()) throw new Error("opencode started again during the rebuild");
      const after = await stat(db);
      const wal2 = await statOrNull(`${db}-wal`);
      if (after.ino !== fingerprint.ino || after.size !== fingerprint.size || after.mtimeMs !== fingerprint.mtimeMs || (wal2 && wal2.size > 0)) {
        throw new Error("the original file changed during the rebuild");
      }
      await removeAll([`${db}-wal`, `${db}-shm`]); // empty leftovers of an earlier open must not meet the new file
      const fresh = await stat(tmp);
      state.step = "swapping";
      state.newIno = fresh.ino;
      state.result = { beforeBytes: fingerprint.size, afterBytes: fresh.size, inUseBytes: now1.inUseBytes, rebuildMs: result.ms };
      await save({ strict: true });
      await rm(backup, { force: true });
      await link(db, backup);
      await rename(tmp, db);
      swapped = true;
      state.step = "starting";
      await save();
      outcome = await finishAfterSwap({ downtimeFrom });
    } catch (e) {
      outcome = { ok: false, error: String(e?.message ?? e) };
    } finally {
      if (!swapped) {
        try {
          await removeAll([...companions(tmp), backup]);
        } catch (e) {
          say(`could not remove the partial files: ${e?.message ?? e}`);
        }
        if (stopped) {
          const up = await startAndConfirm().catch((e) => {
            say(`could not start opencode again: ${e?.message ?? e}`);
            return false;
          });
          if (!up) say("opencode did not answer after the failed rebuild; check the opencode service");
        }
      }
      readers.open();
      gate(null);
      await background.resumeBackground().catch(() => {});
    }
    if (!outcome) return; // skipped before anything was touched
    if (!attempted) {
      say(`could not start: ${outcome.error}`); // nothing was stopped or written; the next check tries again
      return;
    }
    if (outcome.ok) {
      state.step = "done";
      state.error = null;
      state.lastResult = { ...state.result, at: now(), downtimeMs: outcome.downtimeMs };
      await save();
      say(`done: ${gb(state.lastResult.beforeBytes)} → ${gb(state.lastResult.afterBytes)} (in use before: ${gb(state.lastResult.inUseBytes)}), rebuild ${Math.round(state.lastResult.rebuildMs / 1000)} s, opencode down ${Math.round(outcome.downtimeMs / 1000)} s`);
    } else {
      state.step = "failed";
      state.error = outcome.error;
      await save();
      say(`failed, the original file is in place: ${outcome.error}; next attempt after ${new Date(state.lastAttemptAt + COOLDOWN_MS).toDateString()}`);
    }
  }

  // ----------------------------------------------------------------------------------------- restart (FR-008)

  /** Boot hook: if the last process died mid-rebuild, end in a safe state. Never throws. */
  async function boot() {
    try {
      await ensureLoaded();
      const step = state.step;
      if (step === "idle" || step === "done" || step === "failed") return { action: "none" };
      say(`interrupted at "${step}"; making the box safe`);
      if (state.pid) await killRebuild(state.pid);
      const { db, tmp, backup } = state;
      let swapped = step === "starting";
      if (step === "swapping") {
        const st = db ? await statOrNull(db) : null;
        swapped = Boolean(st && state.newIno && st.ino === state.newIno);
      }
      if (swapped) {
        if (!(await service.isRunning())) await service.start();
        const up = await waitAnswering({ timeoutMs: startTimeoutMs });
        if (up) {
          await rm(backup, { force: true });
          state.step = "done";
          state.lastResult = { ...(state.result ?? {}), at: now(), downtimeMs: null };
          say("the new file was already in place; opencode answers on it, the old file is deleted");
        } else if (!backup || !(await statOrNull(backup))) {
          // the old file was deleted before the "done" marker was saved: the swap had already succeeded, and there is nothing to put back
          state.step = "done";
          state.lastResult = { ...(state.result ?? {}), at: now(), downtimeMs: null };
          say("the new file was already in place and the old file is gone; opencode is slow to answer, leaving it running");
        } else {
          say("opencode does not answer on the new file; putting the original back");
          await service.stop().catch(() => {});
          await removeAll([`${db}-wal`, `${db}-shm`]);
          await rename(backup, db);
          await service.start();
          state.step = "failed";
          state.error = "opencode did not answer on the rebuilt file; the original was put back";
        }
      } else {
        await removeAll([...companions(tmp)]);
        await rm(backup, { force: true });
        if (!(await service.isRunning())) await service.start();
        state.step = "failed";
        state.error = "interrupted before the swap; the original file was never touched";
        say("the original file was never touched; the partial new file is removed");
      }
      state.pid = null;
      await save({ strict: true });
      await background.resumeBackground().catch(() => {});
      return { action: swapped ? "finished" : "rolled-back" };
    } catch (e) {
      say(`recovery failed: ${e?.stack ?? e}`);
      return { action: "error" };
    }
  }

  return {
    check,
    boot,
    whenIdle: () => inFlight ?? Promise.resolve(),
    _state: () => state, // tests
  };
}

async function realpathOrNull(path) {
  try {
    return await realpath(path);
  } catch (e) {
    if (e?.code === "ENOENT") return null;
    throw e;
  }
}
