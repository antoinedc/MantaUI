// A new session starts in its parent's folder, so a chat whose folder was deleted can start nothing: OpenCode refuses the child and names the fix,
// `session.move`. This moves that one chat, when it is about to be used, to the work's own folder or else its project's main folder.
//
// Any doubt is "no move": a folder on a disk that may only be unmounted, a path or a session that can't be read, a chat that is working. The
// launch then fails as it did before and is retried the ordinary way.

import { lstat as fsLstat, stat as fsStat } from "node:fs/promises";
import { dirname, sep } from "node:path";
import { createMutex } from "./jsonStore.mjs";
import { worktreeRootFromEnv } from "./local.mjs";
import { unmountedDisks } from "./snapshotGc.mjs";
import { canonicalPath, readTaskMark } from "./worktreeLock.mjs";

const moves = new Map(); // one chat is looked at by one launch at a time, so two at once make one move

/**
 * `sessionId`: the chat a child is about to be created under. `project`: the project's id, when the caller knows it. `wanted`: the routine's or
 * task's own folder.
 *
 * `deps`: `readSession`, `listActiveIds`, `moveSession`; `projectFolders(slug)` (the project's registered main folders, best first) and
 * `projectOf(folder)` (the id of the project a folder belongs to); optionally `chatProjectOf(sessionId, folder)` (the project the chat started
 * in, which wins over `project`).
 *
 * `{ moved: false }` (nothing to do, or in doubt), `{ moved: true, directory }`, or `{ error }`: the folder is gone and there is nowhere to
 * move the chat. A refused or unanswered move throws.
 */
export function ensureParentFolder({ sessionId, project = null, wanted = null }, deps) {
  let lock = moves.get(sessionId);
  if (!lock) moves.set(sessionId, (lock = createMutex()));
  return lock.runExclusive(() => repair({ sessionId, project, wanted }, deps));
}

async function repair({ sessionId, project, wanted }, deps) {
  const none = { moved: false };
  const read = await deps.readSession(sessionId);
  const folder = read?.state === "found" ? read.session?.directory : null;
  if (!folder || !(await isDeleted(folder, deps))) return none;
  if ((await deps.listActiveIds()).includes(sessionId)) return none; // only an idle chat is moved

  const slug = (await deps.chatProjectOf?.(sessionId, folder)) ?? project ?? (wanted ? await deps.projectOf(wanted) : null);
  const target = slug ? await targetFolder(slug, wanted, deps) : null;
  if (!target) return { error: `Session folder ${folder} no longer exists, and there is no main folder of its project to move the chat to` };

  await deps.moveSession(sessionId, target);
  await moveLanded(sessionId, target, deps);
  return { moved: true, directory: target };
}

/** The work's own folder when it is this project's and no task's worktree, else the project's main folder. Null: neither is there. */
async function targetFolder(slug, wanted, deps) {
  if (wanted && (await isFolder(wanted, deps)) && (await deps.projectOf(wanted)) === slug && !(await isTaskWorktree(wanted))) return wanted;
  for (const main of await deps.projectFolders(slug)) {
    if (await isFolder(main, deps)) return main;
  }
  return null;
}

async function isFolder(path, deps) {
  try {
    return (await (deps.stat ?? fsStat)(path)).isDirectory();
  } catch {
    return false;
  }
}

/** Nothing is at the path, on a disk that is there. */
async function isDeleted(folder, deps) {
  try {
    await (deps.lstat ?? fsLstat)(folder);
    return false;
  } catch (e) {
    if (e?.code !== "ENOENT") return false;
  }
  const parent = dirname(folder);
  if (!(await isFolder(parent, deps))) return false;
  // an empty mount point is still there without its disk: the worktree root, and the mount points the box knows of
  let root = null;
  try {
    root = worktreeRootFromEnv(deps.env ?? process.env);
  } catch {
    /* a refused value: no folder was ever made under it */
  }
  if (root && canonicalPath(parent) === canonicalPath(root)) return false;
  const disks = await (deps.unmountedDisks ?? unmountedDisks)();
  return !disks.some((disk) => folder === disk || folder.startsWith(disk.endsWith(sep) ? disk : disk + sep));
}

async function isTaskWorktree(folder) {
  try {
    return (await readTaskMark(folder)) !== null;
  } catch (e) {
    // a plain checkout (`.git` is a folder) or no repository at all; anything else can't be told, so it is not chosen
    return !(e?.code === "EISDIR" || e?.code === "ENOENT" || e?.code === "ENOTDIR" || /is not a linked worktree$/.test(e?.message ?? ""));
  }
}

// OpenCode answers the move before the chat has its new folder; a child created before that is refused like before.
async function moveLanded(sessionId, target, deps) {
  const { attempts = 75, intervalMs = 200 } = deps.moveWait ?? {};
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  for (let i = 0; i < attempts; i++) {
    const read = await deps.readSession(sessionId);
    const at = read?.state === "found" ? read.session?.directory : null;
    if (at && canonicalPath(at) === canonicalPath(target) && !(await deps.listActiveIds()).includes(sessionId)) return;
    if (i < attempts - 1) await sleep(intervalMs);
  }
  // no `status`: the launch treats it as an unanswered call and tries again
  throw new Error(`the chat was not moved to ${target} in time`);
}
