// scratchRetention.mjs — the hourly sweep of the agent scratch folder (<os temp>/opencode, /tmp/opencode on Linux).
//
// opencode tells every agent to put scratch work there and Manta grants the folder (delegate.mjs); agents leave repo copies,
// worktrees, tarballs and logs behind and nothing else ever deletes them (item #116: 3 GB a day on the busiest box).
//
// The unit of deletion is a TOP-LEVEL entry of that folder — the thing an agent created — never a file inside one, so a checkout
// is never left half-deleted. An entry goes when nothing inside it has changed for 24 h: the newest of mtime AND ctime over the
// entry and everything in it, walked with lstat (symlinks are never followed; a symlink entry is removed as a link, its target
// stays). ctime matters because an extracted tarball keeps its old mtimes. atime is not used (relatime/noatime). An entry that is
// the working folder of a running process is kept (Linux: /proc). A linked git worktree also gets its registration pruned in the
// repo it belongs to, so its branch isn't left "checked out" by a missing folder.
//
// The pass only runs on a root that is a real folder owned by this server's user. It never touches anything outside the root.
// Same shape as the other server sweepers: index.mjs runs `sweep` from startPoller; `sweep` never throws.

import { execFile } from "node:child_process";
import * as realFs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { hardenGitArgs } from "./gitHardening.mjs";

export const RETENTION_MS = 24 * 60 * 60 * 1000;
// A pass stops walking after this long and carries on the next hour (the poller never overlaps two passes).
export const WALK_BUDGET_MS = 60_000;
const PRUNE_TIMEOUT_MS = 15_000;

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

function pruneInRepo(gitDir) {
  return new Promise((ok, fail) => {
    execFile("git", hardenGitArgs(["--git-dir", gitDir, "worktree", "prune"]), { timeout: PRUNE_TIMEOUT_MS }, (error, _stdout, stderr) =>
      error ? fail(new Error(String(stderr || error.message).trim())) : ok(),
    );
  });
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
 * @param {(gitDir: string) => Promise<void>} [deps.pruneWorktrees]  `git worktree prune` in that repo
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
  pruneWorktrees = pruneInRepo,
  monotonic = () => performance.now(),
  budgetMs = WALK_BUDGET_MS,
  log = console,
} = {}) {
  /** The common git dir of a linked worktree whose folder is `dir`, or null when `dir` is not one. */
  async function worktreeGitDir(dir) {
    let text;
    try {
      text = await fs.readFile(join(dir, ".git"), "utf8");
    } catch (e) {
      if (["ENOENT", "EISDIR", "ENOTDIR"].includes(e?.code)) return null; // no .git, or a real .git folder: not a linked worktree
      throw e;
    }
    const target = /^gitdir:\s*(.+?)\s*$/m.exec(text)?.[1];
    if (!target) return null;
    return /^(.*)\/worktrees\/[^/]+$/.exec(resolve(dir, target))?.[1] ?? null; // a submodule's gitdir has no /worktrees/
  }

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
    const result = { removed: 0, kept: 0, failed: 0, deferred: 0, bytes: 0 };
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

    // what a running process works in is resolved against real paths (/proc reports them), so resolve the root once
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
      const path = join(root, names[i]);
      try {
        if (monotonic() - ctx.startedAt > budgetMs) throw new BudgetSpent();
        let st;
        try {
          st = await fs.lstat(path);
        } catch (e) {
          if (e?.code === "ENOENT") continue; // removed by its owner meanwhile
          throw e;
        }
        if (isBusy(join(rootReal, names[i]), cwds)) {
          result.kept++;
          continue;
        }
        ctx.bytes = 0;
        if (await hasRecentActivity(path, st, cutoff, ctx)) {
          result.kept++;
          continue;
        }
        const gitDir = st.isDirectory() ? await worktreeGitDir(path) : null;
        await fs.rm(path, { recursive: true, force: true });
        result.removed++;
        result.bytes += ctx.bytes;
        if (gitDir) {
          try {
            await pruneWorktrees(gitDir);
          } catch (e) {
            log.warn?.(`[scratch-retention] removed worktree ${path} but \`git worktree prune\` failed in ${gitDir}:`, e?.message ?? e);
          }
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
    if (result.removed > 0) {
      log.log?.(`[scratch-retention] removed ${result.removed} entries (~${mb(result.bytes)}), kept ${result.kept}`);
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
