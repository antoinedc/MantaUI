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
// run that failed in the last day and that the engine could not already settle: at most a handful per read. `routineFailurePlans.test.mjs` runs
// EXPLAIN QUERY PLAN on each. Nothing here opens routines.json or delegate-jobs.json.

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
