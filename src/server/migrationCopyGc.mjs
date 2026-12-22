// migrationCopyGc.mjs — removes the box's own one-time database safety copies once they are old (tracker item #199).
//
// WHY. Before it rewrites a store in a risky way the box saves a full copy beside it: the request store's `state.sqlite.pre-v<N>-<date>[-n]`
// (requests/schema3.mjs) and the topic store's `state.sqlite.pre-resort-<anything>-<date>` (topics/resort.mjs). Nothing removed them, and each
// is a full copy of a store that is already ~120 MB.
//
// WHAT IT DELETES. Only those two names, only in the request and topic store folders, only a regular file, and only when the date IN THE NAME
// (not the file time) is more than COPY_RETENTION_DAYS before today. A name with no readable date is left alone and named once in the log.
//
// WHAT IT NEVER DELETES. The live store or its -wal / -shm; `*.pre-compact-<date>` copies of the JSON stores (their presence is the "copy
// already made" marker); hand-made backups; half-written copies (`.tmp`); a directory or a link; anything outside the two folders.
//
// ONE LOG LINE per removed file (name, size, age) and one per failure (name, reason). The next daily run tries a failed file again.
// No setting, no UI, no notification.
import { lstat, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { statePath } from "../shared/paths.mjs";
import { startPoller } from "./startPoller.mjs";

export const COPY_RETENTION_DAYS = 60;
export const MIGRATION_COPY_GC_INTERVAL_MS = 24 * 3600 * 1000;

const DAY_MS = 86_400_000;
// `state.sqlite.pre-v<N>-<YYYY-MM-DD>[-n]` and `state.sqlite.pre-resort-<anything>-<YYYY-MM-DD>`; the date is the last part of the name.
const REQUEST_COPY = /^state\.sqlite\.pre-v\d+-(.+)$/;
const TOPIC_COPY = /^state\.sqlite\.pre-resort-(.+)$/;
const REQUEST_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:-\d+)?$/;
const TOPIC_DATE = /^.+-(\d{4})-(\d{2})-(\d{2})$/;

/** Midnight UTC of a calendar date, or null when it isn't one (2026-02-30 is not rolled over to March). */
function dayStart(y, m, d) {
  const ms = Date.UTC(+y, +m - 1, +d);
  const back = new Date(ms);
  return back.getUTCFullYear() === +y && back.getUTCMonth() === +m - 1 && back.getUTCDate() === +d ? ms : null;
}

/**
 * PURE. A covered copy's name → `{ dayMs }` (midnight UTC of the date in the name; null when the name has no readable date), or null when
 * the name is not one the box makes (the live store, `-wal`, `.tmp` leftovers, other files).
 */
export function classifyCopy(name) {
  const req = REQUEST_COPY.exec(name);
  const top = req ? null : TOPIC_COPY.exec(name);
  if (!req && !top) return null;
  const tail = (req ?? top)[1];
  if (/\.tmp/.test(tail)) return null; // a half-written copy: the code that makes it removes it on failure
  const m = (req ? REQUEST_DATE : TOPIC_DATE).exec(tail);
  if (!m) return /^[A-Za-z0-9_.-]+$/.test(tail) && !/\.[a-z]+$/.test(tail) ? { dayMs: null } : null;
  return { dayMs: dayStart(m[1], m[2], m[3]) };
}

const kb = 1024;
const humanBytes = (n) => (n >= kb ** 3 ? `${(n / kb ** 3).toFixed(1)} GB` : n >= kb ** 2 ? `${(n / kb ** 2).toFixed(1)} MB` : `${(n / kb).toFixed(1)} KB`);
const isGone = (e) => e?.code === "ENOENT" || e?.code === "ENOTDIR";

/**
 * Sweep the store folders once. Never throws: a folder or a file that fails is warned about and the rest goes on.
 * @param {object} o
 * @param {string[]} o.dirs                folders to look in (the request store's and the topic store's)
 * @param {Set<string>} [o.undatedSeen]    names already reported as undated (kept across runs so each is named once)
 * @returns {Promise<{removed: number, failed: number}>}
 */
export async function sweepMigrationCopies({
  dirs,
  now = Date.now,
  retentionDays = COPY_RETENTION_DAYS,
  undatedSeen = new Set(),
  unlink: unlinkFn = unlink,
  log = (l) => console.log(l),
  warn = (...a) => console.warn(...a),
} = {}) {
  const today = now();
  const res = { removed: 0, failed: 0 };
  for (const dir of dirs) {
    let names;
    try {
      names = await readdir(dir);
    } catch (e) {
      if (e?.code !== "ENOENT") warn(`[migration-copy-gc] couldn't read ${dir}: ${e?.code ?? e?.message ?? e}`);
      continue;
    }
    for (const name of names) {
      const c = classifyCopy(name);
      if (!c) continue;
      const path = join(dir, name);
      if (c.dayMs === null) {
        if (!undatedSeen.has(path)) {
          undatedSeen.add(path);
          warn(`[migration-copy-gc] leaving ${path}: its name has no readable date`);
        }
        continue;
      }
      const ageMs = today - c.dayMs;
      if (ageMs <= retentionDays * DAY_MS) continue;
      try {
        const st = await lstat(path);
        if (!st.isFile()) continue;
        await unlinkFn(path);
        res.removed++;
        log(`[migration-copy-gc] removed ${path} (${humanBytes(st.size)}, ${Math.floor(ageMs / DAY_MS)} days old)`);
      } catch (e) {
        if (isGone(e)) continue; // removed meanwhile
        res.failed++;
        warn(`[migration-copy-gc] couldn't remove ${path}: ${e?.code ?? e?.message ?? e} (will try again at the next run)`);
      }
    }
  }
  return res;
}

/**
 * Start the sweep: once now, then every 24 h. Never throws and never keeps the process alive.
 * @returns {{ stop: () => void }}
 */
export function startMigrationCopyGc({
  dirs = [statePath("requests"), statePath("topics")],
  intervalMs = MIGRATION_COPY_GC_INTERVAL_MS,
  ...sweepOpts
} = {}) {
  const undatedSeen = new Set();
  return startPoller(() => sweepMigrationCopies({ ...sweepOpts, dirs, undatedSeen }), { intervalMs, label: "migration-copy-gc", immediate: true });
}
