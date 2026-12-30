// worktreeGc.mjs — gives back the disk of finished background jobs' git worktrees (tracker item #69).
//
// WHY. A job's worktree is removed when the job ends, EXCEPT a dirty one: uncommitted work is not disposable, so its worktree, its window and
// its record are kept (delegate.mjs cleanupTerminalJob; the record says `cleanedUp: false`, and retention never prunes such a record). Nothing
// ever came back for them, and nothing pruned the git metadata of worktree folders deleted by other means: sibling worktrees of a few projects
// held ~13 GB and grew by more than 1 GB a week on a nearly full disk.
//
// WHICH WORKTREES. Only the ones a job record names, when the job is not cleaned up (kept, or it ended with no cleanup outcome: the server
// stopped first). The age is `finishedAt`, written by the engine when the job reached done / failed / stopped: not a file time, which a
// `git checkout` or a copy moves. A record that is still unfinished, was superseded by a later round, has its result still to be delivered, or
// whose worktree a newer record also uses, keeps its worktree. A session Manta only observes (`origin: "observed"`) never loses one: its
// worktree may be a checkout somebody works in. A worktree with no record is never touched: nothing says it is a job's.
//
// TWO AGES. After 24 hours (the safe pass) only a clean, unlocked worktree goes, and one that isn't is left whole, window included. After 14
// days one with uncommitted changes, or a HEAD that no branch, remote branch or tag holds, goes too, AFTER its state is saved on
// `refs/manta/kept/<task id>` (keptWork.mjs; the task's end does the same at once). What can't be saved whole, or has a person's window on it,
// stays. The weekly prune drops states saved more than 30 days ago.
//
// WHAT IT DOES TO ONE. Under the engine's lock for that job's session (`reclaimStaleWorktree`, delegate.mjs) it closes the job's own window
// (only one stamped as the job's: a window a person opened stays), checks that nothing live holds the folder, removes the worktree with
// `git worktree remove` and marks the record `cleanedUp: true`, so retention prunes it next; when it keeps one, the reason goes on the record.
// The BRANCH is never touched: every commit survives. A worktree folder that is missing is only treated as already removed when its parent
// folder exists; a missing parent too is a data volume that did not mount, so the record stays (`parent-missing`) and the next run looks
// again. Nor is one missing directly in MANTA_WORKTREE_ROOT (`missing-under-root`, tracker #231): when that volume did not mount, the root can
// still be there (the mount point itself, or recreated by a new job's `git worktree add`), so the folder's absence says nothing. Unless git no longer lists it (tracker
// #237): an unmounted worktree stays listed, so that one was removed and only its record is marked. Listed, or the repository can't be asked: kept.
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
// A FOLDER WHOSE RECORD IS GONE. A task's worktree carries the task's id in its git admin folder (`markTaskWorktree`). One that no record
// names any more, a day after it was marked, is removed under the same rules, never with `--force`. A folder without the mark is never touched.
//
// BOUNDS. Per run: a time limit; git runs as child processes, so the server's main thread is never held. What a run
// does not finish is done by the next one. ONE LOG LINE per run. No setting, no UI.

import { lstat, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { parseWorktrees, worktreeRootFromEnv, WORKTREE_REMOVE_TIMEOUT_MS } from "./local.mjs";
import { headIsReferenced } from "./gitState.mjs";
import { requestCheckoutDirs, scratchDir } from "./dataVolume.mjs";
import { canonicalPath, parseWorktreeLocks, readTaskMark } from "./worktreeLock.mjs";
import { rootJobOf } from "./delegate.mjs";
import { isWorktreeDirtyError } from "../shared/worktree.mjs";
import { scanHeldPaths } from "./tempFolderGc.mjs";
import { startPoller } from "./startPoller.mjs";
import { createKeptWork } from "./keptWork.mjs";

export const WORKTREE_GC_MAX_AGE_MS = 14 * 24 * 3600 * 1000;
/** A clean worktree goes this long after its task ended: sessions get follow-ups minutes to hours after that. */
export const WORKTREE_GC_SAFE_AGE_MS = 24 * 3600 * 1000;
export const WORKTREE_GC_INTERVAL_MS = 60 * 60 * 1000;
export const WORKTREE_GC_BOOT_DELAY_MS = 2 * 60 * 1000;
export const WORKTREE_GC_PRUNE_INTERVAL_MS = 7 * 24 * 3600 * 1000;
export const WORKTREE_GC_MAX_RUN_MS = 10 * 60 * 1000;
/** A run that could not read what it needs is tried again after this long (OpenCode slow to answer is the usual cause). */
export const WORKTREE_GC_RETRY_MS = 5 * 60 * 1000;
/** Removing a big tree (node_modules) is slow: git gets this long for one. */
export const WORKTREE_GC_REMOVE_TIMEOUT_MS = WORKTREE_REMOVE_TIMEOUT_MS;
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
 * True only when the repository that made the job's worktree answers and no longer lists it. False when git lists it, or when `parentDirectory`
 * is not a repository whose name the worktree carries (another repository's list says nothing). Rejects when git can't be asked.
 */
async function gitForgot(git, { parentDirectory, worktree }) {
  if (!parentDirectory) return false;
  const top = (await git(["-C", parentDirectory, "rev-parse", "--show-toplevel"])).stdout.trim();
  if (!basename(worktree).startsWith(`${basename(top)}-`)) return false;
  const list = parseWorktrees((await git(["-C", parentDirectory, "worktree", "list", "--porcelain"])).stdout);
  const path = canonicalPath(worktree); // git names real paths; the record may go through a symlinked root
  return list.every((w) => canonicalPath(w.path) !== path);
}

/**
 * The job records whose worktree may go: finished more than `maxAgeMs` ago, not cleaned up (kept, or no outcome), not superseded, not observed-only, result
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
    if (!old(j) || j.cleanedUp === true || j.supersededBy || j.origin === "observed") continue;
    if (j.completionDelivery === "pending" || j.completionDelivery === "deferred") continue;
    if (typeof j.worktree !== "string" || !isAbsolute(j.worktree)) continue;
    if (neededFolders.has(j.worktree) || neededSessions.has(j.childSessionID) || seen.has(j.worktree)) continue;
    seen.add(j.worktree);
    out.push(j);
  }
  return out.sort((a, b) => a.finishedAt - b.finishedAt);
}

const SCRATCH_KEEP_MS = 24 * 60 * 60_000;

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
  safeAgeMs = WORKTREE_GC_SAFE_AGE_MS,
  maxRunMs = WORKTREE_GC_MAX_RUN_MS,
  loadJobsStrict,
  held = scanHeldPaths,
  keptWork = createKeptWork({ git }),
  home = homedir(),
  tmp = tmpdir(),
  fs = {},
  env = process.env,
  log = (l) => console.log(l),
} = {}) {
  const f = { lstat, realpath, stat, rm, ...fs };
  const startedAt = now();
  const deadline = startedAt + maxRunMs;
  const res = { skippedRun: null, removed: 0, removedDirty: 0, removedSafe: 0, skipped: {}, considered: 0, line: "" };
  const skip = (reason) => void (res.skipped[reason] = (res.skipped[reason] ?? 0) + 1);
  const notCleaned = new Map(); // job id → the reason its record gives for keeping the worktree (null: no cleanup outcome)
  let firstError = null;

  const finish = () => {
    const parts = Object.entries(res.skipped).map(([k, v]) => `${k}=${v}`);
    const skippedTotal = Object.values(res.skipped).reduce((a, b) => a + b, 0);
    const byReason = {};
    let noOutcome = 0;
    for (const reason of notCleaned.values()) {
      if (reason === null) noOutcome++;
      else byReason[reason] = (byReason[reason] ?? 0) + 1;
    }
    const keptParts = Object.entries(byReason).map(([k, v]) => `${k}=${v}`);
    const keptTotal = Object.values(byReason).reduce((a, b) => a + b, 0);
    const records = `${res.removedSafe} removed by the safe pass, kept ${keptTotal}${keptParts.length ? ` (${keptParts.join(", ")})` : ""}, ${noOutcome} with no cleanup outcome`;
    const body = res.skippedRun
      ? `run skipped: ${res.skippedRun}`
      : `removed ${res.removed} worktrees (${res.removedDirty} with uncommitted changes), skipped ${skippedTotal}${parts.length ? ` (${parts.join(", ")})` : ""}, ${res.considered} older than ${dayCount(maxAgeMs)} days, ${records}`;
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
    const jobs = (await loadJobs()) ?? [];
    for (const j of jobs) {
      if (!isTerminal(j) || !j.worktree || j.supersededBy || j.cleanedUp === true) continue;
      notCleaned.set(j.id, j.cleanedUp === false ? (j.cleanupReason ?? "kept") : (j.cleanupReason ?? null));
    }
    // Every record old enough for the safe pass; those past `maxAgeMs` are among them.
    candidates = staleWorktreeJobs(jobs, startedAt, safeAgeMs);
    res.considered = staleWorktreeJobs(jobs, startedAt, maxAgeMs).length;
  } catch (e) {
    res.skippedRun = `could not read the job records (${e?.message ?? e})`;
    return finish();
  }
  if (candidates.length === 0 && !loadJobsStrict) return finish();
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

  // The checks and the removal of one folder. `job`: its record (null for a folder whose record is gone).
  function stepsFor(worktree, ctx, job) {
    // Everything that can be decided before the window is closed.
    const guard = async () => {
      let st;
      try {
        st = await f.lstat(worktree);
      } catch (e) {
        if (!isGone(e)) throw e;
        // A missing folder is only "already removed" when its parent folder exists. A missing parent is a data volume that did not mount: the
        // worktree is still on it, and marking the record cleaned would let retention delete the only record of it (tracker #117).
        try {
          await f.stat(dirname(worktree));
        } catch (pe) {
          if (isGone(pe)) return "parent-missing";
          throw pe;
        }
        if (worktreeRoot && (await realOf(dirname(worktree))) === worktreeRoot) {
          let forgot = false;
          try {
            forgot = await gitForgot(git, job);
          } catch (ge) {
            firstError ??= `${worktree}: ${ge?.message ?? ge}`;
          }
          if (!forgot) return "missing-under-root";
        }
        ctx.gone = true;
        return null;
      }
      if (!st.isDirectory()) return "not-a-folder"; // (lstat: a symlink is never a directory)
      ctx.real = await f.realpath(worktree);
      if (protectedPaths.some((p) => isAtOrInside(p, ctx.real))) return "protected";
      if (area.some((a) => isAtOrInside(a, ctx.real))) return "active-area";
      let list;
      let listed;
      try {
        listed = (await git(["-C", ctx.real, "worktree", "list", "--porcelain"])).stdout ?? "";
        list = parseWorktrees(listed);
      } catch {
        return "not-a-worktree";
      }
      const main = list[0]?.path;
      if (!main || list.slice(1).every((w) => w.path !== ctx.real)) return "not-a-worktree";
      const parent = dirname(ctx.real);
      if ((parent !== dirname(main) && parent !== worktreeRoot) || !basename(ctx.real).startsWith(`${basename(main)}-`)) return "outside-root";
      ctx.main = main;
      const referenced = await headIsReferenced((a) => git(["-C", ctx.real, ...a]));
      if (!referenced && !ctx.force) return "unreferenced-commits";
      if (ctx.force) {
        const status = await git(["--no-optional-locks", "-C", ctx.real, "status", "--porcelain", "--untracked-files=normal"]);
        ctx.unsaved = !referenced || !!String(status.stdout ?? "").trim();
        if (ctx.unsaved) return await keptWork.blocker(ctx.real);
      } else {
        if (parseWorktreeLocks(listed).has(canonicalPath(ctx.real))) return "locked";
        const status = await git(["--no-optional-locks", "-C", ctx.real, "status", "--porcelain", "--untracked-files=normal"]);
        if (String(status.stdout ?? "").trim()) return "dirty";
      }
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
      if (!ctx.unsaved) {
        try {
          return await rm(false).then(() => null);
        } catch (e) {
          if (!ctx.force || !isWorktreeDirtyError(e?.message)) throw e;
        }
      }
      // uncommitted work goes on the task's reference before the folder does; what can't be saved keeps the folder
      const why = await keptWork.save({ worktree: ctx.real, taskId: rootJobOf(job), savedAt: now() });
      if (why) return why;
      ctx.dirty = true;
      await rm(true);
      return null;
    };

    return { guard, afterClose, remove, needsSave: () => ctx.unsaved };
  }

  for (const job of candidates) {
    if (now() > deadline) {
      skip("budget");
      continue;
    }
    // `force`: past `maxAgeMs`, uncommitted changes go too. Before that only a clean worktree is removed, and nothing is touched otherwise.
    const ctx = { real: null, main: null, gone: false, dirty: false, force: false };
    const { guard, afterClose, remove, needsSave } = stepsFor(job.worktree, ctx, job);

    try {
      const r = await engine.reclaimStaleWorktree(job.id, {
        isStale: (live, j) => {
          ctx.force = staleWorktreeJobs(live, now(), maxAgeMs).some((s) => s.id === j.id);
          return staleWorktreeJobs(live, now(), safeAgeMs).some((s) => s.id === j.id);
        },
        guard,
        afterClose,
        remove,
        needsSave,
      });
      if (r?.reclaimed) {
        res.removed++;
        if (ctx.dirty) res.removedDirty++;
        if (!ctx.force) res.removedSafe++;
        notCleaned.delete(job.id);
      } else {
        const reason = r?.reason ?? "error";
        skip(reason);
        if (reason !== "changed") notCleaned.set(job.id, reason);
      }
    } catch (e) {
      skip("error");
      notCleaned.set(job.id, "remove-failed");
      firstError ??= `${job.worktree}: ${e?.message ?? e}`;
    }
  }
  if (loadJobsStrict) {
    for (const folder of requestCheckoutDirs(env)) await sweepRequestCheckouts(folder);
    await sweepOrphans();
  }
  await sweepScratch();
  return finish();

  /** What a preparation that was cut off (a stopped server) left in the data volume's scratch folder. None runs for a day. */
  async function sweepScratch() {
    const folder = scratchDir(env);
    if (!folder) return;
    try {
      for (const name of await readdir(folder)) {
        const path = join(folder, name);
        if (now() - (await f.lstat(path)).mtimeMs > SCRATCH_KEEP_MS) await f.rm(path, { recursive: true, force: true });
      }
    } catch (e) {
      if (!isGone(e)) firstError ??= `could not clear ${folder} (${e?.message ?? e})`;
    }
  }

  /** Temporary checkouts of tasks that are over (delegate.mjs `evidenceDirectory`). An unreadable store removes nothing. */
  async function sweepRequestCheckouts(folder) {
    let names;
    try {
      names = await readdir(folder);
    } catch (e) {
      if (!isGone(e)) firstError ??= `could not list the request checkouts (${e?.message ?? e})`;
      return;
    }
    for (const name of names) {
      if (now() > deadline) return void skip("budget");
      const directory = join(folder, name);
      try {
        await engine.withRequestCheckout(name, async () => {
          const records = (await loadJobsStrict()) ?? [];
          // (a later round of the task uses the same folder; a queued, paused or placing record is not over either)
          if (records.some((j) => (j.id === name || j.rootJobId === name) && !isTerminal(j))) return skip("active");
          if (!(await f.lstat(directory)).isDirectory()) return skip("not-a-folder");
          const real = await f.realpath(directory);
          if (area.some((a) => isAtOrInside(a, real))) return skip("active-area");
          const inCheckout = (args) => git(["-C", real, ...args]);
          let list;
          try {
            list = parseWorktrees((await inCheckout(["worktree", "list", "--porcelain"])).stdout ?? "");
          } catch {
            return skip("not-a-worktree");
          }
          if (list.slice(1).every((w) => w.path !== real)) return skip("not-a-worktree");
          if (!(await headIsReferenced(inCheckout))) return skip("unreferenced-commits");
          if (String((await inCheckout(["--no-optional-locks", "status", "--porcelain", "--untracked-files=normal"])).stdout ?? "").trim()) return skip("dirty");
          const h = await held();
          if (!h?.supported) return skip("no-proc");
          for (const p of h.paths) if (isAtOrInside(p, real)) return skip("in-use");
          // (no --force: git itself refuses a locked checkout or one changed since)
          await git(["-C", list[0].path, "worktree", "remove", real], { timeoutMs: WORKTREE_GC_REMOVE_TIMEOUT_MS });
          res.removed++;
        });
      } catch (e) {
        if (isGone(e)) continue;
        skip("error");
        firstError ??= `${directory}: ${e?.message ?? e}`;
      }
    }
  }

  /** Marked worktrees no record names any more. An unreadable store removes nothing. */
  async function sweepOrphans() {
    let records;
    try {
      records = (await loadJobsStrict()) ?? [];
    } catch (e) {
      firstError ??= `could not read the job records (${e?.message ?? e})`;
      return;
    }
    const ids = new Set(records.flatMap((j) => [j.id, j.rootJobId]));
    const named = new Set(records.filter((j) => j.worktree).map((j) => canonicalPath(j.worktree)));
    const seen = new Set();
    for (const dir of new Set([...records.map((j) => j.parentDirectory), ...projects])) {
      if (typeof dir !== "string" || !isAbsolute(dir)) continue;
      let list;
      try {
        list = parseWorktrees((await git(["-C", dir, "worktree", "list", "--porcelain"])).stdout ?? "");
      } catch {
        continue; // a folder that is gone, or is not in a repository
      }
      for (const { path } of list.slice(1)) {
        if (seen.has(path) || named.has(canonicalPath(path))) continue;
        seen.add(path);
        if (now() > deadline) return void skip("budget");
        try {
          await f.stat(path);
          const mark = await readTaskMark(path);
          if (!mark || ids.has(mark.jobId) || startedAt - mark.at < safeAgeMs) continue;
          const steps = stepsFor(path, { real: null, main: null, gone: false, dirty: false, force: false }, null);
          const reason = (await steps.guard()) ?? (await steps.afterClose());
          if (reason) {
            skip(reason);
            continue;
          }
          await steps.remove();
          res.removed++;
        } catch (e) {
          if (isGone(e)) continue;
          skip("error");
          firstError ??= `${path}: ${e?.message ?? e}`;
        }
      }
    }
  }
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
  keptWork = createKeptWork({ git }),
  env = process.env,
  log = (l) => console.log(l),
} = {}) {
  const startedAt = now();
  const res = { pruned: 0, failed: 0, skipped: 0, expired: 0, line: "" };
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
      res.expired += await keptWork.expire(gitDir, now()); // work saved over 30 days ago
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
  res.line = `[worktree-gc] prune: ${res.pruned} repositories pruned, ${res.failed} failed, ${res.skipped - skippedUnderRoot} skipped (parent folder missing)${skippedUnderRoot ? `, ${skippedUnderRoot} skipped (missing under MANTA_WORKTREE_ROOT)` : ""}${res.expired ? `, ${res.expired} saved states older than 30 days dropped` : ""}, ${now() - startedAt} ms${firstError ? ` [first error: ${firstError}]` : ""}`;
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
  retryMs = WORKTREE_GC_RETRY_MS,
  ...sweepOpts
} = {}) {
  for (const [name, v] of Object.entries({ engine, loadJobs, activeAreas, projectFolders, git })) {
    if (!v) throw new Error(`startWorktreeGc: ${name} is required`);
  }
  let running = false;
  let lastPruneAt = null;
  let retry = null;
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
      if (swept.skippedRun && retry === null) {
        retry = setTimeout(() => {
          retry = null;
          void run().catch((e) => warn("[worktree-gc] retry failed:", e?.message ?? e));
        }, retryMs);
        retry.unref();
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
      clearTimeout(retry);
      poller.stop();
    },
    runNow: run,
  };
}
