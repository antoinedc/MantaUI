// saveWork.mjs — the saving half of keptWork.mjs: a folder's unsaved state as one commit on `refs/manta/kept/<task id>` (the shape is
// described there). It imports only Node's own modules: the worker on a machine uses it too, and the box sends it to machines as it is.
//
// `git(args, { env?, timeoutMs? }) → Promise<{ stdout }>`; `addTimeoutMs` is the limit of the one call that reads every changed file.
import { copyFile, lstat, stat, unlink, utimes } from "node:fs/promises";
import { join } from "node:path";

export const KEPT_REF_PREFIX = "refs/manta/kept/";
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
export const names = (stdout) => String(stdout ?? "").split("\0").filter(Boolean);

export function createSaveWork({ git, addTimeoutMs, warn = (...a) => console.warn(...a) }) {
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
      await git(["-C", worktree, "add", "--all"], { env, timeoutMs: addTimeoutMs });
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

  return { out, one, commitOf, blocker, save };
}
