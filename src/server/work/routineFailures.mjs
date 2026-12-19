// "Has anything picked up this failed routine run?" for the Schedules count of failed runs nobody has picked up (work modes S2, round 9 §2).
//
// The routines engine decides what it can from its own record of the run (a newer run of the routine, a message about the run in the chat); this
// answers the rest from the request store, the way the project status's Failed rule does (statusReads.mjs `failed`): the run's item
//  - was closed (done or dropped), or
//  - has a newer run (a retry, or a task Manta started on it), or
//  - is held, or
//  - has a launch waiting or claimed.
// A run with no item row (a headless run, a store that never bound it) has nothing to ask here: not picked up.
//
// Load rule: four point statements by key (`item_run` by its primary key, `item` by id, `item_run_item`, the item's `dispatch` rows), asked only about a
// run that failed in the last day and that the engine could not already settle: at most a handful per read. `routineFailures.test.mjs` runs
// EXPLAIN QUERY PLAN on each. Nothing here opens routines.json or delegate-jobs.json.

/** A failed run counts as "nobody has picked it up" for this long after it ended (the project status's Failed window, `statusReads.mjs` `FAILED_WINDOW_MS`). */
export const FAILED_UNPICKED_WINDOW_MS = 24 * 60 * 60_000;

export const SQL = Object.freeze({
  runOfJob: "SELECT item_id, created_at, ended_at FROM item_run WHERE job_id=?",
  itemOf: "SELECT state_category, held FROM item WHERE id=?",
  newerRun: "SELECT 1 AS x FROM item_run WHERE item_id=? AND created_at>? LIMIT 1",
  openLaunch: "SELECT 1 AS x FROM dispatch WHERE item_id=? AND state IN ('waiting','claimed') LIMIT 1",
});

/**
 * @param {{ handle: { get: Function } }} deps the request store's `trackerHandle()`
 * @returns {{ pickedUpReason(jobId: string|null|undefined): "item-closed"|"newer-run"|"held"|"launch-waiting"|null }} the reason it was picked up, null when nothing has
 */
export function createRoutineFailures({ handle }) {
  return {
    pickedUpReason(jobId) {
      if (typeof jobId !== "string" || !jobId) return null;
      const run = handle.get(SQL.runOfJob, jobId);
      if (!run?.item_id) return null;
      const item = handle.get(SQL.itemOf, run.item_id);
      if (!item || (item.state_category !== "open" && item.state_category !== "active")) return "item-closed";
      if (item.held != null) return "held";
      if (handle.get(SQL.newerRun, run.item_id, run.ended_at ?? run.created_at)) return "newer-run";
      if (handle.get(SQL.openLaunch, run.item_id)) return "launch-waiting";
      return null;
    },
  };
}

/**
 * The failed runs nobody has picked up (work modes S2, round 9 §2): per routine, and in all. A run counts while it failed (or timed out) in the last 24 hours
 * and nothing has taken it up, and its routine is still active (a paused one isn't counted: nothing will run it again). Picked up means any of:
 *  - re-run: the routine has a newer run (a later scheduled one, Run now, a retry queued), whatever came of it; a `skipped` slot is not a run;
 *  - asked about: the run was put in a chat (the person's "send to chat", or a card);
 *  - picked up: the request store says so (`failurePickedUp(run)`: the run's item was closed, has a newer run, is held or has a launch waiting).
 * Reading the failure does not count (a run is marked read when it is opened, and this must stay red until something is done). A read of the request
 * store that fails leaves the run counted and says so (`log`): a failure is never hidden by a lookup that couldn't be made.
 * Pure over the store (memory) plus at most one point lookup per failed run of the last day that the cheap checks left open; it never reads routines.json itself.
 * @returns {{ total: number, by: Record<string, number> }} `by`: routine id → count, only the ones above 0
 */
export function failedUnpickedOf(store, t, { failurePickedUp = null, log = () => {} } = {}) {
  const newest = new Map();
  for (const r of store.runs) if (r.status !== "skipped" && r.seq > (newest.get(r.routineId) ?? 0)) newest.set(r.routineId, r.seq);
  // a paused routine (or one the box disabled) has nothing running that could pick its failure up: it isn't on the Schedules badge
  const active = new Set(store.routines.filter((r) => r.enabled !== false).map((r) => r.id));
  const by = {};
  for (const r of store.runs) {
    if ((r.status !== "failed" && r.status !== "timed_out") || r.endedAt == null || t - r.endedAt > FAILED_UNPICKED_WINDOW_MS || !active.has(r.routineId)) continue;
    if (r.seq < (newest.get(r.routineId) ?? 0)) continue; // re-run
    if (r.sent?.length > 0) continue; // asked about
    if (failurePickedUp) {
      let reason = null;
      try {
        reason = failurePickedUp(r);
      } catch (e) {
        log(`[routines] couldn't tell whether the failed run ${r.id} was picked up (counted as not):`, e?.message ?? e);
      }
      if (reason) continue;
    }
    by[r.routineId] = (by[r.routineId] ?? 0) + 1;
  }
  return { total: Object.values(by).reduce((a, b) => a + b, 0), by };
}
