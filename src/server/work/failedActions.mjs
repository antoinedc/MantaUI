// What the person can do about a failed task, over /rpc: `work:run-again` and `work:drop` (the third action, Reconnect, is only a client link to Settings). Both are the person's own click, so
// they act as `you` through the tracker's own paths: Run again puts the failed run's launch row back to waiting (`engine.rerun`, the retry's own write), Drop closes the item as dropped
// (`engine.set`, the state path every close goes through). The feed says which failures offer them (`feed.mjs` `actions`, the status rule's own predicate); the box checks again here.
//
// Errors are class 1 (BET-1460): a refusal is a sentence for the person (`WorkError`, sent as is); anything unexpected is logged and the client gets one fixed sentence.
import { RequestError } from "../requests/errors.mjs";
import { SLUG_RE, WorkError } from "./statusRpc.mjs";

export const DROP_NOTE = "Dropped after a failed run";
const UNAVAILABLE = "Couldn't do that. Try again";

/**
 * @param {{ engine: { rerun: Function, set: Function }, handle: { get: Function }, now?: () => number } | null} deps  null when not wired (tests): the channels then answer 503.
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
    "work:run-again": channel("work:run-again", (d, { item, project }) => d.engine.rerun(caller(project), { item, project })),
    /** `{ item, project? }` → `{ ok: true }`: the task is closed as dropped, with the note "Dropped after a failed run". Only while its newest run is a failed one and nothing runs. */
    "work:drop": channel("work:drop", async (d, { item, project }) => {
      const row = item.startsWith("itm_") ? d.handle.get("SELECT id, number, state_category FROM item WHERE id=?", item) : d.handle.get("SELECT id, number, state_category FROM item WHERE project_slug=? AND number=?", project, Number(item.replace(/^#/, "")));
      if (!row) throw new WorkError("not_found", "Task not found", 404);
      if (row.state_category === "done" || row.state_category === "dropped") throw new WorkError("conflict", `#${row.number} is closed already`, 409);
      if (d.handle.get("SELECT 1 AS x FROM item_run WHERE item_id=? AND status IN ('queued','running')", row.id)) throw new WorkError("conflict", `A run of #${row.number} is queued or running, so it isn't dropped from here`, 409);
      const last = d.handle.get("SELECT status FROM item_run WHERE item_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1", row.id);
      if (last?.status !== "failed") throw new WorkError("conflict", `The last run of #${row.number} didn't fail, so it isn't dropped from here`, 409);
      await d.engine.set(caller(project), { item: row.id, state: "dropped", reason: DROP_NOTE });
      return { ok: true };
    }),
  };
}
