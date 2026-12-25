// The keys of the context text (spec §2.8, §5.2) and the small helpers every raise site and settle site shares (work modes W5b).
//   a:<artifactId>                 an artifact recorded for the person
//   q:item:<itemId>:<holdSeq>      a tracker hold that is the user's (the wait's `holdSeq`)
//   q:task:<questionId>            a question a background task asked (taskQuestions)
//   q:chat:<questionId>            a question a chat, an agent's conversation or a subagent asked (taskQuestions); also a form nobody captured (the form's id)
//   q:review:<jobId>               a finished task that ended on a decision for the user
//   q:failure:<questionId>         the question of failed work being recovered; worded from its records at each read (recovery/context.mjs), never written
import { isOpenDecision } from "../openDecision.mjs";
import { raiseContext, settleContext } from "./contextText.mjs";

/**
 * A task's or chat's question is first due this long after it was asked. Measured on this box (Dec 2026): 21 to 44 such questions a day, answered after
 * about 10 minutes (median), 13 of them settled by Manta; written at once, nearly all would be written before they are answered and eat the 60 calls a day.
 * A question answered or settled inside the delay is settled before it is due and never costs a call. (Tracker holds wait for the settle check instead.)
 */
export const QUESTION_DELAY_MS = 10 * 60_000;

export const artifactKey = (artifactId) => `a:${artifactId}`;
export const holdKey = (itemId, holdSeq) => `q:item:${itemId}:${holdSeq}`;
export const taskQuestionKey = (questionId) => `q:task:${questionId}`;
export const chatQuestionKey = (questionId) => `q:chat:${questionId}`;
export const reviewKey = (jobId) => `q:review:${jobId}`;
export const FAILURE_PREFIX = "q:failure:";
export const failureKey = (questionId) => `${FAILURE_PREFIX}${questionId}`;
/** A stored question (`taskQuestions` record): a job's is a task question, any other session's a chat question. */
export const questionKey = (q) => (q?.rootJobId ? taskQuestionKey(q.id) : chatQuestionKey(q.id));

const NOT_REVIEWED = { has: () => false };

/** Every hold key of one item, as a key range (`key >= from AND key < to`): the primary key's index answers it. `;` is the character after `:`. */
const holdRange = (itemId) => [`q:item:${itemId}:`, `q:item:${itemId};`];

export const KEY_STATEMENTS = Object.freeze({
  settleItemHolds: "UPDATE context_text SET settled_at=? WHERE key>=? AND key<? AND settled_at IS NULL",
  itemOfRun: "SELECT item_id FROM item_run WHERE job_id=?",
});

/** The item's earlier hold questions are not the open question any more (answered, dismissed, lapsed, replaced): they are never written or shown again. */
export function settleItemHolds(handle, itemId, now = Date.now()) {
  const [from, to] = holdRange(itemId);
  handle.run(KEY_STATEMENTS.settleItemHolds, now, from, to);
}

/** The item a run belongs to (W1's `item_run`), or null: a primary-key lookup. */
export function itemOfRun(handle, jobId) {
  if (typeof jobId !== "string" || !jobId) return null;
  return handle.get(KEY_STATEMENTS.itemOfRun, jobId)?.item_id ?? null;
}

/**
 * The raise and settle sites of the questions a task or a chat asked and of a finished task's decision. Each is ONE small insert / update on the
 * request store's connection; a failure is warned, never thrown (the question, or the job's end, must not fail because its context could not be
 * queued: the card then shows the agent's own words).
 * @param {{ handle: { get, all, run }, now?: () => number, warn?: (...a) => void }} deps
 */
export function createQuestionContext({ handle, now = Date.now, warn = console.warn }) {
  const guard = (what, fn) => { try { fn(); } catch (e) { warn(`[context-text] couldn't ${what}: ${e?.message ?? e}`); } };
  return {
    /** A stored question of a task or a chat (a `taskQuestions` record, just stored open). */
    raiseQuestion: (q) => guard(`queue the context of ${q?.id}`, () => raiseContext(handle, { key: questionKey(q), itemId: q.rootJobId ? itemOfRun(handle, q.jobId || q.rootJobId) : null, delayMs: QUESTION_DELAY_MS }, now())),
    /** The same question left the user's list (answered, dismissed, settled by Manta, lapsed, failed). */
    settleQuestion: (q) => guard(`settle the context of ${q?.id}`, () => settleContext(handle, questionKey(q), now())),
    /** A job just ended: when it ended on a decision the user must make (the rule Needs you reads, before anyone marked it Done), its context is queued. */
    raiseReview: (job) => guard(`queue the context of the decision of ${job?.id}`, () => isOpenDecision(job, NOT_REVIEWED) && raiseContext(handle, { key: reviewKey(job.id), itemId: itemOfRun(handle, job.id) }, now())),
    /** The user marked these finished tasks Done (or opened them): their decision is answered. */
    settleReviews: (jobIds) => guard("settle the context of a decision", () => { for (const id of jobIds) settleContext(handle, reviewKey(id), now()); }),
  };
}
