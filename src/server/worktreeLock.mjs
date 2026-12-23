// The git lock a running background job's worktree carries.
//
// "This worktree belongs to a running job" used to exist only in Manta's job registry, so any remover that did not read the
// registry (a cleanup an agent improvised, a script, a person) could delete a live job's working directory (2026-12-16: a chat
// cleanup ran `git worktree remove --force` over the worktree of a job that had started minutes before). The fact now sits on
// the worktree itself, in git's own worktree lock: while a run is in progress the worktree is locked with a reason that names the
// job, so a single `--force` is refused ("cannot remove a locked working tree"), `git worktree prune` keeps the registration of
// one whose directory was removed, and the retention sweep (which skips locked worktrees) leaves it alone.
//
// Only locks WITH Manta's reason are ever lifted by Manta; a lock with any other reason is somebody else's and is never touched.
// Everything here takes the git runner as an argument (`git(args) → Promise<{ stdout }>`), so tests run against real git or a fake.
import { realpathSync } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

/** The reason Manta locks a job's worktree with. `jobLockJobId` reads the job id back out of it. */
export const jobLockReason = (jobId) => `manta job ${jobId} running`;

const MANTA_REASON = /^manta job (\S+) running$/;

/** The job id a Manta lock reason names, or null when the reason is not Manta's (another tool's, a person's, or none). */
export function jobLockJobId(reason) {
  const m = MANTA_REASON.exec(typeof reason === "string" ? reason : "");
  return m ? m[1] : null;
}

// A path in the form git prints it: symlinks resolved. A path that no longer exists resolves its nearest existing parent.
export function canonicalPath(p) {
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    const parent = dirname(abs);
    return parent === abs ? abs : join(canonicalPath(parent), basename(abs));
  }
}

/**
 * The locked worktrees in `git worktree list --porcelain` output: canonical path → reason ("" for a lock without one).
 * An unlocked worktree is not in the map.
 */
export function parseWorktreeLocks(porcelain) {
  const locks = new Map();
  for (const block of String(porcelain ?? "").split(/\n\n+/)) {
    let path = "";
    let reason = null;
    for (const line of block.split("\n")) {
      if (line.startsWith("worktree ")) path = line.slice("worktree ".length);
      else if (line === "locked") reason = "";
      else if (line.startsWith("locked ")) reason = line.slice("locked ".length);
    }
    if (path && reason !== null) locks.set(canonicalPath(path), reason);
  }
  return locks;
}

/**
 * Why `worktree` is locked: the reason text ("" when locked without one), or null when it is not locked or not registered.
 * `repoDir` is any directory of the repository (the worktree's own directory may be gone). A git failure rejects: it is not an answer.
 */
export async function lockReasonOf(git, repoDir, worktree) {
  const { stdout } = await git(["-C", repoDir, "worktree", "list", "--porcelain"]);
  const reason = parseWorktreeLocks(stdout).get(canonicalPath(worktree));
  return reason === undefined ? null : reason;
}

/**
 * Lock `worktree` for the job. Idempotent: `"locked"` (done now), `"held"` (already locked by Manta, for this job or an earlier run of
 * it), `"foreign"` (locked by someone else: left as it is). A git failure rejects.
 */
export async function lockJobWorktree(git, repoDir, worktree, jobId) {
  const current = await lockReasonOf(git, repoDir, worktree);
  if (current !== null) return jobLockJobId(current) !== null ? "held" : "foreign";
  await git(["-C", repoDir, "worktree", "lock", "--reason", jobLockReason(jobId), worktree]);
  return "locked";
}

/**
 * Lift Manta's lock on `worktree`, whichever job it names; any other lock is left alone. `true` when a lock was lifted.
 * A git failure rejects.
 */
// The task a worktree was made for, with the folder and branch it was made as, written in the worktree's own git admin folder (git removes it with the worktree). It outlives the job
// record: the hourly sweep removes a marked folder whose record is gone, and never touches one without the mark (worktreeGc.mjs).
const TASK_MARK = "manta-task";
// (a linked worktree's `.git` is a file naming its admin folder: read it, no git process needed)
async function adminDirOf(worktree) {
  const dir = /^gitdir: (.+)$/m.exec(await readFile(join(worktree, ".git"), "utf8"))?.[1];
  if (!dir) throw new Error(`${worktree} is not a linked worktree`);
  return resolve(worktree, dir.trim());
}

/** The branch checked out there (its admin folder's HEAD), or null when detached. */
const branchIn = async (admin) => /^ref: refs\/heads\/(.+)$/m.exec(await readFile(join(admin, "HEAD"), "utf8"))?.[1] ?? null;

export async function markTaskWorktree(worktree, jobId) {
  const admin = await adminDirOf(worktree);
  await writeFile(join(admin, TASK_MARK), `${JSON.stringify({ jobId, path: canonicalPath(worktree), branch: await branchIn(admin) })}\n`);
}

/**
 * `{ jobId, at }` (`at`: when it was marked, ms) of a worktree that is still the folder, on the branch, the task had; null for one with no mark,
 * or one since moved, copied or switched: that is somebody's own. A read failure rejects.
 */
export async function readTaskMark(worktree) {
  const admin = await adminDirOf(worktree);
  const path = join(admin, TASK_MARK);
  let mark;
  let st;
  try {
    [mark, st] = await Promise.all([readFile(path, "utf8").then(JSON.parse), stat(path)]);
  } catch (e) {
    if (e?.code === "ENOENT" || e instanceof SyntaxError) return null;
    throw e;
  }
  if (!mark?.jobId || !mark.branch || mark.path !== canonicalPath(worktree) || mark.branch !== (await branchIn(admin))) return null;
  return { jobId: mark.jobId, at: st.mtimeMs };
}

export async function unlockMantaWorktree(git, repoDir, worktree) {
  const current = await lockReasonOf(git, repoDir, worktree);
  if (current === null || jobLockJobId(current) === null) return false;
  await git(["-C", repoDir, "worktree", "unlock", worktree]);
  return true;
}
