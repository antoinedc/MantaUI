// Where the box's large temporary files go, and whether there is room to start a task. MANTA_WORKTREE_ROOT (local.mjs) is the data volume:
// besides the worktrees it holds the temporary request checkouts and the preparation files of machine tasks, so the system disk, where the
// databases live, does not fill.
import { statfs as fsStatfs } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { worktreeRootFromEnv } from "./local.mjs";
import { statePath, stateHome } from "../shared/paths.mjs";

/** Less than this free and no new task starts: a full copy of a large project plus its preparation files (~2.5 GB) still fits above zero. */
export const MIN_FREE_BYTES = 3 * 1024 ** 3;
/** A refused launch's code: its own, so a task held for the disk is never reported as waiting for a slot. */
export const DISK_LOW_CODE = "DISK_LOW";
/** The fact, as a person reads it; `DISK_LOW_ERROR` adds what a model should do about it. */
export const DISK_LOW_REASON = "the disk is nearly full (less than 3 GB free)";
export const DISK_LOW_ERROR = `${DISK_LOW_REASON}, so no new task can start. Do not retry — free some space, or do this work yourself.`;

const CHECKOUTS = "request-checkouts";
const ROOT_CHECKOUTS = `.manta-${CHECKOUTS}`; // (a dot: no `<repo>-<name>` worktree can be called that)

/** The root, or undefined when unset or refused (a launch that needs a worktree reports a refused value itself). */
function usableRoot(env) {
  try {
    return worktreeRootFromEnv(env);
  } catch {
    return undefined;
  }
}

/** Every folder that can hold request checkouts now. */
export function requestCheckoutDirs(env = process.env) {
  const root = usableRoot(env);
  return [statePath(CHECKOUTS), ...(root ? [join(root, ROOT_CHECKOUTS)] : [])];
}

/** Where a task's new request checkout goes. A refused root throws, as `git worktree add` under it would. */
export function requestCheckoutDir(rootJobId, env = process.env) {
  const root = worktreeRootFromEnv(env);
  return root ? join(root, ROOT_CHECKOUTS, rootJobId) : statePath(CHECKOUTS, rootJobId);
}

/** Is `directory` a task's request checkout, wherever the root pointed when it was made? */
export const isRequestCheckout = (directory, rootJobId) =>
  typeof directory === "string" && basename(directory) === rootJobId && [CHECKOUTS, ROOT_CHECKOUTS].includes(basename(dirname(directory)));

const SNAPSHOT_CHECKOUTS = ".manta-snapshot-checkouts";

/** Where the temporary checkouts of saved code versions go on the data volume (requests/snapshots.mjs); null without one, or with a refused root. */
export function snapshotCheckoutDir(env = process.env) {
  const root = worktreeRootFromEnv(env);
  return root ? join(root, SNAPSHOT_CHECKOUTS) : null;
}

/** Is `folder` such a folder, wherever the root pointed when it was made? */
export const isSnapshotCheckoutDir = (folder) => basename(folder) === SNAPSHOT_CHECKOUTS;

/** The folder for large preparation files, instead of the OS temp folder; null without a data volume. */
export function scratchDir(env = process.env) {
  const root = usableRoot(env);
  return root ? join(root, ".manta-tmp") : null;
}

/** Free bytes on the volume `dir` is, or will be, on. */
async function freeBytes(dir, statfs) {
  for (let at = dir; ; at = dirname(at)) {
    try {
      const s = await statfs(at);
      return Number(s.bavail) * Number(s.bsize);
    } catch (e) {
      if ((e?.code !== "ENOENT" && e?.code !== "ENOTDIR") || dirname(at) === at) throw e;
    }
  }
}

/**
 * Is a disk a new task writes to nearly full? Those are the system disk (the box's databases) and the one its copy goes to: the data
 * volume, else beside its project. → `{ directory, freeBytes }`, or null. A disk whose free space can't be read is logged and holds nothing.
 */
export async function diskShortage(projectDirectory, { env = process.env, home = stateHome(), statfs = fsStatfs, warn = console.warn } = {}) {
  for (const directory of [home, usableRoot(env) ?? projectDirectory]) {
    if (!directory) continue;
    try {
      const free = await freeBytes(directory, statfs);
      if (free < MIN_FREE_BYTES) return { directory, freeBytes: free };
    } catch (e) {
      warn(`[disk] the free space of ${directory} can't be read, so it holds no task back: ${e?.message ?? e}`);
    }
  }
  return null;
}
