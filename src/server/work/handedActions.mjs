// What can be done about a failed run that NO tracker launch row stands behind: a task a conversation handed to an agent (`agent_handoff`, `delegate`). Two actions, both the person's own click
// (the box also presses Resume itself, once, on a run cut off by a restart of OpenCode: `resumeAfterRestart`)
// (`work:resume`, `work:run-again`; `failedActions.mjs` guards the item, the standing failure and the project, this file knows the run):
//
//   Resume     the same job, session, worktree and branch, with its progress kept: another ROUND of it, the same thing a follow-up (`delegate_send`, a fix round, an answer to its question) starts
//              (`delegate.continueJob`), tracked on the same request by an attempt of its own. The prompt says the run was interrupted and to pick up where it left off. Possible only while the
//              run's record is kept, it ended `failed` AFTER it started, its session still exists and still works in the job's worktree, and that worktree, when it is there, is still on the job's branch (a missing one is put back by the round).
//              A run that never started has nothing to resume. The worktree is never touched (it may hold uncommitted work): a mismatch is a refusal, never a repair.
//   Run again  a NEW run of the same hand-off: the brief the lead wrote, to the same agent, in the same project, for the same task (by its id), on a fresh branch, through the ordinary tracked launch
//              (`requests/delivery.mjs` `redispatch`: a new operation on the same request). Possible only while that brief is kept.
//
// What the feed DRAWS never costs a read of the job store, the opencode session reader or the disk (spec work-modes-backend A9.3): `offered(jobId)` answers from a verdict kept in memory and from
// the request store's own tables. The verdicts are made apart from any read, by `refresh()` (a poller of the box, over the indexed list of standing failures `candidates()` names); the click asks
// again, live (`resume`, `rerun`), and a refusal is a sentence for the person (`WorkError`).
import { WorkError } from "./statusRpc.mjs";
import { BEFORE_RUNNING_AGAIN } from "../../shared/jobEndFacts.mjs";
import { offBox } from "../../shared/jobPlace.mjs";

/** What a resumed run is told (the agent sees it as the follow-up message of its own session). */
export function resumePrompt(job) {
  const why = typeof job?.error === "string" && job.error.trim() && job.error.length <= 200 ? ` (${job.error.trim()})` : "";
  return `Your last run was interrupted before you finished${why}. Pick up where you left off: check your branch's current state (git status, git log, the files you changed and your own notes), then carry on from there. Don't start over and don't redo what is already done. When you finish, report as you normally do.`;
}

const killedList = (cut) => `These commands of yours were killed before they finished:\n${cut.map((c) => `- ${c}`).join("\n")}`;

/** What an idle session that was waiting on a background command is told after a restart of OpenCode (`killedCommandNotices.mjs`). */
export const killedPrompt = (cut) => `OpenCode restarted and killed commands you had running, so no result will come for them.\n\n${killedList(cut)}\n\n${BEFORE_RUNNING_AGAIN}`;

/**
 * What a run cut off by a restart of OpenCode is told when the box resumes it itself. `cut`: its killed commands (redacted), or null when the
 * history couldn't be read.
 */
export function restartPrompt(cut, sent = null, { onMachine = false } = {}) {
  const commands = cut === null
    ? "The box couldn't read which of your commands were killed: treat any command you ran last as possibly unfinished."
    : cut.length
      ? killedList(cut)
      : "The box found no command of yours that was killed, but it can miss one: check what your last command did before going on.";
  const what = onMachine
    ? "The machine you were working on, or its engine, was lost, so your run was cut off. The box resumes it now, on your branch: don't count on anything you hadn't committed."
    : "OpenCode restarted while you were working, so your run was cut off. The box resumes it now.";
  return `${what}\n\n${commands}\n\n${sent ? `${sent}\n\n` : ""}A process you started may still be running: read its log before you send, publish or deploy anything.\n\n${BEFORE_RUNNING_AGAIN}`;
}

/**
 * @param {object} deps
 * @param {(jobId: string) => Promise<object|null>} deps.jobOf  the run's record in the box's job store (strict read: it throws when the store can't be read); null once it is pruned
 * @param {(sessionId: string) => Promise<{ state: "found"|"missing"|"unknown", directory?: string }>} deps.readSession  the job's opencode session: whether it exists and where it works now
 * @param {(path: string) => Promise<boolean>|boolean} deps.pathExists  whether the job's working folder is still on disk
 * @param {(a: string, b: string) => boolean} deps.samePath  whether two folder names are the same folder (links resolved)
 * @param {(directory: string) => Promise<string|null>} deps.branchOf  the branch checked out in a folder (null: detached or not a repository)
 * @param {(id: string, input: object) => Promise<{ ok: boolean, status?: number, error?: string, queued?: boolean }>} deps.continueJob  `delegate.continueJob`
 * @param {(jobId: string) => boolean} deps.canRedispatch  whether the brief the run started from is kept (the request store's own tables)
 * @param {(a: { jobId: string, item: string }) => Promise<{ ok: boolean, error?: string, code?: string, queued?: boolean }>} deps.redispatch  starts that hand-off again
 * @param {() => Array<{ jobId: string, project: string }>} [deps.candidates]  the standing failures no tracker launched, from the request store's indexes (what `refresh` judges)
 * @param {(projects: string[]) => void} [deps.onChange]  told which projects' verdicts changed (their feed is read again)
 */
export function createHandedActions({ jobOf, readSession, pathExists, samePath, branchOf, continueJob, canRedispatch, redispatch, candidates = () => [], onChange = () => {}, warn = console.warn }) {
  /** jobId → whether Resume was possible when last judged. Absent: not judged yet, so not offered. */
  let verdicts = new Map();

  /** `{ job }` when the run can be picked up where it stopped, else `{ why }`: a sentence, and `unreadable` when the cause is a read that failed (not the run). */
  async function inspect(jobId) {
    const job = await jobOf(jobId);
    if (!job) return { why: "That run's record is no longer kept, so it can't be picked up where it stopped" };
    if (job.origin === "observed" || job.completionOwner !== "manta") return { why: "Only a task Manta handed over can be resumed from here" };
    if (job.status !== "failed") return { why: "That run didn't fail, so there is nothing to resume" };
    if (job.launchState === "never_started" || job.endReason === "never-started") return { why: "That run never started, so there is nothing to resume" };
    if (!job.childSessionID) return { why: "That run has no session to pick up" };
    const session = await readSession(job.childSessionID);
    if (session?.state === "missing") return { why: "Its session is gone, so it can't be picked up where it stopped" };
    if (session?.state !== "found") return { why: "Couldn't check its session. Try again", unreadable: true };
    // where the round would run: the session's own folder. It must be the job's working folder, on the job's branch (a round in a folder another task or the person moved to would edit the wrong code)
    const folder = job.worktree ?? job.executionDirectory ?? job.parentDirectory ?? null;
    // (a folder that is gone is no refusal: the continuation puts it back, or says why it can't)
    const gone = !!job.worktree && !(await pathExists(job.worktree));
    // (a task on a machine has its session there: no folder of this box says anything about it)
    if (!offBox(job) && folder && (typeof session.directory !== "string" || !samePath(session.directory, folder))) return { why: "Its session now works in another folder, so it can't be picked up where it stopped" };
    if (job.worktree && job.branch && !gone) {
      const branch = await branchOf(job.worktree);
      if (branch !== job.branch) return { why: `Its working folder is on ${branch ? `the branch ${branch}` : "no branch"}, not the task's ${job.branch}, so it can't be picked up where it stopped` };
    }
    return { job };
  }
  async function resume(jobId, { before, prompt, boxResume } = {}) {
    const seen = await inspect(jobId);
    if (!seen.job) throw new WorkError("conflict", seen.why, seen.unreadable ? 503 : 409);
    before?.();
    const res = await continueJob(seen.job.id, { prompt: prompt?.(seen.job) ?? resumePrompt(seen.job), sessionID: seen.job.parentSessionID, requestedBy: "manta", queueIfFull: true, ...(boxResume ? { boxResume } : {}) });
    if (!res?.ok) throw new WorkError("conflict", `Couldn't resume it: ${String(res?.error ?? "the box refused")}`, res?.status >= 500 ? 503 : 409);
    return { queued: res.queued === true };
  }

  return {
    /** What the feed draws for this failed run: `{ resume, rerun }`. Memory and the request store only; a run not judged yet offers no Resume. */
    async offered(jobId) {
      let rerun = false;
      try {
        rerun = canRedispatch(jobId) === true;
      } catch (e) {
        warn("[work] couldn't tell whether a failed run's brief is kept:", e?.code ?? e?.message ?? e);
      }
      return { resume: verdicts.get(jobId) === true, rerun };
    },
    /**
     * Judges every standing failure no tracker launched (the reads the feed must not make): can its job be picked up? Run by a poller, off every screen read. A failed read is a "no" for that run and a
     * log line; the projects whose verdicts changed are told to `onChange`, which moves their version so the feed draws the new buttons.
     */
    async refresh() {
      const next = new Map(), changed = new Set();
      for (const { jobId, project } of candidates()) {
        let verdict = false;
        try {
          verdict = !!(await inspect(jobId)).job;
        } catch (e) {
          warn("[work] couldn't tell whether a failed run can be resumed:", e?.code ?? e?.message ?? e);
        }
        next.set(jobId, verdict);
        if ((verdicts.get(jobId) === true) !== verdict) changed.add(project);
      }
      verdicts = next; // (a run that is no longer a standing failure leaves the map; the write that ended its failure already moved its project's version)
      if (changed.size) onChange([...changed]);
    },
    /** True when the box can start this run's hand-off again (the brief is kept). */
    canRerun: (jobId) => canRedispatch(jobId) === true,
    /** Picks the failed run up where it stopped. `before` is called right before the launch (it refuses a task that changed meanwhile). `{ queued }`. Refused with a sentence. */
    resume,
    /** The box's own Resume of a run cut off by a restart of OpenCode (`delegate.mjs`): the same, told which commands were killed. */
    resumeAfterRestart: (jobId, cut, sent) => resume(jobId, { prompt: (job) => restartPrompt(cut, sent, { onMachine: offBox(job) }), boxResume: true }),
    /** Starts the failed run's hand-off again as a new run, for the task `item` (its id); `before` as for `resume`. `{ queued }`. Refused with a sentence. */
    async rerun({ jobId, item, before }) {
      before?.();
      const res = await redispatch({ jobId, item });
      if (!res?.ok) throw new WorkError("conflict", `Couldn't run it again: ${String(res?.error ?? "the box refused")}`, 409);
      return { queued: res.queued === true };
    },
  };
}
