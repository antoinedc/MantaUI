// What the person can do about a failed task, over /rpc: `work:resume`, `work:run-again` and `work:drop` (the fourth action, Reconnect, is only a client link to Settings). All are the person's own
// click. For a task the tracker launched, Run again puts the failed run's launch row back to waiting (`engine.rerun`, the retry's own write); Drop closes the item as dropped (`engine.set`, the state
// path every close goes through). A task a conversation handed over has no launch row: Run again starts its hand-off again as a new run and Resume picks the same job up where it stopped
// (`handedActions.mjs`). The feed says which failures offer them (`feed.mjs` `actions`, the status rule's own predicate); the box checks again here: the task named must belong to the project
// named, and an action runs only on a failure that still STANDS (the same rule), against the item as it was read (`expectSeq`): a Run again or a question that came in between is never
// cancelled by a stale Drop, and never started over by a stale Resume or Run again.
//
// Errors are class 1 (BET-1460): a refusal is a sentence for the person (`WorkError`, sent as is); anything unexpected is logged and the client gets one fixed sentence.
import { RequestError } from "../requests/errors.mjs";
import { SLUG_RE, WorkError } from "./statusRpc.mjs";
import { FAILED_WINDOW_MS, STANDING_FAILURE } from "./failureRule.mjs";

export const DROP_NOTE = "Dropped after a failed run";
const UNAVAILABLE = "Couldn't do that. Try again";

const ITEM_COLS = "id, number, project_slug, state_category, held";

/** The task a call names: by id, or by number with its project. An id from another project than the one named is "not found", and nothing is touched. */
function resolve(d, { item, project }) {
  const row = item.startsWith("itm_") ? d.handle.get(`SELECT ${ITEM_COLS} FROM item WHERE id=?`, item) : d.handle.get(`SELECT ${ITEM_COLS} FROM item WHERE project_slug=? AND number=?`, project, Number(item.replace(/^#/, "")));
  if (!row || (project != null && row.project_slug !== project)) throw new WorkError("not_found", "Task not found", 404);
  return row;
}

/**
 * Where a task's failure stands, read now: `{ problem }` is why it doesn't (`closed`, `held`, `active`, `not-failed`, `stale`), else `{ jobId }` is the failed run that does (the status rule's own predicate).
 */
function failureState(d, row) {
  if (row.state_category === "done" || row.state_category === "dropped") return { problem: "closed" };
  if (row.held) return { problem: "held" };
  if (d.handle.get("SELECT 1 AS x FROM item_run WHERE item_id=? AND status IN ('queued','running')", row.id) || d.handle.get("SELECT 1 AS x FROM dispatch WHERE item_id=? AND state IN ('waiting','claimed','launched')", row.id)) return { problem: "active" };
  const last = d.handle.get("SELECT job_id, status, project_slug FROM item_run WHERE item_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1", row.id);
  if (last?.status !== "failed") return { problem: "not-failed" };
  if (!d.handle.get(`SELECT 1 AS x FROM item_run r WHERE r.job_id=? AND ${STANDING_FAILURE}`, last.job_id, (d.now ?? Date.now)() - FAILED_WINDOW_MS)) return { problem: "stale" };
  // a task moved to another project keeps its old runs, which ran as the old project's: the job's record, its folder and the stored hand-off all belong there
  return { jobId: last.job_id, moved: last.project_slug !== row.project_slug };
}

/** Why a task is not droppable from a failed row, as a sentence for the person; null when its failure still stands. */
function whyNotDroppable(d, row) {
  const n = `#${row.number}`;
  switch (failureState(d, row).problem) {
    case "closed": return `${n} is closed already`;
    case "held": return `${n} is waiting for your answer, so it isn't dropped from here`;
    case "active": return `A run of ${n} is queued or running, so it isn't dropped from here`;
    case "not-failed": return `The last run of ${n} didn't fail, so it isn't dropped from here`;
    case "stale": return `The failure of ${n} is more than a day old, so it isn't dropped from here`;
    default: return null;
  }
}

/** The refusal of a Resume or a Run again on a task whose failure no longer stands: the tracker's own sentences for a run that is going or a task that is closed or held. */
function whyNotRunnable(problem, row, verb) {
  const n = `#${row.number}`;
  switch (problem) {
    case "moved": return `${n} was moved to another project since that run, so it can't be ${verb === "resume" ? "resumed" : "run again"} from here`;
    case "closed": return `${n} is closed, so it can't ${verb}`;
    case "held": return `${n} is waiting for your answer first`;
    case "active": return `A run of ${n} is already queued or running`;
    case "not-failed": return `The last run of ${n} didn't fail, so there is nothing to ${verb}`;
    default: return `The failure of ${n} is more than a day old, so it isn't ${verb === "resume" ? "resumed" : "run again"} from here`;
  }
}

/** The seq of the newest event of an item: what a decision was made on (`expectSeq`). */
const seqOf = (d, row) => Number(d.handle.get("SELECT COALESCE(MAX(seq),0) AS s FROM item_event WHERE item_id=?", row.id).s);

/**
 * A Resume or Run again of a task no tracker launch row stands behind: the failure must still stand, and nothing may have been written to the item (a question, a Run again, a close) between the
 * decision and the launch: `before` is asked by the hand-off code right before it launches, after its own reads, and refuses as changed. The launch itself is the hand-off engine's (it also
 * refuses a task that is already running).
 */
async function handedAction(d, row, verb, launch) {
  const seq = seqOf(d, row);
  const problemOf = (s) => s.problem ?? (s.moved ? "moved" : null);
  const state = failureState(d, row);
  if (problemOf(state)) throw new WorkError("conflict", whyNotRunnable(problemOf(state), row, verb), 409);
  const before = () => {
    const now = failureState(d, row);
    if (problemOf(now) || seqOf(d, row) !== seq) throw new WorkError("conflict", problemOf(now) ? whyNotRunnable(problemOf(now), row, verb) : `#${row.number} changed while this was being checked. Look at it again`, 409);
  };
  const out = await launch(state.jobId, before);
  return { ok: true, ...(out?.queued ? { queued: true } : {}) };
}

/**
 * @param {{ engine: { rerun: Function, set: Function }, handle: { get: Function }, handed?: ReturnType<typeof import("./handedActions.mjs").createHandedActions> | null, now?: () => number } | null} deps
 *   `now` is the clock; `handed` is what can be done about a task a conversation handed over (absent: only the tracker's own Run again and Drop); null when not wired (tests): the channels then answer 503.
 */
export function buildFailedActionHandlers(deps, { warn = console.warn } = {}) {
  const channel = (name, fn) => async (input) => {
    if (!deps) throw new WorkError("unavailable", UNAVAILABLE, 503);
    const i = input && typeof input === "object" ? input : {};
    const ref = i.item;
    if (typeof ref !== "string" && typeof ref !== "number") throw new WorkError("invalid_input", "Pass a task: its id, or its number with the project", 400);
    if (i.project != null && (typeof i.project !== "string" || !SLUG_RE.test(i.project))) throw new WorkError("invalid_input", "Invalid project", 400);
    try { return await fn(deps, { item: String(ref), project: i.project ?? null }); } catch (e) {
      if (e instanceof WorkError) throw e;
      if (e instanceof RequestError && e.status < 500) throw new WorkError(String(e.code ?? "refused").toLowerCase(), e.message, e.status);
      warn(`[work] ${name} failed:`, e?.code ?? e?.message ?? e);
      throw new WorkError("unavailable", UNAVAILABLE, 503);
    }
  };
  const caller = (project) => ({ kind: "you", id: "user", project });
  return {
    /**
     * `{ item, project? }` → `{ ok: true, queued? }`: the failed task's run is queued again (the dispatcher starts it); a task a conversation handed over (no launch row) is started again as a new
     * run from the brief it was handed, when that brief is kept (`queued`: the box is full and it waits for a slot).
     */
    "work:run-again": channel("work:run-again", (d, { item, project }) => {
      const row = resolve(d, { item, project });
      const last = d.handed ? d.handle.get("SELECT job_id FROM item_run WHERE item_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1", row.id) : null;
      if (last && !d.handle.get("SELECT 1 AS x FROM dispatch WHERE job_id=?", last.job_id) && d.handed.canRerun(last.job_id)) {
        return handedAction(d, row, "run again", (jobId, before) => d.handed.rerun({ jobId, item: row.id, before }));
      }
      return d.engine.rerun(caller(row.project_slug), { item: row.id, project: row.project_slug });
    }),
    /** `{ item, project? }` → `{ ok: true, queued? }`: a task a conversation handed over picks its failed job up where it stopped (same session, worktree and branch). Only while that is possible. */
    "work:resume": channel("work:resume", (d, { item, project }) => {
      if (!d.handed) throw new WorkError("unavailable", UNAVAILABLE, 503);
      const row = resolve(d, { item, project });
      const last = d.handle.get("SELECT job_id FROM item_run WHERE item_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1", row.id);
      if (!last || d.handle.get("SELECT 1 AS x FROM dispatch WHERE job_id=?", last.job_id)) throw new WorkError("conflict", `#${row.number} wasn't handed over by a conversation, so it can't be resumed from here`, 409);
      return handedAction(d, row, "resume", (jobId, before) => d.handed.resume(jobId, { before }));
    }),
    /** `{ item, project? }` → `{ ok: true }`: the task is closed as dropped, with the note "Dropped after a failed run". Only while its newest run is a failed one and nothing runs. */
    "work:drop": channel("work:drop", async (d, { item, project }) => {
      const row = resolve(d, { item, project });
      // the item as it is read now: the close below is refused (STALE) if anything was written to it since, so a Run again or a question that came in meanwhile is not undone
      const seq = Number(d.handle.get("SELECT COALESCE(MAX(seq),0) AS s FROM item_event WHERE item_id=?", row.id).s);
      const why = whyNotDroppable(d, row);
      if (why) throw new WorkError("conflict", why, 409);
      await d.engine.set(caller(row.project_slug), { item: row.id, state: "dropped", reason: DROP_NOTE }, { expectSeq: seq });
      return { ok: true };
    }),
  };
}
