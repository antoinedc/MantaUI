// What can be done about a failed run that NO tracker launch row stands behind: a task a conversation handed to an agent (`agent_handoff`, `delegate`). Two actions, both the person's own click
// (`work:resume`, `work:run-again`; `failedActions.mjs` guards the item, the standing failure and the project, this file knows the run):
//
//   Resume     the same job, session, worktree and branch, with its progress kept: another ROUND of it, the same thing a follow-up (`delegate_send`, a fix round, an answer to its question) starts
//              (`delegate.continueJob`). The prompt says the run was interrupted and to pick up where it left off. Offered only while that is possible: the run's record is kept, it ended `failed`
//              AFTER it started, its session still exists and so does its working folder. A run that never started has nothing to resume.
//   Run again  a NEW run of the same hand-off: the brief the lead wrote, to the same agent, in the same project, for the same task, on a fresh branch, through the ordinary tracked launch
//              (`requests/delivery.mjs` `redispatch`: a new operation on the same request). Offered only while that brief is kept.
//
// The feed asks `offered(jobId)` for what to draw; the clicks ask again (`resume`, `rerun`), and a refusal is a sentence for the person (`WorkError`).
import { WorkError } from "./statusRpc.mjs";

/** What a resumed run is told (the agent sees it as the follow-up message of its own session). */
export function resumePrompt(job) {
  const why = typeof job?.error === "string" && job.error.trim() && job.error.length <= 200 ? ` (${job.error.trim()})` : "";
  return `Your last run was interrupted before you finished${why}. Pick up where you left off: check your branch's current state (git status, git log, the files you changed and your own notes), then carry on from there. Don't start over and don't redo what is already done. When you finish, report as you normally do.`;
}

/**
 * @param {object} deps
 * @param {(jobId: string) => Promise<object|null>} deps.jobOf  the run's record in the box's job store (strict read: it throws when the store can't be read); null once it is pruned
 * @param {(sessionId: string) => Promise<"found"|"missing"|"unknown">} deps.sessionState  whether the job's opencode session still exists
 * @param {(path: string) => Promise<boolean>|boolean} deps.pathExists  whether the job's working folder is still on disk
 * @param {(id: string, input: object) => Promise<{ ok: boolean, status?: number, error?: string, queued?: boolean }>} deps.continueJob  `delegate.continueJob`
 * @param {(jobId: string) => boolean} deps.canRedispatch  whether the brief the run started from is kept
 * @param {(a: { jobId: string, item: string }) => Promise<{ ok: boolean, error?: string, code?: string, queued?: boolean }>} deps.redispatch  starts that hand-off again
 */
export function createHandedActions({ jobOf, sessionState, pathExists, continueJob, canRedispatch, redispatch, warn = console.warn }) {
  /** `{ job }` when the run can be picked up where it stopped, else `{ why }`: a sentence, and `unreadable` when the cause is a read that failed (not the run). */
  async function inspect(jobId) {
    const job = await jobOf(jobId);
    if (!job) return { why: "That run's record is no longer kept, so it can't be picked up where it stopped" };
    if (job.origin === "observed" || job.completionOwner !== "manta") return { why: "Only a task Manta handed over can be resumed from here" };
    if (job.status !== "failed") return { why: "That run didn't fail, so there is nothing to resume" };
    if (job.launchState === "never_started" || job.endReason === "never-started") return { why: "That run never started, so there is nothing to resume" };
    if (!job.childSessionID) return { why: "That run has no session to pick up" };
    const state = await sessionState(job.childSessionID);
    if (state === "missing") return { why: "Its session is gone, so it can't be picked up where it stopped" };
    if (state !== "found") return { why: "Couldn't check its session. Try again", unreadable: true };
    if (job.worktree && !(await pathExists(job.worktree))) return { why: "Its working folder is gone, so it can't be picked up where it stopped" };
    return { job };
  }
  return {
    /** What the feed draws for this failed run: `{ resume, rerun }`. A read that fails offers less (and says so in the log), never more. */
    async offered(jobId) {
      let resume = false;
      try {
        resume = !!(await inspect(jobId)).job;
      } catch (e) {
        warn("[work] couldn't tell whether a failed run can be resumed:", e?.code ?? e?.message ?? e);
      }
      let rerun = false;
      try {
        rerun = canRedispatch(jobId) === true;
      } catch (e) {
        warn("[work] couldn't tell whether a failed run's brief is kept:", e?.code ?? e?.message ?? e);
      }
      return { resume, rerun };
    },
    /** True when the box can start this run's hand-off again (the brief is kept). */
    canRerun: (jobId) => canRedispatch(jobId) === true,
    /** Picks the failed run up where it stopped. `before` is called right before the launch (it refuses a task that changed meanwhile). `{ queued }`: the box was full and the round waits for a slot. Refused with a sentence. */
    async resume(jobId, { before } = {}) {
      const seen = await inspect(jobId);
      if (!seen.job) throw new WorkError("conflict", seen.why, seen.unreadable ? 503 : 409);
      before?.();
      const res = await continueJob(seen.job.id, { prompt: resumePrompt(seen.job), sessionID: seen.job.parentSessionID, requestedBy: "manta", queueIfFull: true });
      if (!res?.ok) throw new WorkError("conflict", `Couldn't resume it: ${String(res?.error ?? "the box refused")}`, res?.status >= 500 ? 503 : 409);
      return { queued: res.queued === true };
    },
    /** Starts the failed run's hand-off again as a new run, on `item` (`#n`); `before` as for `resume`. `{ queued }`. Refused with a sentence. */
    async rerun({ jobId, item, before }) {
      before?.();
      const res = await redispatch({ jobId, item });
      if (!res?.ok) throw new WorkError("conflict", `Couldn't run it again: ${String(res?.error ?? "the box refused")}`, 409);
      return { queued: res.queued === true };
    },
  };
}
