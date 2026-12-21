// What the person can do about a failed task, over /rpc: `work:run-again` and `work:drop` (the third action, Reconnect, is only a client link to Settings). Both are the person's own click, so
// they act as `you` through the tracker's own paths: Run again puts the failed run's launch row back to waiting (`engine.rerun`, the retry's own write), Drop closes the item as dropped
// (`engine.set`, the state path every close goes through). The feed says which failures offer them (`feed.mjs` `actions`, the status rule's own predicate); the box checks again here: the task
// named must belong to the project named, and Drop closes only a failure that still STANDS (the same rule), against the item as it was read (`expectSeq`): a Run again or a question that
// came in between is never cancelled by a stale Drop.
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

/** Why a task is not droppable from a failed row, as a sentence for the person; null when its failure still stands (the status rule's own predicate, read now). */
function whyNotDroppable(d, row) {
  const n = `#${row.number}`;
  if (row.state_category === "done" || row.state_category === "dropped") return `${n} is closed already`;
  if (row.held) return `${n} is waiting for your answer, so it isn't dropped from here`;
  if (d.handle.get("SELECT 1 AS x FROM item_run WHERE item_id=? AND status IN ('queued','running')", row.id) || d.handle.get("SELECT 1 AS x FROM dispatch WHERE item_id=? AND state IN ('waiting','claimed','launched')", row.id)) {
    return `A run of ${n} is queued or running, so it isn't dropped from here`;
  }
  const last = d.handle.get("SELECT job_id, status FROM item_run WHERE item_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1", row.id);
  if (last?.status !== "failed") return `The last run of ${n} didn't fail, so it isn't dropped from here`;
  if (!d.handle.get(`SELECT 1 AS x FROM item_run r WHERE r.job_id=? AND ${STANDING_FAILURE}`, last.job_id, (d.now ?? Date.now)() - FAILED_WINDOW_MS)) return `The failure of ${n} is more than a day old, so it isn't dropped from here`;
  return null;
}

/**
 * @param {{ engine: { rerun: Function, set: Function }, handle: { get: Function }, now?: () => number } | null} deps  `now` is the clock; null when not wired (tests): the channels then answer 503.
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
    /** `{ item, project? }` → `{ ok: true }`: the failed task's run is queued again (the dispatcher starts it). */
    "work:run-again": channel("work:run-again", (d, { item, project }) => { const row = resolve(d, { item, project }); return d.engine.rerun(caller(row.project_slug), { item: row.id, project: row.project_slug }); }),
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
