// How long the box keeps the records of finished background tasks (delegate.mjs applyRetention), and so how far back they can vouch for anything.
// One place, because two readers depend on the same numbers: the sweep that prunes, and the check-up, which must not read "no task record" as "no task".

/** A finished task's record is dropped this long after it finished. */
export const TERMINAL_RETENTION_MS = 7 * 24 * 60 * 60_000;
/** … and the oldest finished records are dropped beyond this many (superseded rounds and records that can't be pruned do not count). */
export const MAX_TERMINAL_JOBS = 50;

const isFinished = (j) => j?.status === "done" || j?.status === "failed" || j?.status === "stopped";

// Its window / worktree was kept, or it ended with a worktree and no cleanup outcome (the server stopped before the cleanup ran).
const uncleaned = (j) => j.cleanedUp === false || (j.cleanedUp == null && !!j.worktree && isFinished(j));

/** A record retention never drops: it is not cleaned up yet, or its result still has to reach its parent. */
export const keptRecord = (j) => (uncleaned(j) && !j.supersededBy) || j.completionDelivery === "pending" || j.completionDelivery === "deferred";

/**
 * The moment from which the task records in `jobs` are COMPLETE: a task that began at or after it, in a conversation that existed then, is still in
 * the store; one that began before it may have been pruned. That is a week back, or, when the cap on kept records is reached, the finish time of
 * the oldest record kept (everything cut had finished no later than it).
 */
export function jobEvidenceStart(jobs, nowMs) {
  let start = nowMs - TERMINAL_RETENTION_MS;
  const finished = (Array.isArray(jobs) ? jobs : []).filter((j) => isFinished(j) && !j.supersededBy && !keptRecord(j) && Number.isFinite(j.finishedAt));
  if (finished.length >= MAX_TERMINAL_JOBS) start = Math.max(start, Math.min(...finished.map((j) => j.finishedAt)));
  return start;
}
