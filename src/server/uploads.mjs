// Upload cleanup poller for the box server (BET-427).
//
// Dragged-in uploads land at `~/.manta-uploads/<session>/<batch>/<file>`
// (see src/server/index.mjs `handleUpload`; `batch` is a numeric timestamp,
// `Date.now()` or an X-Batch-Id matching /^[0-9]{6,20}$/). Without a sweeper
// those batch dirs accumulate on the user's VPS forever — a real disk-growth
// bug. This module restores the cleanup that was lost in the SSH→direct
// migration: an hourly poller deletes batch dirs older than
// `uploadCleanupHours` (box config, default 24, `0` disables) and prunes
// session dirs left empty by the deletion.
//
// The poller runs BOX-SERVER-SIDE (the box is a persistent systemd service;
// the desktop is often offline), reading box config via `configGet()` — the
// same channel `worktreePerSession` / `chatAutoAllow` ride. Mirrors
// `startOutboxPoller`'s shape (one tick on construction, then `setInterval`).
//
// Only `<ts>` batch dirs matching the timestamp shape are swept; stray files
// and unexpected layout are left alone. ENOENT on the root is a no-op (the
// steady state until the user drags in their first file).
//
// Files a message points at are kept apart, in
// `<session>/kept/[<conversation>/]<batch>-<inode>/` (promptAttachments.mjs).
// They go when unused for 30 days (same hourly tick) or when their
// conversation is deleted (#716).

import { lstat, readdir, stat, rm, rmdir, utimes } from "node:fs/promises";
import { dirname, join } from "node:path";
import { uploadRoot as defaultUploadRoot } from "../shared/paths.mjs";
import { startPoller } from "./startPoller.mjs";
import { runDbTask } from "./dbOffload.mjs";

const POLL_MS = 60 * 60 * 1000; // hourly
const HOUR_MS = 3600_000;
// Batch dir names are numeric timestamps (Date.now() or an X-Batch-Id),
// matching src/server/index.mjs BATCH_RE = /^[0-9]{6,20}$/.
const BATCH_RE = /^[0-9]{6,20}$/;

/** A kept file goes when it was last attached or opened longer ago than this. */
export const KEEP_UNUSED_MS = 30 * 24 * HOUR_MS;
/** A conversation id that may name a folder to delete. */
export const CONVERSATION_RE = /^ses_[A-Za-z0-9]+$/;

/**
 * Pure sweep decision: given a list of batch entries (each with an mtimeMs)
 * and a threshold, return the entries whose age is >= the threshold (i.e.
 * the batch should be deleted). `thresholdMs <= 0` (cleanup disabled) → [].
 *
 * Exported for unit testing without touching the filesystem.
 *
 * @param {{ session: string, name: string, path: string, mtimeMs: number }[]} batches
 * @param {number} now          - current time in ms
 * @param {number} thresholdMs  - delete batches older than this many ms
 * @returns {{ session: string, name: string, path: string, mtimeMs: number }[]}
 */
export function selectExpiredBatches(batches, now, thresholdMs) {
  if (!(thresholdMs > 0)) return []; // <=0 disabled, or NaN → no-op
  return batches.filter((b) => now - b.mtimeMs >= thresholdMs);
}

/**
 * List every batch dir under the upload root as
 * `{ session, name, path, mtimeMs }`. Only session/<batch> dirs whose name
 * matches the timestamp shape are returned; stray files and deeper layout
 * are ignored. Returns [] when the root doesn't exist yet (ENOENT-safe).
 *
 * @param {string} root
 * @returns {Promise<{ session: string, name: string, path: string, mtimeMs: number }[]>}
 */
export async function listUploadBatches(root = defaultUploadRoot()) {
  const out = [];
  let sessions;
  try {
    sessions = await readdir(root, { withFileTypes: true });
  } catch {
    return out; // ENOENT etc. — uploads not created yet.
  }
  for (const s of sessions) {
    if (!s.isDirectory()) continue;
    const sessionDir = join(root, s.name);
    let batches;
    try {
      batches = await readdir(sessionDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const b of batches) {
      if (!b.isDirectory()) continue;
      if (!BATCH_RE.test(b.name)) continue;
      const batchPath = join(sessionDir, b.name);
      try {
        const st = await stat(batchPath);
        out.push({ session: s.name, name: b.name, path: batchPath, mtimeMs: st.mtimeMs });
      } catch {
        continue; // vanished between readdir and stat.
      }
    }
  }
  return out;
}

/**
 * One sweep step: list batches, delete the expired ones, then prune session
 * dirs that are now empty. Returns the paths of the batch dirs deleted.
 * No-throw: fs errors are swallowed and logged (a transient EBUSY on one
 * batch must not kill the poller).
 *
 * @param {object} opts
 * @param {string} [opts.root]
 * @param {number} [opts.now]          - defaults to Date.now()
 * @param {number} [opts.thresholdMs]  - ms; <=0 disables (no-op, returns [])
 * @returns {Promise<string[]>}        - deleted batch dir paths
 */
export async function sweepUploads({ root = defaultUploadRoot(), now = Date.now(), thresholdMs } = {}) {
  if (!(thresholdMs > 0)) return []; // <=0 disabled, or NaN → no-op
  const batches = await listUploadBatches(root);
  const expired = selectExpiredBatches(batches, now, thresholdMs);
  const deleted = [];
  const prunedSessions = new Set();
  for (const b of expired) {
    try {
      await rm(b.path, { recursive: true, force: true });
      deleted.push(b.path);
      prunedSessions.add(b.session);
    } catch (e) {
      console.warn("[uploads] failed to delete batch:", b.path, e?.message ?? e);
    }
  }
  // Prune session dirs that lost their only batch — best-effort rmdir
  // (fails harmlessly if the dir still holds other batches/files).
  for (const session of prunedSessions) {
    try {
      await rmdir(join(root, session));
    } catch {
      // not empty (other batches remain) or already gone — either is fine.
    }
  }
  return deleted;
}

/**
 * Date a kept file as used `at`: modified then, last opened one second earlier.
 * A Mac records an opening only when the last-opened date is older than the
 * modified one, so without this only the first opening would count.
 */
export async function markKeptUsed(path, at = Date.now()) {
  await utimes(path, new Date(at - 1000), new Date(at));
}

/**
 * The folders directly in `dir`; none when `dir` isn't there or is a link: links
 * are never followed, except `follow` for the uploads folder itself, which may
 * have been moved to another disk.
 */
async function foldersIn(dir, { follow = false } = {}) {
  try {
    if (!follow && !(await lstat(dir)).isDirectory()) return [];
    return (await readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch (e) {
    if (e.code === "ENOENT" || e.code === "ENOTDIR") return [];
    throw e;
  }
}

/** Remove each of `dirs`, in order, that is empty. */
async function pruneEmpty(...dirs) {
  for (const dir of dirs) {
    try {
      await rmdir(dir);
    } catch (e) {
      if (e.code !== "ENOTEMPTY" && e.code !== "ENOENT" && e.code !== "EEXIST") throw e;
    }
  }
}

/**
 * When anything under `dir` was last used, and what is in it. Re-dates each file
 * opened since it was last dated, so that its next opening is recorded too.
 * Throws when a date can't be read.
 */
async function readUse(dir, lstatImpl) {
  const use = { at: 0, files: 0, bytes: 0 };
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      const below = await readUse(path, lstatImpl);
      use.at = Math.max(use.at, below.at);
      use.files += below.files;
      use.bytes += below.bytes;
      continue;
    }
    const s = await lstatImpl(path);
    // A link's own dates only: what it points at is not ours.
    let at = s.mtimeMs;
    if (s.isFile()) {
      at = Math.max(s.atimeMs, s.mtimeMs);
      if (s.atimeMs >= s.mtimeMs) await markKeptUsed(path, at);
      use.files += 1;
      use.bytes += s.size;
    }
    use.at = Math.max(use.at, at);
  }
  return use;
}

/**
 * One pass over the kept folders: an attachment's folder goes, with everything
 * in it, when none of it was used for KEEP_UNUSED_MS. `expire: false` (the
 * cleanup setting's "Never") removes nothing but still re-dates opened files.
 * A folder that fails is logged and left; the others are still handled.
 *
 * @returns {Promise<{ files: number, bytes: number }>} what was removed
 */
export async function sweepKeptFiles({ root = defaultUploadRoot(), now = Date.now(), expire = true, lstatImpl = lstat } = {}) {
  const removed = { files: 0, bytes: 0 };
  const warn = (e) => console.warn("[uploads] couldn't check or remove kept files:", e?.message ?? e);
  for (const project of await foldersIn(root, { follow: true })) {
    const kept = join(root, project, "kept");
    const folders = [];
    try {
      for (const name of await foldersIn(kept)) {
        // Directly under kept/: a conversation's folder, or an attachment's from before conversations had one.
        if (!CONVERSATION_RE.test(name)) folders.push(join(kept, name));
        else for (const inner of await foldersIn(join(kept, name))) folders.push(join(kept, name, inner));
      }
    } catch (e) {
      warn(e);
    }
    for (const folder of folders) {
      try {
        // The folder's own date keeps an empty one a send is just filling.
        const own = (await lstatImpl(folder)).mtimeMs;
        const use = await readUse(folder, lstatImpl);
        if (!expire || now - Math.max(own, use.at) <= KEEP_UNUSED_MS) continue;
        await rm(folder, { recursive: true, force: true });
        removed.files += use.files;
        removed.bytes += use.bytes;
        const parent = dirname(folder);
        await pruneEmpty(...(parent === kept ? [kept] : [parent, kept]), join(root, project));
      } catch (e) {
        warn(e);
      }
    }
  }
  if (removed.files) console.log(`[uploads] removed ${removed.files} kept file(s) unused for 30 days (${removed.bytes} bytes)`);
  return removed;
}

/**
 * A deleted conversation's kept files go with it, and with each the original
 * upload when no other conversation keeps it (they are one file under two
 * names, so the space is only freed with both). Not while a fork of it exists,
 * which names the same files: they are then left to the 30-day rule. So are
 * they when that can't be told (this throws).
 */
export async function forgetKeptFiles(sessionId, { root = defaultUploadRoot() } = {}) {
  if (typeof sessionId !== "string" || !CONVERSATION_RE.test(sessionId)) return;
  const projects = [];
  for (const project of await foldersIn(root, { follow: true })) {
    if ((await foldersIn(join(root, project, "kept"))).includes(sessionId)) projects.push(project);
  }
  // Most deleted conversations kept nothing: the history isn't asked for those.
  if (!projects.length) return;
  if (await runDbTask("forkUsesKeptFiles", { sessionId }, { timeoutMs: 30_000 })) return;
  const failures = [];
  for (const project of projects) {
    const kept = join(root, project, "kept");
    const mine = join(kept, sessionId);
    try {
      const originals = [];
      for (const name of await foldersIn(mine)) {
        const batch = name.split("-")[0];
        if (!BATCH_RE.test(batch)) continue;
        for (const entry of await readdir(join(mine, name), { withFileTypes: true })) {
          if (entry.isFile()) originals.push({ path: join(root, project, batch, entry.name), ino: (await lstat(join(mine, name, entry.name))).ino });
        }
      }
      await rm(mine, { recursive: true, force: true });
      for (const { path, ino } of originals) {
        const s = await lstat(path).catch((e) => {
          if (e.code === "ENOENT") return null;
          throw e;
        });
        if (s?.ino !== ino || s.nlink !== 1) continue;
        await rm(path, { force: true });
        await pruneEmpty(dirname(path));
      }
      if (originals.length) await pruneEmpty(kept, join(root, project));
    } catch (e) {
      failures.push(e);
    }
  }
  if (failures.length) throw failures[0];
}

/**
 * Start the upload cleanup poller. Returns a stop() function. Mirrors
 * `startOutboxPoller`: kicks one tick on construction, then `setInterval`.
 * Each tick reads `uploadCleanupHours` from box config (default 24, 0
 * disables) and sweeps `~/.manta-uploads/`.
 *
 * @param {object} opts
 * @param {() => Promise<Record<string, unknown>>} opts.configGet  - box config getter
 * @param {string} [opts.uploadRoot]                              - override (tests)
 * @param {number} [opts.intervalMs]                              - default 1h
 * @returns {{ stop: () => void }}
 */
export function startUploadCleanupPoller({ configGet, uploadRoot, intervalMs = POLL_MS } = {}) {
  if (typeof configGet !== "function") {
    throw new Error("startUploadCleanupPoller: configGet is required");
  }
  const root = uploadRoot ?? defaultUploadRoot();

  async function tick() {
    const cfg = await configGet();
    const hours = Number(cfg?.uploadCleanupHours ?? 24);
    const thresholdMs = hours > 0 ? hours * HOUR_MS : 0;
    await sweepUploads({ root, thresholdMs });
    await sweepKeptFiles({ root, expire: thresholdMs > 0 });
  }

  return startPoller(tick, { intervalMs, label: "uploads" });
}
