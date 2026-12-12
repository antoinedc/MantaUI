// openDecision.mjs — THE one rule for "a finished task is waiting on the user for a decision". Needs you (agents.mjs) and the topics' status
// (topics/core.mjs) both ask it, so a task can never wait in one place and not in the other.

/** The questions a task ended on (the stored decision), or `[]`: only these are something for the user to decide. */
export const decisionQuestionsOf = (job) =>
  Array.isArray(job?.decision?.questions) ? job.decision.questions.filter((q) => q && typeof q.question === "string" && q.question.trim() !== "") : [];

/** A finished agent task: a specialist's round that ended `done`. */
export const isFinishedTask = (job) => job?.specialist === true && job?.status === "done";

/**
 * Is this finished task a real, open decision for the user? It ended "needs a decision" WITH the question it put (a task that only
 * reported "blocked" — a refused action, a verdict its parent already received — asks nothing), it was not marked Done (`reviewed`), and no
 * later round superseded it: the latest round speaks for the task, and a superseded one was handled by whoever continued it (its successor's
 * record may even be pruned, so a newest-round pick alone can't be trusted to drop it).
 * @param {object} job
 * @param {{ has: (id: string) => boolean }} reviewed  the ids the user marked Done in Needs you
 */
export const isOpenDecision = (job, reviewed) =>
  isFinishedTask(job) && !reviewed.has(job.id) && !job.supersededBy && job.endedBlocked === true && decisionQuestionsOf(job).length > 0;
