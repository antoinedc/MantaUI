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

import { existsSync } from "node:fs";
import { readdir, stat, statfs } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import * as homeFs from "./homeFs.mjs";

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
    return JSON.parse(homeFs.readFileSync(path, "utf-8"));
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
// honoured on create) so the renamed final file carries it. `flush` (off by
// default) syncs the temp file to disk before the rename.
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

async function writeJsonAtomicNow(path, data, { mode, flush = false } = {}) {
  await lockForPath(path).runExclusive(async () => {
    path = homeFs.throughLink(path); // a link stays a link: its target is what gets replaced
    await homeFs.mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.tmp-${process.pid}-${Date.now()}-${(tmpSeq++).toString(36)}`;
    try {
      if (flush) {
        const handle = await homeFs.open(tmp, "wx", mode);
        try {
          await handle.writeFile(data);
          await handle.sync(); // on disk before the file appears under its name
        } finally {
          await handle.close();
        }
        if (mode !== undefined) await homeFs.chmod(tmp, mode).catch(() => {});
      } else if (mode !== undefined) {
        await homeFs.writeFile(tmp, data, { mode, flag: "wx" });
        await homeFs.chmod(tmp, mode).catch(() => {});
      } else {
        await homeFs.writeFile(tmp, data, { flag: "wx" });
      }
      await homeFs.rename(tmp, path);
    } catch (e) {
      // A failed write (a full disk above all) must not leave its temp file: each attempt left one, for ever. The caller still gets the error.
      await homeFs.unlink(tmp).catch(() => {});
      throw e;
    }
  });
}

/**
 * Delete the temp files `writeJsonAtomic` left beside `path` (`<name>.tmp-<pid>-<ms>-<n>`): a process killed between the write and the
 * rename leaves one, and a big store leaves several MB each, for ever. Only files of THIS store's own naming and older than `olderThanMs`
 * are removed (a write in flight, ours or a racing one, is never that old), and a file that can't be removed is reported and skipped.
 * Returns how many were removed; never throws.
 */
export async function removeStaleTempFiles(path, opts) {
  path = homeFs.throughLink(path); // writeJsonAtomic leaves them beside the link's target
  const prefix = `${basename(path)}.tmp-`;
  return sweepStaleTempFiles(dirname(path), (name) => name.startsWith(prefix), opts);
}

// The one scan-and-delete loop behind both public sweeps: every file directly in `dir` whose name `matches` and that is older than
// `olderThanMs`. Never throws; returns how many were removed.
async function sweepStaleTempFiles(dir, matches, { olderThanMs = 10 * 60_000, now = Date.now } = {}) {
  let removed = 0;
  let names;
  try {
    names = await readdir(dir);
  } catch (e) {
    if (e?.code !== "ENOENT") console.warn(`[jsonStore] couldn't list ${dir} for leftover temp files:`, e?.message ?? e);
    return 0;
  }
  for (const name of names) {
    if (!matches(name)) continue;
    const file = join(dir, name);
    try {
      const st = await stat(file);
      // Whole ms, like `now`: a file written this very ms would otherwise look like it comes from the future.
      if (!st.isFile() || now() - Math.floor(st.mtimeMs) < olderThanMs) continue;
      await homeFs.unlink(file);
      removed++;
    } catch (e) {
      if (e?.code !== "ENOENT") console.warn(`[jsonStore] couldn't remove the leftover temp file ${file}:`, e?.message ?? e);
    }
  }
  return removed;
}

// `writeJsonAtomic`'s own temp naming: `<name>.tmp-<pid>-<ms>-<base36 counter>` (see `writeJsonAtomicNow`).
const ATOMIC_TEMP_NAME = /^.+\.tmp-\d+-\d+-[0-9a-z]+$/;

/**
 * `removeStaleTempFiles` for every store in one folder at once: deletes each file directly in `dir` that carries `writeJsonAtomic`'s temp
 * naming and is older than `olderThanMs`. For the state folder at boot, where the leftovers of a crash or a full disk of ANY store sit.
 * Does not descend into folders. Returns how many were removed; never throws.
 */
export async function removeStaleTempFilesIn(dir, opts) {
  return sweepStaleTempFiles(dir, (name) => ATOMIC_TEMP_NAME.test(name), opts);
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
          await homeFs.rename(tmp, backup);
        } catch (e) {
          await homeFs.unlink(tmp).catch(() => {}); // a partial copy is never left behind (the temp name is swept at boot too)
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

export async function defaultFreeBytes(dir) {
  const s = await statfs(dir);
  return Number(s.bavail) * Number(s.bsize);
}

async function copyDurably(from, to) {
  const data = await homeFs.readFile(from);
  const fh = await homeFs.open(to, "wx", 0o600);
  try {
    await fh.writeFile(data);
    await fh.sync(); // on disk, not just in the page cache, before the original is rewritten
  } finally {
    await fh.close();
  }
}
