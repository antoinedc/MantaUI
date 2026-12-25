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
import { copyFile, lstat, rm, stat, unlink, utimes } from "node:fs/promises";
import { basename, join } from "node:path";
import { WORKTREE_REMOVE_TIMEOUT_MS } from "./local.mjs";
import { unlockMantaWorktree } from "./worktreeLock.mjs";

export const KEPT_REF_PREFIX = "refs/manta/kept/";
export const KEPT_MAX_AGE_MS = 30 * 24 * 3600 * 1000;
export const KEPT_MAX_NEW_BYTES = 200 * 1024 * 1024;

/** An operation git has half done: its state lives in the worktree's admin folder, which goes with the folder. */
const IN_PROGRESS = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer", "BISECT_LOG"];

const isGone = (e) => e?.code === "ENOENT" || e?.code === "ENOTDIR";
const present = async (p) => {
  try {
    await lstat(p);
    return true;
  } catch (e) {
    if (isGone(e)) return false;
    throw e;
  }
};
const names = (stdout) => String(stdout ?? "").split("\0").filter(Boolean);

export function createKeptWork({ git, warn = (...a) => console.warn(...a) }) {
  const out = async (dir, args, opts) => String((await git(["-C", dir, ...args], opts)).stdout ?? "");
  const one = async (dir, args, opts) => (await out(dir, args, opts)).trim();
  /** The commit a name points at, or null when there is none. */
  const commitOf = async (dir, name) => (await one(dir, ["for-each-ref", "--format=%(objectname)", name])) || null;

  /** Why the folder's state can't be saved whole ("unsaved-…"), or null. Rejects when git can't be asked. */
  async function incomplete(worktree) {
    const admin = await one(worktree, ["rev-parse", "--absolute-git-dir"]);
    for (const name of IN_PROGRESS) if (await present(join(admin, name))) return "unsaved-in-progress";
    if (await out(worktree, ["ls-files", "--unmerged", "-z"])) return "unsaved-in-progress";
    // a file only marked to be added (`git add -N`) is in no tree git can write
    if (await out(worktree, ["--no-optional-locks", "diff", "--name-only", "--diff-filter=A", "-z"])) return "unsaved-in-progress";
    const untracked = names(await out(worktree, ["ls-files", "--others", "--exclude-standard", "-z"]));
    if (untracked.some((p) => p.endsWith("/"))) return "unsaved-nested-repo"; // git stores only a pointer to one
    for (const entry of names(await out(worktree, ["ls-files", "--stage", "-z"]))) {
      if (entry.startsWith("160000 ") && (await present(join(worktree, entry.slice(entry.indexOf("\t") + 1), ".git")))) return "unsaved-nested-repo";
    }
    const added = names(await out(worktree, ["--no-optional-locks", "diff", "--cached", "--name-only", "--diff-filter=A", "-z"]));
    let bytes = 0;
    for (const p of [...untracked, ...added]) {
      try {
        bytes += (await lstat(join(worktree, p))).size;
      } catch (e) {
        if (!isGone(e)) throw e; // staged, then deleted
      }
    }
    return bytes > KEPT_MAX_NEW_BYTES ? "unsaved-too-large" : null;
  }

  async function blocker(worktree) {
    try {
      return await incomplete(worktree);
    } catch (e) {
      warn(`[kept-work] couldn't read ${worktree}:`, e?.message ?? e);
      return "save-failed";
    }
  }

  /** Record the folder's state on the task's reference. Null when it is saved, else why it isn't. Never throws. */
  async function save({ worktree, taskId, savedAt }) {
    let index = null;
    try {
      const why = await incomplete(worktree);
      if (why) return why;
      const real = await one(worktree, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
      index = join(await one(worktree, ["rev-parse", "--absolute-git-dir"]), "manta-kept-index");
      await copyFile(real, index);
      // git trusts a file's stat only when it is older than its index: the copy must not look newer than the original
      const { atime, mtimeMs } = await stat(real);
      await utimes(index, atime, Math.floor(mtimeMs / 1000) - 1);
      const date = `@${Math.floor(savedAt / 1000)} +0000`;
      const env = {
        GIT_INDEX_FILE: index,
        GIT_AUTHOR_NAME: "Manta",
        GIT_AUTHOR_EMAIL: "manta@localhost",
        GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_NAME: "Manta",
        GIT_COMMITTER_EMAIL: "manta@localhost",
        GIT_COMMITTER_DATE: date,
      };
      const head = await one(worktree, ["rev-parse", "HEAD"]);
      const branch = await one(worktree, ["rev-parse", "--abbrev-ref", "HEAD"]);
      const indexTree = await one(worktree, ["write-tree"], { env });
      await git(["-C", worktree, "add", "--all"], { env, timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS });
      const workTree = await one(worktree, ["write-tree"], { env });

      const ref = `${KEPT_REF_PREFIX}${taskId}`;
      const old = await commitOf(worktree, ref);
      // the same state, or what a removal cut half way leaves of it (files missing, nothing else): the saved one stays, with today's date
      let same = false;
      if (old && (await one(worktree, ["rev-parse", `${old}^1`])) === head && (await one(worktree, ["rev-parse", `${old}^2^{tree}`])) === indexTree) {
        same = !(await out(worktree, ["diff-tree", "-r", "--name-only", "--diff-filter=d", `${old}^{tree}`, workTree]));
      }
      const staged = await one(worktree, ["commit-tree", indexTree, "-p", head, "-m", "index of unsaved work"], { env });
      // (`HEAD` for a detached one)
      const commit = await one(worktree, ["commit-tree", same ? `${old}^{tree}` : workTree, "-p", head, "-p", staged, "-m", `unsaved work of task ${taskId}\n\nbranch: ${branch}`], { env });
      if (old && !same) await git(["-C", worktree, "update-ref", `${ref}.${old.slice(0, 12)}`, old]);
      await git(["-C", worktree, "update-ref", ref, commit]);
      return null;
    } catch (e) {
      warn(`[kept-work] saving the work in ${worktree} failed; the folder stays:`, e?.message ?? e);
      return "save-failed";
    } finally {
      if (index) await unlink(index).catch((e) => (isGone(e) ? undefined : warn(`[kept-work] couldn't remove ${index}:`, e?.message ?? e)));
    }
  }

  /** The saved state of a task in the repository of `repoDir`, or null. `branch` is null for a detached HEAD. Rejects when git can't be asked. */
  async function find(repoDir, taskId) {
    const ref = `${KEPT_REF_PREFIX}${taskId}`;
    const sha = await commitOf(repoDir, ref);
    if (!sha) return null;
    const head = await one(repoDir, ["rev-parse", `${sha}^1`]);
    const branch = /^branch: (.+)$/m.exec(await out(repoDir, ["log", "-1", "--format=%B", sha]))?.[1];
    return { ref, sha, head, branch: branch && branch !== "HEAD" ? branch : null };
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
