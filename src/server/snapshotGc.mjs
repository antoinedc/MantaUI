// snapshotGc.mjs — removes OpenCode's undo copies of folders that no longer exist (brief B1 of
// docs/reviews/2026-12-22-fix-design-no-trash-left-behind.md).
//
// WHY. OpenCode keeps one hidden git store per folder it ever opened, `<data>/snapshot/<project>/<hash>`, and never deletes it: thousands belonged
// to deleted task folders, and they grew by ~0.5 GB a day.
//
// WHICH STORES. A store goes only when ALL of these hold: its own `core.worktree` is readable and absolute; that folder is missing and its parent
// exists (a missing parent may be a disk that did not mount); it is not inside a disk /etc/fstab names that isn't mounted (the parent rule misses a
// folder directly in an empty mount point); OpenCode has no location loaded at or inside it; no running task or busy session uses it (a continuation
// being set up); and nothing in the store was touched for 24 h. All of it is looked at again right before the removal. A read that fails means
// keep: if OpenCode's loaded folders, the running work or the disks can't be read, the run removes nothing. The snapshot folder's own symlink is
// followed, none below it. With undo copies turned off, the pass only finds old ones.
//
// HOW. The store is renamed to `<hash>.manta-removing` first, so a folder recreated meanwhile gets a fresh store and an interrupted removal is
// finished by the next run. Time-boxed, no count limit, ONE journal line per run. No setting, no UI.

import { lstat, readFile, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { startPoller } from "./startPoller.mjs";
import { humanBytes } from "./tempFolderGc.mjs";

export const SNAPSHOT_GC_MIN_IDLE_MS = 24 * 3600 * 1000;
export const SNAPSHOT_GC_INTERVAL_MS = 60 * 60 * 1000;
export const SNAPSHOT_GC_BOOT_DELAY_MS = 5 * 60 * 1000;
export const SNAPSHOT_GC_MAX_RUN_MS = 10 * 60 * 1000;
const TRASH_SUFFIX = ".manta-removing";
// How old the loaded / in-use lists may be: while going through the stores, and at the last look before a removal.
const LOOK_STALE_MS = 60_000;
const REMOVE_STALE_MS = 1_000;

const isGone = (e) => e?.code === "ENOENT" || e?.code === "ENOTDIR";
const isAtOrInside = (inner, outer) => inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : outer + sep);

/** OpenCode's snapshot folder, from the same data folder rule OpenCode uses. */
export function opencodeSnapshotDir({ env = process.env, home = homedir() } = {}) {
  return join(env.XDG_DATA_HOME || join(home, ".local", "share"), "opencode", "snapshot");
}

/** Mount points `/etc/fstab` configures that aren't mounted now. A missing file (macOS) means none; any other read error throws. */
export async function unmountedDisks({ fstab = "/etc/fstab", mounts = "/proc/self/mounts" } = {}) {
  const targets = async (file) => {
    let text;
    try {
      text = await readFile(file, "utf8");
    } catch (e) {
      if (isGone(e)) return [];
      throw e;
    }
    return text
      .split("\n")
      .filter((l) => !l.trimStart().startsWith("#"))
      .map((l) => l.trim().split(/\s+/)[1])
      .filter((t) => t?.startsWith("/"))
      .map((t) => t.replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8))));
  };
  const configured = await targets(fstab);
  if (configured.length === 0) return [];
  const mounted = new Set(await targets(mounts));
  return configured.filter((t) => !mounted.has(t));
}

/** The real path of `p`, also when its last parts don't exist. */
async function canonical(p) {
  try {
    return await realpath(p);
  } catch {
    const parent = dirname(p);
    return parent === p ? p : join(await canonical(parent), basename(p));
  }
}

/** Bytes a store takes, or null when something in it was touched after `cutoff`. Symlinks are counted, never followed. */
async function idleBytes(path, cutoff) {
  const st = await lstat(path);
  if (Math.max(st.mtimeMs, st.ctimeMs) > cutoff) return null;
  let bytes = st.blocks * 512;
  if (!st.isDirectory()) return bytes;
  for (const name of await readdir(path)) {
    const inner = await idleBytes(join(path, name), cutoff);
    if (inner === null) return null;
    bytes += inner;
  }
  return bytes;
}

/** The store folders (and interrupted removals) under the snapshot folder. Only real folders are entered. */
async function listStores(root) {
  const out = [];
  for (const project of await readdir(root, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    const dir = join(root, project.name);
    for (const store of await readdir(dir, { withFileTypes: true })) {
      if (store.isDirectory()) out.push(join(dir, store.name));
    }
  }
  return out;
}

/**
 * One pass. Never throws.
 * @param {object} o
 * @param {(args: string[]) => Promise<{stdout: string}>} o.git
 * @param {() => Promise<string[]>} o.loadedDirs   folders OpenCode has loaded; rejects → nothing (more) is removed
 * @param {() => Promise<string[]>} o.activeAreas  folders running work uses (tempFolderGc `createActiveAreas`); same
 * @param {() => Promise<string[]>} [o.disks]      mount points that should be mounted and aren't; same
 */
export async function sweepSnapshotStores({
  snapshotDir = opencodeSnapshotDir(),
  git,
  loadedDirs,
  activeAreas,
  disks = unmountedDisks,
  now = Date.now,
  minIdleMs = SNAPSHOT_GC_MIN_IDLE_MS,
  maxRunMs = SNAPSHOT_GC_MAX_RUN_MS,
  log = (l) => console.log(l),
} = {}) {
  const startedAt = now();
  const res = { skippedRun: null, removed: 0, freedBytes: 0, kept: {}, line: "" };
  const keep = (reason, n = 1) => void (res.kept[reason] = (res.kept[reason] ?? 0) + n);
  let firstError = null;

  const finish = () => {
    const parts = Object.entries(res.kept).map(([k, v]) => `${k}=${v}`);
    const kept = Object.values(res.kept).reduce((a, b) => a + b, 0);
    const counts = `removed ${res.removed} undo stores, ${humanBytes(res.freedBytes)} freed, kept ${kept}${parts.length ? ` (${parts.join(", ")})` : ""}`;
    const body = res.skippedRun ? `${res.removed ? `${counts}, then stopped` : "run skipped"}: ${res.skippedRun}` : counts;
    res.line = `[snapshot-gc] ${body}, ${now() - startedAt} ms${firstError ? ` [first error: ${firstError}]` : ""}`;
    try {
      log(res.line);
    } catch {
      // logging must never fail the server
    }
    return res;
  };

  let seen = null;
  const inUse = async (maxStaleMs) => {
    if (!seen || now() - seen.at > maxStaleMs) {
      const [loaded, areas, unmounted] = await Promise.all([loadedDirs(), activeAreas(), disks()]);
      const real = (list) => Promise.all(list.filter((d) => typeof d === "string" && isAbsolute(d)).map((d) => canonical(resolve(d))));
      seen = { at: now(), loaded: await real(loaded), areas: await real(areas), unmounted };
    }
    return seen;
  };

  // Why the store of `worktree` must stay, or null. Throws when the lists can't be read.
  const reasonToKeep = async (worktree, maxStaleMs) => {
    let lists;
    try {
      lists = await inUse(maxStaleMs);
    } catch (e) {
      throw Object.assign(new Error(`could not read what is in use (${e?.message ?? e})`), { stopRun: true });
    }
    try {
      await lstat(worktree);
      return "folder-exists";
    } catch (e) {
      if (!isGone(e)) throw e;
    }
    try {
      if (!(await stat(dirname(worktree))).isDirectory()) return "parent-missing";
    } catch (e) {
      if (isGone(e)) return "parent-missing";
      throw e;
    }
    const real = await canonical(worktree);
    if (lists.unmounted.some((d) => isAtOrInside(worktree, d) || isAtOrInside(real, d))) return "disk-not-mounted";
    if (lists.loaded.some((d) => isAtOrInside(d, real))) return "loaded";
    if (lists.areas.some((d) => isAtOrInside(d, real))) return "in-use";
    return null;
  };

  const remove = async (trash, bytes) => {
    await rm(trash, { recursive: true, force: true });
    res.removed++;
    res.freedBytes += bytes;
  };

  let stores;
  try {
    stores = await listStores(await realpath(snapshotDir));
  } catch (e) {
    if (!isGone(e)) res.skippedRun = `could not read the snapshot folder (${e?.message ?? e})`;
    return finish();
  }
  if (stores.length === 0) return finish();
  try {
    await inUse(0);
  } catch (e) {
    res.skippedRun = `could not read what is in use (${e?.message ?? e})`;
    return finish();
  }

  const cutoff = startedAt - minIdleMs;
  for (let i = 0; i < stores.length; i++) {
    const store = stores[i];
    if (now() - startedAt > maxRunMs) {
      keep("budget", stores.length - i);
      break;
    }
    try {
      if (store.endsWith(TRASH_SUFFIX)) {
        await remove(store, 0);
        continue;
      }
      let worktree = "";
      try {
        worktree = (await git(["config", "-f", join(store, "config"), "--get", "core.worktree"])).stdout.replace(/\n$/, "");
      } catch (e) {
        // exit 1 is git's "no such key / file"; anything else is worth a word in the line
        if (!/^git exited 1:/.test(e?.message ?? "")) firstError ??= `${store}: ${e?.message ?? e}`;
      }
      if (!isAbsolute(worktree)) {
        keep("no-worktree");
        continue;
      }
      let reason = await reasonToKeep(worktree, LOOK_STALE_MS);
      let bytes = null;
      if (!reason) {
        bytes = await idleBytes(store, cutoff);
        reason = bytes === null ? "recent" : await reasonToKeep(worktree, REMOVE_STALE_MS);
      }
      if (reason) {
        keep(reason);
        continue;
      }
      await rename(store, store + TRASH_SUFFIX);
      await remove(store + TRASH_SUFFIX, bytes);
    } catch (e) {
      if (e?.stopRun) {
        res.skippedRun = e.message;
        break;
      }
      keep("error");
      firstError ??= `${store}: ${e?.message ?? e}`;
    }
  }
  return finish();
}

/**
 * Start the sweeper: once a few minutes after boot, then every hour. Never keeps the process alive.
 * @returns {{ stop: () => void, runNow: () => Promise<unknown> }}
 */
export function startSnapshotGc({ intervalMs = SNAPSHOT_GC_INTERVAL_MS, bootDelayMs = SNAPSHOT_GC_BOOT_DELAY_MS, warn = (...a) => console.warn(...a), ...sweepOpts } = {}) {
  for (const name of ["git", "loadedDirs", "activeAreas"]) {
    if (typeof sweepOpts[name] !== "function") throw new Error(`startSnapshotGc: ${name} is required`);
  }
  let running = false;
  const run = async () => {
    if (running) return null;
    running = true;
    try {
      return await sweepSnapshotStores(sweepOpts);
    } finally {
      running = false;
    }
  };
  const poller = startPoller(run, { intervalMs, label: "snapshot-gc", immediate: false });
  const boot = setTimeout(() => void run().catch((e) => warn("[snapshot-gc] boot run failed:", e?.message ?? e)), bootDelayMs);
  boot.unref();
  return {
    stop() {
      clearTimeout(boot);
      poller.stop();
    },
    runNow: run,
  };
}
