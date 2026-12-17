// Single source of truth for the atomic JSON read/write dance used by every
// durable store on the box (cap-jobs, schedule, webhooks, secrets, serve-page).
// Promoted out of the five per-store copies in BET-376 — a pure collapse, no
// behaviour change: each store keeps its own load/save wrapper (name, signature,
// async-ness, record shape, default, fallback and mode are all preserved), only
// the temp-file-then-rename core now lives here.
//
// `readJsonSync` is synchronous because `loadHooks`/`loadSecrets`/`loadPages`
// are synchronous today and changing that would ripple into their callers. It
// returns `fallback` on any failure — missing file, unreadable file, or invalid
// JSON — and never throws.
//
// `writeJsonAtomic` keeps the existing temp-file-then-rename pattern, applies
// `mode` to the final file when supplied (matching the 0600 stores), and
// creates the parent directory if missing (matching what the existing copies
// did before each write).

import { readFileSync, existsSync } from "node:fs";
import { writeFile, rename, chmod, mkdir, readdir, stat, unlink, copyFile, statfs, open } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

// A FIFO single-writer mutex (a promise tail). `runExclusive(fn)` guarantees
// that `fn` never overlaps another `fn` on the same mutex, in call order. Stores
// on the box use it to make their whole read-modify-write atomic — the shared
// primitive behind the per-store writer serialization (BET-770).
export function createMutex() {
  let tail = Promise.resolve();
  return {
    runExclusive(fn) {
      const run = tail.then(() => fn());
      tail = run.then(
        () => {},
        () => {},
      );
      return run;
    },
  };
}

// A globally-unique suffix for temp files. pid + timestamp make it unique
// across processes and across writes a millisecond apart; the monotonic counter
// makes it unique even for two same-process, same-millisecond writes to one
// path, which the old `pid-Date.now()` suffix could not guarantee (BET-770
// P3-1). The counter is only touched inside the per-path mutex below, so it
// never races.
let tmpSeq = 0;

// Reads and parses `path` as JSON. Returns `fallback` when the file is missing,
// unreadable, or contains invalid JSON. Never throws.
export function readJsonSync(path, fallback) {
  try {
    if (!existsSync(path)) return fallback;
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return fallback;
  }
}

// Per-path writer queues. Concurrent writes to the SAME path are serialized so
// the temp-file-then-rename dance can never interleave (two writers to one path
// cannot race on `rename`, and a reader can never observe a half-written final
// file). Different paths run in parallel.
const pathLocks = new Map();
function lockForPath(path) {
  let lock = pathLocks.get(path);
  if (!lock) {
    lock = createMutex();
    pathLocks.set(path, lock);
  }
  return lock;
}

// Write `data` (already-serialized bytes) to `path` atomically: write a temp
// file alongside, then rename. The temp filename encodes pid + timestamp + a
// monotonic counter and is generated under the path's writer lock, so two
// same-process, same-millisecond writes to one path can never collide — the
// old `pid-Date.now()` suffix could, and a colliding `rename` would throw
// ENOENT into a poller or clobber the final file. A stale temp from a previous
// crash never overwrites a live `path`. When `mode` is supplied it is applied
// to the temp file (and re-asserted via chmod, since writeFile's mode is only
// honoured on create) so the renamed final file carries it.
//
// A write that fails (a full disk is the usual cause) removes its own temp file before it rethrows: before item #78 a failed save left
// one behind on every attempt, 978 zero-byte files in nine days. `io` is the test seam for the three fs calls and the full-disk report.
export function writeJsonAtomic(path, data, opts) {
  const write = writeJsonAtomicNow(path, data, opts);
  pendingWrites.add(write);
  const done = () => pendingWrites.delete(write);
  write.then(done, done);
  return write;
}

// Writes started and not yet renamed into place. A shutdown waits for them (`settleJsonWrites`) so a background store write
// queued just before the SIGTERM lands instead of being dropped with the process.
const pendingWrites = new Set();

/** Resolves once every write started so far has finished (or failed: a failed write is its caller's to report). */
export async function settleJsonWrites() {
  await Promise.allSettled([...pendingWrites]);
}

async function writeJsonAtomicNow(path, data, { mode, io: ioOverride } = {}) {
  const io = { ...defaultIo, ...ioOverride };
  await lockForPath(path).runExclusive(async () => {
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.tmp-${process.pid}-${Date.now()}-${(tmpSeq++).toString(36)}`;
    try {
      if (mode !== undefined) {
        await io.writeFile(tmp, data, { mode });
        await chmod(tmp, mode).catch(() => {});
      } else {
        await io.writeFile(tmp, data);
      }
      await io.rename(tmp, path);
    } catch (e) {
      try {
        await unlink(tmp);
      } catch (u) {
        if (u?.code !== "ENOENT") console.warn(`[jsonStore] couldn't remove the temp file ${tmp} after a failed write:`, u?.message ?? u);
      }
      if (e?.code === "ENOSPC") await io.onDiskFull(path);
      throw e;
    }
  });
}

/**
 * Logs ONE line per store per hour when a save fails because the disk is full (a store saved every few seconds would otherwise log a stack
 * per write). The caller still gets the error. `freeBytes` failing is reported as "unknown", never thrown over the original failure.
 * @param {{ now?: () => number, log?: (msg: string) => void, freeBytes?: (dir: string) => Promise<number>, everyMs?: number }} [opts]
 */
export function createDiskFullReporter({ now = Date.now, log = (m) => console.warn(m), freeBytes = defaultFreeBytes, everyMs = 3600_000 } = {}) {
  const last = new Map();
  return async (path) => {
    const t = now();
    if (last.has(path) && t - last.get(path) < everyMs) return;
    last.set(path, t);
    const dir = dirname(path);
    let free;
    try {
      free = `${Math.floor((await freeBytes(dir)) / 1024 / 1024)} MB free`;
    } catch {
      free = "free space unknown";
    }
    log(`[jsonStore] ${basename(path)} not saved: disk full (${free} in ${dir})`);
  };
}

const defaultIo = { writeFile, rename, onDiskFull: createDiskFullReporter() };

/**
 * Delete the temp files `writeJsonAtomic` left beside `path` (`<name>.tmp-<pid>-<ms>-<n>`): a process killed between the write and the
 * rename leaves one, and a big store leaves several MB each, for ever. Only files of THIS store's own naming and older than `olderThanMs`
 * are removed (a write in flight, ours or a racing one, is never that old), and a file that can't be removed is reported and skipped.
 * Returns how many were removed; never throws.
 */
export async function removeStaleTempFiles(path, { olderThanMs = 10 * 60_000, now = Date.now } = {}) {
  const dir = dirname(path);
  const prefix = `${basename(path)}.tmp-`;
  let removed = 0;
  let names;
  try {
    names = await readdir(dir);
  } catch (e) {
    if (e?.code !== "ENOENT") console.warn(`[jsonStore] couldn't list ${dir} for leftover temp files:`, e?.message ?? e);
    return 0;
  }
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const file = join(dir, name);
    try {
      const st = await stat(file);
      if (!st.isFile() || now() - st.mtimeMs < olderThanMs) continue;
      await unlink(file);
      removed++;
    } catch (e) {
      if (e?.code !== "ENOENT") console.warn(`[jsonStore] couldn't remove the leftover temp file ${file}:`, e?.message ?? e);
    }
  }
  return removed;
}

// What `writeJsonAtomic` (`<name>.tmp-<pid>-<ms>-<n>`) and `createStoreBackup` (`<name>.tmp-backup-<pid>-<ms>`) leave behind.
const TEMP_NAME = /\.tmp-(?:backup-)?\d+-\d+(?:-[0-9a-z]+)?$/;

/**
 * The boot sweep for EVERY store at once: deletes the temp files of that naming, older than `olderThanMs`, in `root` and `maxDepth - 1`
 * folders below it (the stores sit in the state dir, a few in a folder per routine or per feature), so a store never has to remember to sweep itself.
 * Like `removeStaleTempFiles` a file that can't be removed is reported and skipped; returns how many were removed; never throws.
 */
export async function removeStaleTempFilesUnder(root, { olderThanMs = 10 * 60_000, now = Date.now, maxDepth = 3 } = {}) {
  let removed = 0;
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (e) {
    if (e?.code !== "ENOENT") console.warn(`[jsonStore] couldn't list ${root} for leftover temp files:`, e?.message ?? e);
    return 0;
  }
  for (const entry of entries) {
    const file = join(root, entry.name);
    if (entry.isDirectory()) {
      if (maxDepth > 1) removed += await removeStaleTempFilesUnder(file, { olderThanMs, now, maxDepth: maxDepth - 1 });
      continue;
    }
    if (!entry.isFile() || !TEMP_NAME.test(entry.name)) continue;
    try {
      const st = await stat(file);
      if (now() - st.mtimeMs < olderThanMs) continue;
      await unlink(file);
      removed++;
    } catch (e) {
      if (e?.code !== "ENOENT") console.warn(`[jsonStore] couldn't remove the leftover temp file ${file}:`, e?.message ?? e);
    }
  }
  return removed;
}

/**
 * A durable, ONE-TIME copy of a store, made before the first release that rewrites it destructively does so (retention that drops
 * records, trimming that drops text): `<name>.pre-compact-<YYYY-MM-DD>` beside the store.
 *
 * `ensure()` answers `{ ok: true, status }` when the store may be rewritten: "none" (no file yet: nothing to lose), "exists" (a
 * `<name>.pre-compact-*` is already there, from any day: it is NEVER overwritten, so the original stays the original through every later
 * start) or "created". It answers `{ ok: false, error }` when the copy could not be made — no room (a disk with less than the file's
 * size plus `headroomBytes` free is not copied onto), or the write failed — and the caller must then leave the store as it is. Never
 * throws. A failed copy leaves no partial file, and is reported once per distinct reason (a sweep asks every minute). `ok` is remembered
 * for the process; a failure is asked again next time.
 * @param {string} path  the store file
 * @param {{ now?: () => number, freeBytes?: (dir: string) => Promise<number>, copy?: (from: string, to: string) => Promise<void>, headroomBytes?: number, log?: (msg: string) => void }} [opts]
 */
export function createStoreBackup(path, { now = Date.now, freeBytes = defaultFreeBytes, copy = copyDurably, headroomBytes = 64 * 1024 * 1024, log = (m) => console.warn(m) } = {}) {
  const dir = dirname(path);
  const prefix = `${basename(path)}.pre-compact-`;
  let done = false;
  let lastFailure = null;
  const fail = (error) => {
    if (error !== lastFailure) log(`[store-backup] ${basename(path)} is NOT being rewritten: its one-time backup could not be made (${error}); it stays as it is`);
    lastFailure = error;
    return { ok: false, error };
  };
  return {
    path,
    async ensure() {
      if (done) return { ok: true, status: "exists" };
      try {
        let size;
        try {
          size = (await stat(path)).size;
        } catch (e) {
          if (e?.code === "ENOENT") return { ok: true, status: "none" };
          throw e;
        }
        const existing = (await readdir(dir)).find((n) => n.startsWith(prefix) && !n.includes(".tmp-"));
        if (existing) {
          done = true;
          return { ok: true, status: "exists", backup: join(dir, existing) };
        }
        const free = await freeBytes(dir);
        if (free < size + headroomBytes) return fail(`only ${free} bytes free for a ${size} byte file`);
        const backup = join(dir, `${prefix}${new Date(now()).toISOString().slice(0, 10)}`);
        const tmp = `${path}.tmp-backup-${process.pid}-${now()}`;
        try {
          await copy(path, tmp);
          if ((await stat(tmp)).size !== size) throw new Error("the copy is not the size of the original");
          await rename(tmp, backup);
        } catch (e) {
          await unlink(tmp).catch(() => {}); // a partial copy is never left behind (the temp name is swept at boot too)
          throw e;
        }
        done = true;
        lastFailure = null;
        return { ok: true, status: "created", backup };
      } catch (e) {
        return fail(String(e?.message ?? e));
      }
    },
  };
}

async function defaultFreeBytes(dir) {
  const s = await statfs(dir);
  return Number(s.bavail) * Number(s.bsize);
}

async function copyDurably(from, to) {
  await copyFile(from, to);
  const fh = await open(to, "r+");
  try {
    await fh.sync(); // on disk, not just in the page cache, before the original is rewritten
  } finally {
    await fh.close();
  }
}
