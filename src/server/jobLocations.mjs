// Lets opencode forget the folders of finished background tasks (item #137).
//
// opencode keeps a "location" for every folder it has ever opened, and one MCP server process per configured MCP server inside each, whose
// working folder is that folder. Nothing closes a location by itself, so a task's worktree stays pinned by an idle process long after the
// task ended: the box's disk cleanup (rightly) never removes a folder a process works in, and the box piled up 68 such processes and 24
// worktrees (3.1 GB) it could not clear. When a task ends, its folder's location is evicted (its processes exit, it boots fresh if the
// folder is ever used again); a periodic pass does the same for tasks that ended before this existed or while the server was down.
//
// The rule that keeps this safe: a folder is only ever evicted when it is the OWN folder of a task that has ended (its worktree or review
// checkout, never the project folder the task was started from), or when it no longer exists on disk, and nothing uses it: no task that
// has not ended names it, and no running session is in it. A doubt (opencode can't say what runs) is "keep".

import { stat } from "node:fs/promises";
import path from "node:path";

const isEnded = (j) => j?.status === "done" || j?.status === "failed" || j?.status === "stopped";
const norm = (d) => (typeof d === "string" && d !== "" ? path.resolve(d) : null);
const errText = (e) => String(e?.message ?? e);

/** The folders a task made for itself (its worktree, its review checkout): never the project folder it was started from. */
export function directoriesOfJob(job) {
  const parent = norm(job?.parentDirectory);
  return [...new Set([norm(job?.executionDirectory), norm(job?.worktree)].filter((d) => d && d !== parent))];
}

/** False only when the folder is certainly gone; any other trouble reading it counts as "there". */
async function defaultDirectoryExists(directory) {
  try {
    await stat(directory);
    return true;
  } catch (e) {
    return e?.code !== "ENOENT";
  }
}

/**
 * Evict the location of each folder that nothing uses. Never throws; returns what was evicted and what was kept (with why).
 * @param {string[]} directories
 * @param {{ load: () => Promise<any[]>, listActiveIds: () => Promise<string[]>, readSession: (id: string) => Promise<any>,
 *           disposeLocation: (directory: string) => Promise<void>, log?: (line: string) => void }} deps
 * @returns {Promise<{ disposed: string[], kept: { directory: string, reason: string }[] }>}
 */
export async function releaseJobLocations(directories, deps) {
  const log = deps.log ?? ((m) => console.warn(m));
  const disposed = [];
  const kept = [];
  const wanted = [...new Set(directories.map(norm).filter(Boolean))];
  if (wanted.length === 0) return { disposed, kept };

  let jobs;
  try {
    jobs = (await deps.load()) ?? [];
  } catch (e) {
    const reason = `couldn't read the task list: ${errText(e)}`;
    log(`[job-locations] not evicting anything: ${reason}`);
    return { disposed, kept: wanted.map((directory) => ({ directory, reason })) };
  }
  const usedByTasks = new Set();
  for (const j of jobs) {
    if (isEnded(j)) continue;
    for (const d of [j.executionDirectory, j.worktree, j.parentDirectory]) if (norm(d)) usedByTasks.add(norm(d));
  }

  // what runs now, read once and only when a folder gets past the task check
  let running = null; // Set of folders, or { error } when opencode could not say
  const runningFolders = async () => {
    if (running) return running;
    const folders = new Set();
    try {
      const ids = (await deps.listActiveIds()) ?? [];
      for (const id of ids) {
        const r = await deps.readSession(id);
        if (r?.state === "found") {
          const d = norm(r.session?.directory);
          if (d) folders.add(d);
        } else if (r?.state !== "missing") {
          running = { error: `couldn't read the running session ${id}` };
          return running;
        }
      }
    } catch (e) {
      running = { error: `couldn't list the running sessions: ${errText(e)}` };
      return running;
    }
    running = folders;
    return running;
  };

  for (const directory of wanted) {
    if (usedByTasks.has(directory)) {
      kept.push({ directory, reason: "a task that has not ended uses it" });
      continue;
    }
    const folders = await runningFolders();
    if (!(folders instanceof Set)) {
      kept.push({ directory, reason: folders.error });
      continue;
    }
    if (folders.has(directory)) {
      kept.push({ directory, reason: "a session is running in it" });
      continue;
    }
    try {
      await deps.disposeLocation(directory);
      disposed.push(directory);
    } catch (e) {
      const reason = `eviction failed: ${errText(e)}`;
      log(`[job-locations] couldn't release ${directory} (the next pass tries again): ${errText(e)}`);
      kept.push({ directory, reason });
    }
  }
  return { disposed, kept };
}

/**
 * One pass over every folder opencode holds: evict those that belong to a task that ended and those that no longer exist.
 * Cheap when there is nothing to do (one list of folders, one read of the task list, no session reads).
 * @param {Parameters<typeof releaseJobLocations>[1] & { listLoadedLocations: () => Promise<string[]>, directoryExists?: (d: string) => Promise<boolean> }} deps
 */
export async function sweepEndedJobLocations(deps) {
  const log = deps.log ?? ((m) => console.warn(m));
  const exists = deps.directoryExists ?? defaultDirectoryExists;
  let loaded;
  try {
    loaded = (await deps.listLoadedLocations()) ?? [];
  } catch (e) {
    log(`[job-locations] couldn't list the folders opencode holds (the next pass tries again): ${errText(e)}`);
    return { disposed: [], kept: [] };
  }
  let jobs;
  try {
    jobs = (await deps.load()) ?? [];
  } catch (e) {
    log(`[job-locations] couldn't read the task list (the next pass tries again): ${errText(e)}`);
    return { disposed: [], kept: [] };
  }
  const endedOwn = new Set(jobs.filter(isEnded).flatMap(directoriesOfJob));
  const candidates = [];
  for (const raw of loaded) {
    const directory = norm(raw);
    if (!directory) continue;
    if (endedOwn.has(directory) || !(await exists(directory))) candidates.push(directory);
  }
  return releaseJobLocations(candidates, { ...deps, load: async () => jobs });
}
