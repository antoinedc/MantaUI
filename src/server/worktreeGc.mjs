// worktreeGc.mjs — gives back the disk of finished background jobs' git worktrees (tracker item #69).
//
// WHY. A job's worktree is removed when the job ends, EXCEPT a dirty one: uncommitted work is not disposable, so its worktree, its window and
// its record are kept (delegate.mjs cleanupTerminalJob; the record says `cleanedUp: false`, and retention never prunes such a record). Nothing
// ever came back for them, and nothing pruned the git metadata of worktree folders deleted by other means: sibling worktrees of a few projects
// held ~13 GB and grew by more than 1 GB a week on a nearly full disk.
//
// WHICH WORKTREES. Only the ones a job record names, and only when the job finished more than 14 days ago (`finishedAt`, written by the
// engine when the job reached done / failed / stopped: not a file time, which a `git checkout` or a copy moves). A record that is still
// unfinished, finished recently, was superseded by a later round, has its result still to be delivered, or whose worktree another record that
// is not that old also uses, keeps its worktree. A session Manta only observes (`origin: "observed"`) never loses one: its worktree may be a
// checkout somebody works in. A worktree with no record is never touched: nothing says it is a job's.
//
// WHAT IT DOES TO ONE. Under the engine's lock for that job's session (`reclaimStaleWorktree`, delegate.mjs) it closes the job's own window
// (only one stamped as the job's: a window a person opened stays), checks that nothing live holds the folder, removes the worktree with
// `git worktree remove` and marks the record `cleanedUp: true`, so retention prunes it next. The BRANCH is never touched: every commit survives.
// A 14-day-old worktree with uncommitted changes is removed too (that is the point: those were the ones kept forever), and counted in the log.
// A worktree folder that is missing is only treated as already removed when its parent folder exists; a missing parent too is a data volume
// that did not mount, so the record stays (`parent-missing`) and the next run looks again. Nor is one missing directly in MANTA_WORKTREE_ROOT
// (`missing-under-root`, tracker #231): when that volume did not mount, the root can still be there (the mount point itself, or recreated by a
// new job's `git worktree add`), so the folder's absence says nothing.
//
// WHAT IT NEVER REMOVES. A folder that is not a linked worktree of a git repository (git itself must list it, and it must not be the repo's own
// checkout); one that is not named `<repo>-…` directly beside that repository or in MANTA_WORKTREE_ROOT (where `gitAddWorktree` makes them); a symlink; `/`, the home folder,
// the system temp folder, or any folder that contains a project folder; one a running task, a busy session or a live process (its working
// directory or an open file, read from /proc) is in. If the running work, the project list or the process list cannot be read the run removes
// nothing — it never guesses.
//
// WEEKLY PRUNE. About once a week (and once shortly after boot) `git worktree prune --expire=14.days.ago` runs in each repository a job record or
// a project names: it forgets the metadata of worktree folders that no longer exist (never a locked one, never a recent one). A dry run comes
// first: when a folder it would forget has no parent folder either, or sits directly in MANTA_WORKTREE_ROOT (both: the data volume may not have
// mounted), that repository is skipped this run.
//
// BOUNDS. Per run: a time limit and a removal count; git runs as child processes, so the server's main thread is never held. What a run
// does not finish is done by the next one. ONE LOG LINE per run. No setting, no UI.

import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { parseWorktrees, worktreeRootFromEnv } from "./local.mjs";
import { isWorktreeDirtyError } from "../shared/worktree.mjs";
import { scanHeldPaths } from "./tempFolderGc.mjs";
import { startPoller } from "./startPoller.mjs";

export const WORKTREE_GC_MAX_AGE_MS = 14 * 24 * 3600 * 1000;
export const WORKTREE_GC_INTERVAL_MS = 60 * 60 * 1000;
export const WORKTREE_GC_BOOT_DELAY_MS = 2 * 60 * 1000;
export const WORKTREE_GC_PRUNE_INTERVAL_MS = 7 * 24 * 3600 * 1000;
export const WORKTREE_GC_MAX_RUN_MS = 10 * 60 * 1000;
export const WORKTREE_GC_MAX_REMOVALS = 20;
/** Removing a big tree (node_modules) is slow: git gets this long for one. */
export const WORKTREE_GC_REMOVE_TIMEOUT_MS = 5 * 60 * 1000;
/** `git worktree prune` looks at most this many repositories per run. */
export const WORKTREE_GC_MAX_PRUNE_REPOS = 100;

const isGone = (e) => e?.code === "ENOENT" || e?.code === "ENOTDIR";
const isTerminal = (j) => j?.status === "done" || j?.status === "failed" || j?.status === "stopped";
const isAtOrInside = (inner, outer) => inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : outer + sep);
const dayCount = (ms) => Math.round(ms / (24 * 3600 * 1000));

const realOrResolved = async (p, realpathFn = realpath) => {
  try {
    return await realpathFn(p);
  } catch {
    return resolve(p);
  }
};

/** The real path of MANTA_WORKTREE_ROOT; no `root` when unset, an `error` when the value is refused (no worktree was ever made under it). */
async function readWorktreeRoot(env, realpathFn) {
  try {
    const root = worktreeRootFromEnv(env);
    return { root: root ? await realOrResolved(root, realpathFn) : undefined };
  } catch (e) {
    return { error: e.message };
  }
}

/**
 * The job records whose worktree may go: finished more than `maxAgeMs` ago, kept (`cleanedUp: false`), not superseded, not observed-only, result
 * delivered, and no other record that is not itself that old uses the same worktree folder or session. One record per folder, oldest first.
 */
export function staleWorktreeJobs(jobs, nowMs, maxAgeMs = WORKTREE_GC_MAX_AGE_MS) {
  const cutoff = nowMs - maxAgeMs;
  const list = (Array.isArray(jobs) ? jobs : []).filter((j) => j && typeof j === "object");
  const old = (j) => isTerminal(j) && Number.isFinite(j.finishedAt) && j.finishedAt < cutoff;
  const neededFolders = new Set();
  const neededSessions = new Set();
  for (const j of list) {
    if (old(j)) continue;
    if (typeof j.worktree === "string" && j.worktree) neededFolders.add(j.worktree);
    if (typeof j.childSessionID === "string" && j.childSessionID) neededSessions.add(j.childSessionID);
  }
  const out = [];
  const seen = new Set();
  for (const j of list) {
    if (!old(j) || j.cleanedUp !== false || j.supersededBy || j.origin === "observed") continue;
    if (j.completionDelivery === "pending" || j.completionDelivery === "deferred") continue;
    if (typeof j.worktree !== "string" || !isAbsolute(j.worktree)) continue;
    if (neededFolders.has(j.worktree) || neededSessions.has(j.childSessionID) || seen.has(j.worktree)) continue;
    seen.add(j.worktree);
    out.push(j);
  }
  return out.sort((a, b) => a.finishedAt - b.finishedAt);
}

/**
 * Sweep once. Never throws.
 * @param {object} o
 * @param {{ reclaimStaleWorktree: (id: string, steps: object) => Promise<{reclaimed: boolean, reason?: string}> }} o.engine  the delegate engine
 * @param {() => Promise<object[]>} o.loadJobs     the job records (a snapshot is enough)
 * @param {() => Promise<string[]>} o.activeAreas  folders running work uses (tempFolderGc `createActiveAreas`); rejects → nothing is removed
 * @param {() => Promise<string[]>} o.projectFolders  the projects' own folders; rejects → nothing is removed
 * @param {(args: string[], opts?: {timeoutMs?: number}) => Promise<{stdout: string}>} o.git
 */
export async function sweepStaleWorktrees({
  engine,
  loadJobs,
  activeAreas,
  projectFolders,
  git,
  now = Date.now,
  maxAgeMs = WORKTREE_GC_MAX_AGE_MS,
  maxRunMs = WORKTREE_GC_MAX_RUN_MS,
  maxRemovals = WORKTREE_GC_MAX_REMOVALS,
  held = scanHeldPaths,
  home = homedir(),
  tmp = tmpdir(),
  fs = {},
  env = process.env,
  log = (l) => console.log(l),
} = {}) {
  const f = { lstat, realpath, stat, ...fs };
  const startedAt = now();
  const deadline = startedAt + maxRunMs;
  const res = { skippedRun: null, removed: 0, removedDirty: 0, skipped: {}, considered: 0, line: "" };
  const skip = (reason) => void (res.skipped[reason] = (res.skipped[reason] ?? 0) + 1);
  let firstError = null;

  const finish = () => {
    const parts = Object.entries(res.skipped).map(([k, v]) => `${k}=${v}`);
    const skippedTotal = Object.values(res.skipped).reduce((a, b) => a + b, 0);
    const body = res.skippedRun
      ? `run skipped: ${res.skippedRun}`
      : `removed ${res.removed} worktrees (${res.removedDirty} with uncommitted changes), skipped ${skippedTotal}${parts.length ? ` (${parts.join(", ")})` : ""}, ${res.considered} older than ${dayCount(maxAgeMs)} days`;
    res.line = `[worktree-gc] ${body}, ${now() - startedAt} ms${firstError ? ` [first error: ${firstError}]` : ""}`;
    try {
      log(res.line);
    } catch {
      // logging must never fail the server
    }
    return res;
  };

  let candidates;
  try {
    candidates = staleWorktreeJobs((await loadJobs()) ?? [], startedAt, maxAgeMs);
  } catch (e) {
    res.skippedRun = `could not read the job records (${e?.message ?? e})`;
    return finish();
  }
  res.considered = candidates.length;
  if (candidates.length === 0) return finish();
  let areas;
  let projects;
  try {
    areas = (await activeAreas()) ?? [];
    projects = (await projectFolders()) ?? [];
  } catch (e) {
    res.skippedRun = `could not read the running work or the projects (${e?.message ?? e})`;
    return finish();
  }

  const realOf = (p) => realOrResolved(p, f.realpath);
  const area = [];
  for (const a of areas) if (typeof a === "string" && isAbsolute(a)) area.push(resolve(a), await realOf(a));
  const protectedPaths = [];
  for (const p of ["/", home, tmp, ...projects]) if (typeof p === "string" && isAbsolute(p)) protectedPaths.push(await realOf(p));
  const { root: worktreeRoot, error: rootError } = await readWorktreeRoot(env, f.realpath);
  if (rootError) firstError = rootError; // the worktrees beside their repo are still reclaimed

  for (const job of candidates) {
    if (now() > deadline || res.removed >= maxRemovals) {
      skip("budget");
      continue;
    }
    const ctx = { real: null, main: null, gone: false, dirty: false };

    // Everything that can be decided before the window is closed.
    const guard = async () => {
      let st;
      try {
        st = await f.lstat(job.worktree);
      } catch (e) {
        if (!isGone(e)) throw e;
        // A missing folder is only "already removed" when its parent folder exists. A missing parent is a data volume that did not mount: the
        // worktree is still on it, and marking the record cleaned would let retention delete the only record of it (tracker #117).
        try {
          await f.stat(dirname(job.worktree));
        } catch (pe) {
          if (isGone(pe)) return "parent-missing";
          throw pe;
        }
        if (worktreeRoot && (await realOf(dirname(job.worktree))) === worktreeRoot) return "missing-under-root";
        ctx.gone = true;
        return null;
      }
      if (!st.isDirectory()) return "not-a-folder"; // (lstat: a symlink is never a directory)
      ctx.real = await f.realpath(job.worktree);
      if (protectedPaths.some((p) => isAtOrInside(p, ctx.real))) return "protected";
      if (area.some((a) => isAtOrInside(a, ctx.real))) return "active-area";
      let list;
      try {
        list = parseWorktrees((await git(["-C", ctx.real, "worktree", "list", "--porcelain"])).stdout ?? "");
      } catch {
        return "not-a-worktree";
      }
      const main = list[0]?.path;
      if (!main || list.slice(1).every((w) => w.path !== ctx.real)) return "not-a-worktree";
      const parent = dirname(ctx.real);
      if ((parent !== dirname(main) && parent !== worktreeRoot) || !basename(ctx.real).startsWith(`${basename(main)}-`)) return "outside-root";
      ctx.main = main;
      return null;
    };

    // After the job's own window is closed: nothing live may be in the folder.
    const afterClose = async () => {
      if (ctx.gone) return null;
      const h = await held();
      if (!h?.supported) return "no-proc";
      for (const p of h.paths) if (isAtOrInside(p, ctx.real)) return "in-use";
      return null;
    };

    const remove = async () => {
      if (ctx.gone) return;
      const rm = (force) => git(["-C", ctx.main, "worktree", "remove", ...(force ? ["--force"] : []), ctx.real], { timeoutMs: WORKTREE_GC_REMOVE_TIMEOUT_MS });
      try {
        await rm(false);
      } catch (e) {
        if (!isWorktreeDirtyError(e?.message)) throw e;
        ctx.dirty = true;
        await rm(true);
      }
    };

    try {
      const r = await engine.reclaimStaleWorktree(job.id, {
        isStale: (live, j) => staleWorktreeJobs(live, now(), maxAgeMs).some((s) => s.id === j.id),
        guard,
        afterClose,
        remove,
      });
      if (r?.reclaimed) {
        res.removed++;
        if (ctx.dirty) res.removedDirty++;
      } else skip(r?.reason ?? "error");
    } catch (e) {
      skip("error");
      firstError ??= `${job.worktree}: ${e?.message ?? e}`;
    }
  }
  return finish();
}

/**
 * Reads `git worktree prune --dry-run --verbose` output (stdout + stderr) (`Removing worktrees/<id>: <reason>`). A worktree it would forget
 * because its folder is gone may only be on a volume that is not mounted: `"parent-missing"` when its parent folder is gone too,
 * `"missing-under-root"` when it sits directly in MANTA_WORKTREE_ROOT, which can exist without its volume. Null when there is no such doubt.
 * Throws when the gitdir file of an entry cannot be read: the caller then does not prune (it cannot tell).
 */
async function unmountedDoubt(gitDir, dryRunOutput, worktreeRoot) {
  for (const m of dryRunOutput.matchAll(/^Removing (worktrees\/[^\n:]+): gitdir file points to non-existent location$/gm)) {
    const target = (await readFile(join(gitDir, m[1], "gitdir"), "utf8")).trim().replace(/\/\.git$/, "");
    try {
      await stat(dirname(target));
    } catch (e) {
      if (isGone(e)) return "parent-missing";
      throw e;
    }
    if (worktreeRoot && (await realOrResolved(dirname(target))) === worktreeRoot) return "missing-under-root";
  }
  return null;
}

/**
 * `git worktree prune --expire` in each repository the given folders belong to (a folder in the repository is enough; each repository once).
 * Never throws. @returns {Promise<{pruned: number, failed: number, line: string}>}
 */
export async function pruneWorktreeMetadata({
  folders,
  git,
  now = Date.now,
  maxAgeMs = WORKTREE_GC_MAX_AGE_MS,
  maxRunMs = WORKTREE_GC_MAX_RUN_MS,
  maxRepos = WORKTREE_GC_MAX_PRUNE_REPOS,
  env = process.env,
  log = (l) => console.log(l),
} = {}) {
  const startedAt = now();
  const res = { pruned: 0, failed: 0, skipped: 0, line: "" };
  const common = new Set();
  let skippedUnderRoot = 0;
  const { root: worktreeRoot, error: rootError } = await readWorktreeRoot(env);
  let firstError = rootError ?? null;
  for (const dir of new Set((folders ?? []).filter((d) => typeof d === "string" && isAbsolute(d)))) {
    if (common.size >= maxRepos || now() > startedAt + maxRunMs) break;
    try {
      const out = (await git(["-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"])).stdout.trim();
      if (out) common.add(out);
    } catch {
      // a folder that is gone, or is not in a repository, has nothing to prune
    }
  }
  for (const gitDir of common) {
    if (now() > startedAt + maxRunMs) break;
    const expire = `--expire=${dayCount(maxAgeMs)}.days.ago`;
    try {
      // Dry run first: a data volume that did not mount makes every worktree on it look gone, and a real prune would forget them all.
      const dry = await git(["-C", gitDir, "worktree", "prune", "--dry-run", "--verbose", expire]); // git reports on stderr
      const doubt = await unmountedDoubt(gitDir, `${dry.stdout ?? ""}\n${dry.stderr ?? ""}`, worktreeRoot);
      if (doubt) {
        res.skipped++;
        if (doubt === "missing-under-root") skippedUnderRoot++;
        continue;
      }
      await git(["-C", gitDir, "worktree", "prune", expire]);
      res.pruned++;
    } catch (e) {
      res.failed++;
      firstError ??= `${gitDir}: ${e?.message ?? e}`;
    }
  }
  res.line = `[worktree-gc] prune: ${res.pruned} repositories pruned, ${res.failed} failed, ${res.skipped - skippedUnderRoot} skipped (parent folder missing)${skippedUnderRoot ? `, ${skippedUnderRoot} skipped (missing under MANTA_WORKTREE_ROOT)` : ""}, ${now() - startedAt} ms${firstError ? ` [first error: ${firstError}]` : ""}`;
  try {
    log(res.line);
  } catch {
    // logging must never fail the server
  }
  return res;
}

/**
 * Start the sweeper: once shortly after boot, then every hour; the weekly prune rides on the first run after it is due. Never throws and never
 * keeps the process alive.
 * @returns {{ stop: () => void, runNow: () => Promise<unknown> }}
 */
export function startWorktreeGc({
  engine,
  loadJobs,
  activeAreas,
  projectFolders,
  git,
  intervalMs = WORKTREE_GC_INTERVAL_MS,
  bootDelayMs = WORKTREE_GC_BOOT_DELAY_MS,
  pruneIntervalMs = WORKTREE_GC_PRUNE_INTERVAL_MS,
  now = Date.now,
  log = (l) => console.log(l),
  warn = (...a) => console.warn(...a),
  prune = pruneWorktreeMetadata,
  ...sweepOpts
} = {}) {
  for (const [name, v] of Object.entries({ engine, loadJobs, activeAreas, projectFolders, git })) {
    if (!v) throw new Error(`startWorktreeGc: ${name} is required`);
  }
  let running = false;
  let lastPruneAt = null;
  const run = async () => {
    if (running) return null;
    running = true;
    try {
      const swept = await sweepStaleWorktrees({ ...sweepOpts, engine, loadJobs, activeAreas, projectFolders, git, now, log });
      if (lastPruneAt === null || now() - lastPruneAt >= pruneIntervalMs) {
        try {
          const folders = [...((await loadJobs()) ?? []).map((j) => j?.parentDirectory), ...((await projectFolders()) ?? [])];
          await prune({ folders, git, now, maxAgeMs: sweepOpts.maxAgeMs, log });
          lastPruneAt = now();
        } catch (e) {
          warn("[worktree-gc] prune failed:", e?.message ?? e);
        }
      }
      return swept;
    } finally {
      running = false;
    }
  };
  const poller = startPoller(run, { intervalMs, label: "worktree-gc", immediate: false });
  const boot = setTimeout(() => void run().catch((e) => warn("[worktree-gc] boot run failed:", e?.message ?? e)), bootDelayMs);
  boot.unref();
  return {
    stop() {
      clearTimeout(boot);
      poller.stop();
    },
    runNow: run,
  };
}
