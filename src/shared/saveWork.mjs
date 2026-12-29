// saveWork.mjs — the saving half of keptWork.mjs: a folder's unsaved state as one commit on `refs/manta/kept/<task id>` (the shape is
// described there). It imports only Node's own modules: the worker on a machine uses it too, and the box sends it to machines as it is.
//
// `git(args, { env?, timeoutMs? }) → Promise<{ stdout }>`; `addTimeoutMs` is the limit of the one call that reads every changed file.
import { copyFile, lstat, mkdtemp, readFile, rm, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const KEPT_REF_PREFIX = "refs/manta/kept/";
export const KEPT_MAX_NEW_BYTES = 200 * 1024 * 1024;
/** How many of the files that were not saved are named; all are counted. */
export const KEPT_MAX_NAMED_LEFT = 20;

/** An operation git has half done: its state lives in the worktree's admin folder, which goes with the folder. */
const IN_PROGRESS = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer", "BISECT_LOG"];
const HALF_DONE = [["a merge", "MERGE_HEAD"], ["a rebase", "rebase-merge", "rebase-apply"], ["a cherry-pick", "CHERRY_PICK_HEAD"], ["a revert", "REVERT_HEAD"], ["a bisect", "BISECT_LOG"]];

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

  /** A copy of the folder's index at `to`, so that neither the branch nor the folder is touched. */
  async function copyIndex(worktree, to) {
    const real = await one(worktree, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
    await copyFile(real, to);
    // git trusts a file's stat only when it is older than its index: the copy must not look newer than the original
    const { atime, mtimeMs } = await stat(real);
    await utimes(to, atime, Math.floor(mtimeMs / 1000) - 1);
  }

  const commitEnv = (index, savedAt) => {
    const date = `@${Math.floor(savedAt / 1000)} +0000`;
    return {
      GIT_INDEX_FILE: index,
      GIT_AUTHOR_NAME: "Manta",
      GIT_AUTHOR_EMAIL: "manta@localhost",
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_NAME: "Manta",
      GIT_COMMITTER_EMAIL: "manta@localhost",
      GIT_COMMITTER_DATE: date,
    };
  };
  const messageOf = (taskId, branch) => `unsaved work of task ${taskId}\n\nbranch: ${branch}`; // (`HEAD` for a detached one)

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
      index = join(await one(worktree, ["rev-parse", "--absolute-git-dir"]), "manta-kept-index");
      await copyIndex(worktree, index);
      const env = commitEnv(index, savedAt);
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
      const commit = await one(worktree, ["commit-tree", same ? `${old}^{tree}` : workTree, "-p", head, "-p", staged, "-m", messageOf(taskId, branch)], { env });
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

  const sizeOf = async (path) => {
    try {
      return (await lstat(path)).size;
    } catch (e) {
      if (isGone(e)) return 0; // staged, then deleted
      throw e;
    }
  };

  /** Has a submodule anything that no commit of the folder names? */
  async function submoduleChanged(worktree, path) {
    const dir = join(worktree, path);
    if (await out(dir, ["status", "--porcelain", "-z"])) return true;
    const recorded = await one(worktree, ["ls-tree", "HEAD", "--", path]);
    return !recorded.includes(await one(dir, ["rev-parse", "HEAD"]));
  }

  /**
   * For a machine that goes away: save what can be saved, however the folder was left. A half-done merge or rebase is saved as the files are,
   * conflict marks included; a repository inside the folder by its files; of too many new bytes the biggest files are left out. Commits of
   * other branches that are not in `have` (what the box holds) ride along as further parents of the index commit.
   * → null when there is nothing to save, else `{ sha, left?: { count, files: [{ path, bytes }] }, notes?: string[] }`. Rejects on failure.
   */
  async function saveAnyway({ worktree, taskId, savedAt, have = [] }) {
    const admin = await one(worktree, ["rev-parse", "--absolute-git-dir"]);
    const scratch = await mkdtemp(join(admin, "manta-kept-"));
    try {
      const index = join(scratch, "index");
      await copyIndex(worktree, index);
      const env = commitEnv(index, savedAt);
      const listed = async (args) => names(await out(worktree, args, { env }));
      /** Pathspecs from a file: there can be more of them than a command line takes. */
      const withPaths = async (dir, args, paths, opts) => {
        const file = join(scratch, "paths");
        await writeFile(file, paths.map((p) => `${p}\0`).join(""));
        await git(["-C", dir, ...args, `--pathspec-from-file=${file}`, "--pathspec-file-nul"], opts);
      };
      const excluded = (paths) => [".", ...paths.map((p) => `:(exclude,literal)${p}`)];

      const notes = [];
      for (const [what, ...marks] of HALF_DONE) {
        for (const mark of marks) {
          if (!(await present(join(admin, mark)))) continue;
          notes.push(`${what} was half done`);
          break;
        }
      }
      const unmerged = Boolean(await out(worktree, ["ls-files", "--unmerged", "-z"], { env }));
      const untracked = await listed(["ls-files", "--others", "--exclude-standard", "-z"]);

      // repositories inside the folder: the untracked ones, and pointers to one that `.gitmodules` doesn't name
      const nested = untracked.filter((p) => p.endsWith("/")).map((p) => p.slice(0, -1));
      const left = [];
      const submodules = (await present(join(worktree, ".gitmodules")))
        ? names(await out(worktree, ["config", "-f", ".gitmodules", "--list", "-z"]))
            .filter((e) => /^submodule\..*\.path\n/.test(e))
            .map((e) => e.slice(e.indexOf("\n") + 1))
        : [];
      const links = (await listed(["ls-files", "--stage", "-z"])).filter((e) => e.startsWith("160000 ")).map((e) => e.slice(e.indexOf("\t") + 1));
      const pointers = [];
      for (const path of new Set(links)) {
        if (!(await present(join(worktree, path, ".git")))) continue;
        if (!submodules.includes(path)) pointers.push(path);
        else if (await submoduleChanged(worktree, path)) left.push({ path, bytes: 0 });
      }
      nested.push(...pointers);

      /** The files of a repository inside the folder, by its own ignore rules, each repository with an index of its own. */
      const inner = [];
      const look = async (path) => {
        const dir = join(worktree, path);
        const exclude = join(dir, ".git", "info", "exclude");
        const repo = {
          path,
          dir,
          args: [...((await present(exclude)) ? ["-c", `core.excludesFile=${exclude}`] : []), `--git-dir=${admin}`, `--work-tree=${dir}`],
          env: { ...env, GIT_INDEX_FILE: join(scratch, `inner-${inner.length}`) },
          files: [],
          repos: [],
        };
        inner.push(repo);
        for (const p of names(await out(dir, [...repo.args, "ls-files", "--others", "--exclude-standard", "-z"], { env: repo.env }))) {
          if (!p.endsWith("/")) repo.files.push(p);
          else {
            repo.repos.push(p.slice(0, -1));
            await look(`${path}/${p.slice(0, -1)}`);
          }
        }
      };
      for (const path of nested) await look(path);

      // the new files, and of those the biggest ones that have to stay behind
      const added = [
        ...(await listed(["diff", "--cached", "--name-only", "--diff-filter=A", "-z"])),
        ...(await listed(["--no-optional-locks", "diff", "--name-only", "--diff-filter=A", "-z"])), // `git add -N`
      ];
      const fresh = new Set([...untracked.filter((p) => !p.endsWith("/")), ...added, ...inner.flatMap((r) => r.files.map((p) => `${r.path}/${p}`))]);
      for (const path of nested) fresh.delete(path); // a pointer staged as new
      const sized = [];
      for (const path of fresh) sized.push({ path, bytes: await sizeOf(join(worktree, path)) });
      sized.sort((a, b) => b.bytes - a.bytes);
      let bytes = sized.reduce((n, f) => n + f.bytes, 0);
      const dropped = new Set();
      for (const file of sized) {
        if (bytes <= KEPT_MAX_NEW_BYTES) break;
        bytes -= file.bytes;
        dropped.add(file.path);
        left.push(file);
      }

      // the index as it is (when it can't be written as a tree, the folder's files stand for it), then the folder
      if (dropped.size) await withPaths(worktree, ["rm", "-r", "-f", "-q", "--cached", "--ignore-unmatch"], [...dropped].map((p) => `:(literal)${p}`), { env });
      let indexTree = unmerged ? null : await one(worktree, ["write-tree"], { env });
      for (const path of pointers) await git(["-C", worktree, "update-index", "--force-remove", "--", path], { env });
      await withPaths(worktree, ["add", "--all"], excluded([...dropped, ...nested]), { env, timeoutMs: addTimeoutMs });
      for (const repo of inner) {
        if (!nested.includes(repo.path)) continue; // added with the one that holds it
        const treeOf = async (r) => {
          const skip = [...r.files.filter((p) => dropped.has(`${r.path}/${p}`)), ...r.repos];
          await withPaths(r.dir, [...r.args, "add", "--all"], excluded(skip), { env: r.env, timeoutMs: addTimeoutMs });
          for (const sub of r.repos) {
            const tree = await treeOf(inner.find((x) => x.path === `${r.path}/${sub}`));
            await git(["-C", r.dir, ...r.args, "read-tree", `--prefix=${sub}/`, tree], { env: r.env });
          }
          return one(r.dir, [...r.args, "write-tree"], { env: r.env });
        };
        await git(["-C", worktree, "read-tree", `--prefix=${repo.path}/`, await treeOf(repo)], { env });
        notes.push(`${repo.path}: its files are saved, its own commit history is not`);
      }
      const workTree = await one(worktree, ["write-tree"], { env });
      indexTree ??= workTree;

      const head = await one(worktree, ["rev-parse", "HEAD"]);
      const held = [];
      for (const sha of have) if (await git(["-C", worktree, "cat-file", "-e", `${sha}^{commit}`]).then(() => true, () => false)) held.push(sha);
      const missing = async (sha, ...also) => Number(await one(worktree, ["rev-list", "--count", sha, "--not", ...also, ...held, "--remotes"])) > 0;
      const extras = new Set();
      if (await present(join(admin, "MERGE_HEAD"))) {
        for (const sha of (await readFile(join(admin, "MERGE_HEAD"), "utf8")).split("\n").filter(Boolean)) extras.add(sha);
      }
      for (const sha of (await out(worktree, ["for-each-ref", "--format=%(objectname)", "refs/heads"])).split("\n").filter(Boolean)) {
        if (await missing(sha, head)) extras.add(sha);
      }
      const headTree = await one(worktree, ["rev-parse", "HEAD^{tree}"]);
      if (!left.length && !extras.size && workTree === headTree && indexTree === headTree && !(await missing(head))) return null;

      const staged = await one(worktree, ["commit-tree", indexTree, "-p", head, ...[...extras].flatMap((sha) => ["-p", sha]), "-m", "index of unsaved work"], { env });
      const branch = await one(worktree, ["rev-parse", "--abbrev-ref", "HEAD"]);
      const sha = await one(worktree, ["commit-tree", workTree, "-p", head, "-p", staged, "-m", messageOf(taskId, branch)], { env });
      const ref = `${KEPT_REF_PREFIX}${taskId}`;
      const old = await commitOf(worktree, ref);
      if (old && old !== sha) await git(["-C", worktree, "update-ref", `${ref}.${old.slice(0, 12)}`, old]);
      await git(["-C", worktree, "update-ref", ref, sha]);
      return {
        sha,
        ...(left.length ? { left: { count: left.length, files: left.slice(0, KEPT_MAX_NAMED_LEFT) } } : {}),
        ...(notes.length ? { notes } : {}),
      };
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }

  return { out, one, commitOf, blocker, save, saveAnyway };
}
