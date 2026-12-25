// scratchRetention.mjs — the hourly sweep of the agent scratch folder (<os temp>/opencode, /tmp/opencode on Linux).
//
// opencode tells every agent to put scratch work there and Manta grants the folder (delegate.mjs); agents leave repo copies,
// worktrees, tarballs and logs behind and nothing else ever deletes them (item #116: 3 GB a day on the busiest box).
//
// The unit of deletion is a TOP-LEVEL entry of that folder — the thing an agent created — never a file inside one, so a checkout
// is never left half-deleted. An entry goes when nothing inside it has changed for 24 h: the newest of mtime AND ctime over the
// entry and everything in it, walked with lstat (symlinks are never followed; a symlink entry is removed as a link, its target
// stays). ctime matters because an extracted tarball keeps its old mtimes. atime is not used (relatime/noatime). An entry that is
// the working folder of a running process is kept (Linux: /proc).
//
// A git checkout inside an entry never takes unsaved work with it (`removeKeepingWork`): a clean linked worktree goes through
// `git worktree remove` (never a prune of the whole repository), a clone only when it is clean, has no stash and every commit is on a
// remote. Otherwise that checkout stays and the rest of the entry goes. A linked worktree holding a checkout that stays, stays too. A git
// that can't be asked keeps it.
//
// A background task has its own folder here (`taskScratchDir`), named after its worktree: the manta plugin points the task's commands'
// TMPDIR at its `tmp/` (docs/opencode-plugins-v2/manta/lib/shellEnv.ts computes the same name) and `removeTaskScratch` removes it with the
// worktree (no-trash design 2026-12-22, brief B3). This sweep is its backstop.
//
// The pass only runs on a root that is a real folder owned by this server's user. It never touches anything outside the root.
// Same shape as the other server sweepers: index.mjs runs `sweep` from startPoller; `sweep` never throws.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import * as realFs from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { hardenGitArgs } from "./gitHardening.mjs";

export const RETENTION_MS = 24 * 60 * 60 * 1000;
// A pass stops walking after this long and carries on the next hour (the poller never overlaps two passes).
export const WALK_BUDGET_MS = 60_000;
const GIT_TIMEOUT_MS = 15_000;

/** opencode's scratch folder: `<os temp dir>/opencode` (packages/core global-roots), the same on Linux and macOS. */
export const scratchRoot = ({ tmp = tmpdir() } = {}) => join(tmp, "opencode");

class BudgetSpent extends Error {}

/** The working folders of this user's running processes (Linux). Elsewhere there is no cheap source, so the list is empty. */
export async function runningProcessCwds({ platform = process.platform, fs = realFs } = {}) {
  if (platform !== "linux") return [];
  const out = new Set();
  for (const name of await fs.readdir("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      out.add(await fs.readlink(`/proc/${name}/cwd`));
    } catch {
      // another user's process (EACCES) or one that just exited (ENOENT): only this user's live processes matter here
    }
  }
  return [...out];
}

function runGit(args) {
  return new Promise((ok, fail) => {
    execFile("git", hardenGitArgs(args), { timeout: GIT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) =>
      error ? fail(new Error(String(stderr || error.message).trim())) : ok(String(stdout)),
    );
  });
}

/** Where a path really is, also when it no longer exists (its parent is resolved). */
function realPathOf(path) {
  try {
    return realpathSync(path);
  } catch {
    try {
      return join(realpathSync(dirname(path)), basename(path));
    } catch {
      return resolve(path);
    }
  }
}

/** The scratch folder of the task working in `worktree`: short (socket paths are limited), the same for every round of the task. */
export function taskScratchDir(worktree, { root = scratchRoot() } = {}) {
  return join(root, `task-${createHash("sha256").update(realPathOf(worktree)).digest("hex").slice(0, 8)}`);
}

/** The part of a task's folder its commands get as TMPDIR (lib/shellEnv.ts). */
export const TASK_TMP = "tmp";

/** Every folder at or under `path` holding a `.git`. Symlinks are not followed. */
async function findCheckouts(path, fs, out = []) {
  let st;
  try {
    st = await fs.lstat(path);
  } catch (e) {
    if (e?.code === "ENOENT") return out;
    throw e;
  }
  if (!st.isDirectory()) return out;
  const names = await fs.readdir(path);
  if (names.includes(".git")) out.push(path);
  for (const name of names) if (name !== ".git") await findCheckouts(join(path, name), fs, out);
  return out;
}

/**
 * Does a worktree outside `throwaway` need the clone at `dir` (its history lives there)? Read from git's admin files, so no git process per
 * repository. A worktree that is gone needs nothing; anything else that can't be read throws, and the caller keeps the clone.
 */
async function hasWorktreeOutside(dir, throwaway, fs) {
  let gitDir = join(dir, ".git");
  try {
    gitDir = resolve(dir, /^gitdir:\s*(.+?)\s*$/m.exec(await fs.readFile(gitDir, "utf8"))[1]);
  } catch (e) {
    if (e?.code !== "EISDIR") throw e;
  }
  const admin = join(gitDir, "worktrees");
  let names;
  try {
    names = await fs.readdir(admin);
  } catch (e) {
    if (e?.code === "ENOENT") return false;
    throw e;
  }
  for (const name of names) {
    try {
      // the worktree's `.git` file, absolute or relative to this admin folder
      const link = resolve(admin, name, (await fs.readFile(join(admin, name, "gitdir"), "utf8")).trim());
      if (link.startsWith(throwaway + sep)) continue;
      await fs.lstat(link);
      return true;
    } catch (e) {
      if (e?.code !== "ENOENT") throw e;
    }
  }
  return false;
}

/**
 * Is the checkout at `dir` one a tool or test made in a task's temp folder (`throwaway`, its TMPDIR)? Those go with it: a test run leaves
 * hundreds of repositories that are dirty or unpushed by design. A worktree of a repository outside `throwaway` is not one, and neither is
 * a clone that a worktree outside `throwaway` needs. Paths are compared as git records them: `throwaway` must be a real path.
 */
async function isThrowaway(dir, kind, throwaway, fs) {
  if (!throwaway || !(dir === throwaway || dir.startsWith(throwaway + sep))) return false;
  if (kind !== "worktree") return !(await hasWorktreeOutside(dir, throwaway, fs));
  const gitDir = resolve(dir, /^gitdir:\s*(.+?)\s*$/m.exec(await fs.readFile(join(dir, ".git"), "utf8"))[1]);
  if (gitDir.startsWith(throwaway + sep)) return true;
  try {
    await fs.lstat(gitDir);
    return false;
  } catch (e) {
    if (e?.code === "ENOENT") return true;
    throw e;
  }
}

/** "worktree" (a linked one), "checkout" (a clone or anything else git owns), or null (a `.git` file that names nothing). */
async function checkoutKind(dir, fs) {
  let text;
  try {
    text = await fs.readFile(join(dir, ".git"), "utf8");
  } catch (e) {
    if (e?.code === "EISDIR") return "checkout";
    throw e;
  }
  const target = /^gitdir:\s*(.+?)\s*$/m.exec(text)?.[1];
  if (!target) return null;
  const gitDir = resolve(dir, target);
  if (/\/worktrees\/[^/]+$/.test(gitDir)) return "worktree"; // a submodule's gitdir has no /worktrees/
  try {
    await fs.lstat(gitDir);
  } catch (e) {
    if (e?.code === "ENOENT") return null;
    throw e;
  }
  return "checkout";
}

const isDirty = async (git, dir) => !!(await git(["--no-optional-locks", "-C", dir, "status", "--porcelain", "--untracked-files=normal"])).trim();

/** A clean linked worktree whose commit a branch or tag holds is removed by git. False: it stays. */
async function removeLinkedWorktree(dir, git) {
  if (await isDirty(git, dir)) return false;
  if (!(await git(["-C", dir, "for-each-ref", "--count=1", "--contains", "HEAD"])).trim()) return false;
  const common = (await git(["-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"])).trim();
  await git(["--git-dir", common, "worktree", "remove", dir]);
  return true;
}

/** May this clone be deleted: nothing uncommitted, no stash, no commit a remote doesn't have, no worktree depending on it. */
async function cloneIsDisposable(dir, git) {
  if (await isDirty(git, dir)) return false;
  if ((await git(["-C", dir, "stash", "list"])).trim()) return false;
  const head = await git(["-C", dir, "rev-parse", "--verify", "--quiet", "HEAD"]).catch(() => ""); // a clone with no commit yet has none
  if ((await git(["-C", dir, "rev-list", "--max-count=1", "--all", ...(head.trim() ? ["HEAD"] : []), "--not", "--remotes"])).trim()) return false;
  return (await git(["-C", dir, "worktree", "list", "--porcelain"])).split("\n").filter((l) => l.startsWith("worktree ")).length <= 1;
}

/**
 * Delete `path`, except the git checkouts in it that hold work nothing else has.
 * `throwaway` names a folder inside `path` whose checkouts are not judged (`isThrowaway`).
 * @returns {Promise<string[]>} the checkouts kept (empty: `path` is gone)
 */
export async function removeKeepingWork(path, { throwaway = null, fs = realFs, git = runGit, log = console } = {}) {
  const found = await findCheckouts(path, fs);
  const kinds = new Map();
  const kept = [];
  for (const dir of found) {
    const kind = await checkoutKind(dir, fs);
    if (!kind) continue;
    try {
      if (!(await isThrowaway(dir, kind, throwaway, fs))) kinds.set(dir, kind);
    } catch (e) {
      log.warn?.(`[scratch] couldn't tell what needs ${dir}; keeping it:`, e?.message ?? e);
      kept.push(dir);
    }
  }
  // linked worktrees first (a clone that has one is judged without it), then clones, deepest first
  const ordered = [...kinds.keys()]
    .sort((a, b) => Number(kinds.get(b) === "worktree") - Number(kinds.get(a) === "worktree") || b.length - a.length);
  const judged = new Set();
  const judge = async (dir) => {
    if (judged.has(dir)) return;
    judged.add(dir);
    const worktree = kinds.get(dir) === "worktree";
    // removing a worktree takes everything in it (ignored folders too): judge what it holds first, and keep it if any of that stays
    if (worktree) {
      for (const inner of ordered) if (inner.startsWith(dir + sep)) await judge(inner);
      if (kept.some((k) => k.startsWith(dir + sep))) return kept.push(dir);
    }
    try {
      const gone = worktree ? await removeLinkedWorktree(dir, git) : await cloneIsDisposable(dir, git);
      if (!gone) kept.push(dir);
    } catch (e) {
      log.warn?.(`[scratch] couldn't ask git about ${dir}; keeping it:`, e?.message ?? e);
      kept.push(dir);
    }
  };
  for (const dir of ordered) await judge(dir);
  if (!kept.length) {
    await fs.rm(path, { recursive: true, force: true });
    return kept;
  }
  const removeAround = async (dir) => {
    if (kept.includes(dir)) return;
    if (!kept.some((k) => k.startsWith(dir + sep))) return fs.rm(dir, { recursive: true, force: true });
    for (const name of await fs.readdir(dir)) await removeAround(join(dir, name));
  };
  await removeAround(path);
  return kept;
}

/**
 * Remove the scratch folder of the task that worked in `worktree`. Never throws: the task's own cleanup stands whatever happens here, and
 * the hourly sweep takes what is left.
 */
export async function removeTaskScratch(worktree, { root = scratchRoot(), fs = realFs, git = runGit, log = console } = {}) {
  const dir = taskScratchDir(worktree, { root });
  try {
    try {
      await fs.lstat(dir);
    } catch (e) {
      if (e?.code === "ENOENT") return;
      throw e;
    }
    // git records real paths: resolve the root (never the task's own folder, which goes as a link if it is one)
    const real = join(await realFs.realpath(root), basename(dir));
    const kept = await removeKeepingWork(real, { throwaway: join(real, TASK_TMP), fs, git, log });
    if (kept.length) log.log?.(`[scratch] kept unsaved git work of an ended task: ${kept.join(", ")}`);
  } catch (e) {
    log.warn?.(`[scratch] couldn't remove ${dir} (the hourly sweep tries again):`, e?.message ?? e);
  }
}

const mb = (bytes) => `${(bytes / 1_000_000).toFixed(bytes >= 10_000_000 ? 0 : 1)} MB`;

/**
 * @param {object} [deps]
 * @param {string} [deps.root]  the scratch folder (default `scratchRoot()`)
 * @param {() => number} [deps.now]  wall clock, ms
 * @param {number} [deps.retentionMs]
 * @param {Pick<typeof realFs, "lstat"|"readdir"|"rm"|"readFile">} [deps.fs]  every read/delete inside the root goes through this
 * @param {(() => number)|null} [deps.getuid]  the server's user id; null = unknown platform, the pass does nothing
 * @param {() => Promise<string[]>} [deps.busyDirs]  working folders of running processes
 * @param {(args: string[]) => Promise<string>} [deps.git]  runs git (hardened), answers stdout
 * @param {() => number} [deps.monotonic]  clock for the walk budget, ms
 * @param {number} [deps.budgetMs]
 * @param {{warn?: Function, log?: Function}} [deps.log]
 */
export function createScratchRetention({
  root = scratchRoot(),
  now = Date.now,
  retentionMs = RETENTION_MS,
  fs = realFs,
  getuid = typeof process.getuid === "function" ? () => process.getuid() : null,
  busyDirs = runningProcessCwds,
  git = runGit,
  monotonic = () => performance.now(),
  budgetMs = WALK_BUDGET_MS,
  log = console,
} = {}) {
  /** Is anything in `path` newer than `cutoff`? Stops at the first thing that is. Throws BudgetSpent when out of time. */
  async function hasRecentActivity(path, st, cutoff, ctx) {
    if (monotonic() - ctx.startedAt > budgetMs) throw new BudgetSpent();
    ctx.bytes += st.size;
    if (Math.max(st.mtimeMs, st.ctimeMs) >= cutoff) return true;
    if (!st.isDirectory()) return false;
    for (const name of await fs.readdir(path)) {
      const child = join(path, name);
      let cst;
      try {
        cst = await fs.lstat(child);
      } catch (e) {
        if (e?.code === "ENOENT") continue; // deleted while walking: it is gone, so it can't be recent
        throw e;
      }
      if (await hasRecentActivity(child, cst, cutoff, ctx)) return true;
    }
    return false;
  }

  const isBusy = (path, cwds) => cwds.some((c) => c === path || c.startsWith(`${path}/`));

  async function pass() {
    const result = { removed: 0, kept: 0, failed: 0, deferred: 0, bytes: 0, checkouts: 0 };
    if (!getuid) return { ...result, skipped: "not-owner" };
    let rootStat;
    try {
      rootStat = await fs.lstat(root);
    } catch (e) {
      if (e?.code === "ENOENT") return { ...result, skipped: "missing" };
      throw e;
    }
    if (rootStat.isSymbolicLink()) return { ...result, skipped: "symlink" };
    if (!rootStat.isDirectory()) return { ...result, skipped: "not-a-folder" };
    if (rootStat.uid !== getuid()) return { ...result, skipped: "not-owner" };

    // /proc reports real paths and git records them, so resolve the root once
    const rootReal = await realFs.realpath(root);
    let cwds;
    try {
      cwds = await busyDirs();
    } catch (e) {
      log.warn?.("[scratch-retention] couldn't list running processes; deleting nothing this hour:", e?.message ?? e);
      return result;
    }

    const cutoff = now() - retentionMs;
    const ctx = { startedAt: monotonic(), bytes: 0 };
    const names = (await fs.readdir(root)).sort();
    for (let i = 0; i < names.length; i++) {
      const path = join(rootReal, names[i]);
      try {
        if (monotonic() - ctx.startedAt > budgetMs) throw new BudgetSpent();
        let st;
        try {
          st = await fs.lstat(path);
        } catch (e) {
          if (e?.code === "ENOENT") continue; // removed by its owner meanwhile
          throw e;
        }
        if (isBusy(path, cwds)) {
          result.kept++;
          continue;
        }
        ctx.bytes = 0;
        if (await hasRecentActivity(path, st, cutoff, ctx)) {
          result.kept++;
          continue;
        }
        const throwaway = names[i].startsWith("task-") ? join(path, TASK_TMP) : null;
        const held = await removeKeepingWork(path, { throwaway, fs, git, log });
        if (held.length) {
          result.kept++;
          result.checkouts += held.length;
        } else {
          result.removed++;
          result.bytes += ctx.bytes;
        }
      } catch (e) {
        if (e instanceof BudgetSpent) {
          result.deferred = names.length - i;
          log.log?.(`[scratch-retention] walk budget of ${budgetMs / 1000}s spent; ${result.deferred} entries wait for the next pass`);
          break;
        }
        // a failed removal, or a folder inside the entry that can't be read (so its idleness can't be proven): keep it
        result.failed++;
        result.kept++;
        log.warn?.(`[scratch-retention] kept ${path}:`, e?.message ?? e);
      }
    }
    if (result.removed > 0 || result.checkouts > 0) {
      log.log?.(`[scratch-retention] removed ${result.removed} entries (~${mb(result.bytes)}), kept ${result.kept}${result.checkouts ? ` (${result.checkouts} git checkouts with unsaved work)` : ""}`);
    }
    return result;
  }

  /** One pass. Never throws: anything unexpected is logged and the next hour tries again. */
  async function sweep() {
    try {
      return await pass();
    } catch (e) {
      log.warn?.("[scratch-retention] pass failed:", e?.message ?? e);
      return { removed: 0, kept: 0, failed: 1, deferred: 0, bytes: 0, skipped: "error" };
    }
  }

  return { sweep, root };
}
