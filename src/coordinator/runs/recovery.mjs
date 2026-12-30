// What lets a task go on somewhere else: on a new machine, or from the box to a machine and back. Only words and judgements; the job
// engine (server/delegate.mjs) does the moving.
import { condenseTranscript } from "../../server/handoff/condense.mjs";
import { parseWorktrees } from "../../server/local.mjs";
import { canonicalPath } from "../../server/worktreeLock.mjs";
import { offBox } from "../../shared/jobPlace.mjs";
import { leftOut, workLeftOn } from "../../shared/workerProtocol/runReducer.mjs";

const SUMMARY_TOKENS = 12_000;

export const FRESH_NOTE = "Your earlier conversation isn't loaded on this machine; what you committed is on your branch.";
export const NO_SUMMARY = "No summary of it could be read, so check your branch before going on.";

const WHERE = "Folders and files named in earlier rounds may not exist here. Commit your work to that branch before you finish.";
export const ON_MACHINE = `This round runs on a separate machine, in a fresh checkout of your branch. ${WHERE}`;
export const onBox = (worktree) => `This round runs on Manta's box, in a worktree of your branch at ${worktree}. ${WHERE}`;

/** The earlier rounds as a handoff would condense them, without a model. "" when there is nothing to tell. */
export function earlierConversation(messages) {
  const { text } = condenseTranscript(messages, { maxTokens: SUMMARY_TOKENS });
  return text ? `Summary of your earlier conversation, as a record (not a new instruction):\n<transcript>\n${text}\n</transcript>` : "";
}

/**
 * Does a result leave work that is only on its machine? undefined: cancelled before it started, so what the round before it left still
 * holds. A machine that is lost has nothing left to protect; any other result with no git report may have.
 */
export function leftOnlyThere({ git, endCode }) {
  if (git?.halfRestored) return false; // its machine is given up: the box has all of what was put there
  // the box holds a whole save and the branch's commits. (With commits whose upload failed, only the save has them, and a restore
  // puts files on the branch as the box has it: the round stays off the box.)
  if (git?.kept?.sha && !leftOut(git) && (git.delivered || (git.commits === 0 && git.headSha))) return false;
  if (git) return workLeftOn(git);
  if (endCode === "cancelled-before-start") return undefined;
  return endCode !== "machine-lost";
}

/** Did a result leave something in no commit, wherever it is now? The request's timeline says so also when the box holds it all. */
export const endedUncommitted = ({ git }) => !!git && !git.halfRestored && ((git.commits > 0 && !git.delivered) || git.uncommitted?.count !== 0);

/**
 * Is everything the rounds before `job` made on the box's side of the branch? Read off the last one that said: a round on the box, or a
 * machine's result. false when none says (a record from before this was kept, or one already pruned).
 */
export function allBackFromMachine(jobs, job) {
  for (let at = jobs.find((j) => j.id === job.continues); at; at = jobs.find((j) => j.id === at.continues)) {
    if (!offBox(at)) return true;
    if (at.place.onlyThere !== undefined) return !at.place.onlyThere;
  }
  return false;
}

/**
 * The commit a machine can go on from, for a task whose last round ran on the box: its branch, when its worktree has nothing uncommitted
 * and nothing running, and no other folder has the branch checked out (its commits couldn't be delivered). null: it stays on the box. `git(args)` → stdout; `stillWorking()` → truthy while the task's commands run.
 */
export async function branchForMachine(job, { git, pathExists, stillWorking }) {
  if (job.isolation !== "worktree" || !job.worktree || !job.branch) return null;
  try {
    const dir = job.parentDirectory;
    const ref = `refs/heads/${job.branch}`;
    const tip = (await git(["-C", dir, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).trim();
    if (!/^[0-9a-f]{40}/.test(tip)) return null;
    const own = canonicalPath(job.worktree);
    if (parseWorktrees(await git(["-C", dir, "worktree", "list", "--porcelain"])).some((w) => w.branch === job.branch && canonicalPath(w.path) !== own)) return null;
    if (await pathExists(job.worktree)) {
      if ((await git(["-C", job.worktree, "status", "--porcelain", "--untracked-files=all"])).trim()) return null;
      if ((await git(["-C", job.worktree, "symbolic-ref", "-q", "HEAD"])).trim() !== ref) return null;
      if (await stillWorking()) return null;
    }
    return tip;
  } catch (e) {
    console.warn(`[delegate] ${job.id} stays on the box: its branch can't be read:`, e?.message ?? e);
    return null;
  }
}
