// keptWork.mjs — a task's unsaved work as a small git reference instead of its whole folder (tracker #642, brief B4 and section 5 of
// docs/reviews/2026-12-22-fix-design-no-trash-left-behind.md).
//
// `save` records the folder's state as one commit on `refs/manta/kept/<task id>`, shaped like a stash: its tree is the working tree (edits,
// deletions, new files), its first parent HEAD, its second a commit of the index. It is built in a copy of the index, so neither the branch nor
// the folder is touched. `apply` lays that state over a fresh checkout of HEAD. Files git ignores are not saved.
//
// A state that can't be saved whole is not saved at all, and the caller keeps the folder. A reference is never overwritten: an earlier state
// that differs stays under `<ref>.<sha>`. All of them go 30 days after they were last saved (the commit's date): counted from the
// task's end, work of a task that ended long ago would go in the same run that saves it.
//
// `git(args, { env?, timeoutMs? }) → Promise<{ stdout }>`.
import { rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { WORKTREE_REMOVE_TIMEOUT_MS } from "./local.mjs";
import { unlockMantaWorktree } from "./worktreeLock.mjs";
import { KEPT_REF_PREFIX, createSaveWork, names } from "../shared/saveWork.mjs";

export { KEPT_MAX_NEW_BYTES, KEPT_REF_PREFIX } from "../shared/saveWork.mjs";
export const KEPT_MAX_AGE_MS = 30 * 24 * 3600 * 1000;

export function createKeptWork({ git, warn = (...a) => console.warn(...a) }) {
  const { out, one, commitOf, blocker, save } = createSaveWork({ git, warn, addTimeoutMs: WORKTREE_REMOVE_TIMEOUT_MS });

  /**
   * The saved state of a task in the repository of `repoDir`, or null. `branch` is null for a detached HEAD; `machine`: it was saved
   * on a machine. Rejects when git can't be asked.
   */
  async function find(repoDir, taskId) {
    const ref = `${KEPT_REF_PREFIX}${taskId}`;
    const sha = await commitOf(repoDir, ref);
    if (!sha) return null;
    const head = await one(repoDir, ["rev-parse", `${sha}^1`]);
    const message = await out(repoDir, ["log", "-1", "--format=%B", sha]);
    const branch = /^branch: (.+)$/m.exec(message)?.[1];
    return { ref, sha, head, branch: branch && branch !== "HEAD" ? branch : null, ...(/^from: machine$/m.test(message) ? { machine: true } : {}) };
  }

  /** Lay a saved state over a fresh checkout of its HEAD. Rejects on failure. */
  async function apply(worktree, kept) {
    await git(["-C", worktree, "read-tree", "--reset", "-u", `${kept.sha}^{tree}`], { timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS });
    // the index as it was; not `read-tree`, which shows the files a sparse checkout leaves out as deleted
    await git(["-C", worktree, "reset", "-q", `${kept.sha}^2`, "--", "."]);
  }

  async function drop(repoDir, kept) {
    await git(["-C", repoDir, "update-ref", "-d", kept.ref, kept.sha]);
  }

  /** The folder is in use again and is now the truth: its saved state is no longer the one a restore applies (it stays under `<ref>.<sha>`). */
  async function retire(repoDir, taskId) {
    const kept = await find(repoDir, taskId);
    if (!kept) return;
    await git(["-C", repoDir, "update-ref", `${kept.ref}.${kept.sha.slice(0, 12)}`, kept.sha]);
    await drop(repoDir, kept);
  }

  /** Remove a folder whose state is saved. The branch stays; a lock that isn't Manta's makes git refuse. */
  async function remove(repoDir, worktree) {
    await unlockMantaWorktree(git, repoDir, worktree);
    await git(["-C", repoDir, "worktree", "remove", "--force", worktree], { timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS });
  }

  /** For a folder that has to stay: drop the installed packages git ignores. True when any went. Rejects on failure. */
  async function removePackages(worktree) {
    const ignored = names(await out(worktree, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]));
    const packages = ignored.map((p) => p.replace(/\/$/, "")).filter((p) => basename(p) === "node_modules");
    for (const p of packages) await rm(join(worktree, p), { recursive: true, force: true });
    return packages.length > 0;
  }

  /** Drop the states saved more than 30 days ago, in the repository with this git folder. How many went. */
  async function expire(gitDir, now) {
    const list = await out(gitDir, ["for-each-ref", "--format=%(refname) %(objectname) %(committerdate:unix)", KEPT_REF_PREFIX.slice(0, -1)]);
    let dropped = 0;
    for (const line of list.split("\n").filter(Boolean)) {
      const [ref, sha, at] = line.split(" ");
      if (Number(at) * 1000 >= now - KEPT_MAX_AGE_MS) continue;
      await drop(gitDir, { ref, sha });
      dropped++;
    }
    return dropped;
  }

  return { blocker, save, find, apply, drop, retire, remove, removePackages, expire };
}
