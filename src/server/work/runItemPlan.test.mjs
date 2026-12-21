// Load rule (spec 2026-12-18-work-modes-backend §0.3 and §9, A9.1): every statement the run binder issues is answered from an index. A scan of a
// busy table on the main thread stalls every client of an already overloaded server, so the build fails if one appears.
import { test } from "node:test";
import assert from "node:assert/strict";
import { BACKFILL_SQL, REPAIR_SQL, SQL } from "./runItem.mjs";
import { planOf, planProblems, wholeTableScans } from "./queryPlan.mjs";
import { createRequestStore } from "../requests/store.mjs";
import { runWorld } from "./runItemWorld.mjs";

const BUSY = ["item_run", "item_event", "item", "item_link", "dispatch", "item_label", "evidence", "attempt", "operation", "artifact"];
// the live runs are read from a partial index that holds only the runs in flight (at most the box's job cap): reading all of it is the point
const LIVE_INDEX = ["item_run_live"];

test("A9.1 no statement of the run binder scans a whole table", (t) => {
  const h = runWorld(t).store.trackerHandle();
  const problems = planProblems(h, { ...SQL, boot_itemEvents: BACKFILL_SQL.itemEvents, boot_jobLinks: BACKFILL_SQL.jobLinks }, { forbid: BUSY, allowScan: LIVE_INDEX });
  assert.deepEqual(problems, []);
});

test("#149 the one-time repair reads the run table whole, once at boot, and writes row by row through the primary key", (t) => {
  const h = runWorld(t).store.trackerHandle();
  for (const name of ["phantoms", "lostGone"]) assert.ok(wholeTableScans(planOf(h, REPAIR_SQL[name])).length >= 1, `${name} is the boot-time whole-table read the load rule allows once`);
  assert.deepEqual(planProblems(h, { deletePhantom: REPAIR_SQL.deletePhantom, endLost: REPAIR_SQL.endLost }, { forbid: BUSY }), []);
});

test("A9.1 the statements use the index the spec built for them", (t) => {
  const h = runWorld(t).store.trackerHandle();
  const uses = (name, index) => assert.ok(planOf(h, SQL[name]).some((step) => step.includes(index)), `${name} should use ${index}: ${planOf(h, SQL[name]).join(" | ")}`);
  uses("runItemOfBranch", "item_run_branch");
  uses("runItemOfSession", "item_run_session");
  uses("liveRunOnItem", "item_run_item");
  uses("liveRuns", "item_run_live");
  uses("endedRunsWithCommits", "item_run_ended_at");
  uses("dispatchOfJob", "dispatch_job");
  uses("itemByDedupe", "item_dedupe");
  assert.ok(planOf(h, BACKFILL_SQL.jobLinks).some((step) => step.includes("item_link_ref")), "the job links are read through the new reverse index");
});

test("A9.1 the check itself fails on a scan: a query by an unindexed column is reported", (t) => {
  const h = runWorld(t).store.trackerHandle();
  const bad = { byTitle: "SELECT job_id FROM item_run WHERE title=?", byData: "SELECT seq FROM item_event WHERE data=?" };
  assert.equal(wholeTableScans(planOf(h, bad.byTitle)).length, 1);
  assert.deepEqual(planProblems(h, bad, { forbid: BUSY }).map((p) => p.split(":")[0]), ["byTitle", "byData"]);
});

test("the run table and its indexes are made once, survive a restart and leave the schema version alone", (t) => {
  const w = runWorld(t);
  const h = w.store.trackerHandle();
  const indexes = () => h.all("SELECT name FROM sqlite_master WHERE type='index' AND (name LIKE 'item_run%' OR name='item_link_ref') ORDER BY name").map((r) => r.name);
  assert.deepEqual(indexes(), ["item_link_ref", "item_run_branch", "item_run_done", "item_run_ended", "item_run_ended_at", "item_run_item", "item_run_live", "item_run_session", "item_run_started", "item_run_strip"]);
  assert.ok(h.get("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='work_meta'"));
  assert.equal(h.get("PRAGMA user_version").user_version, 4);
  h.run("INSERT INTO work_meta(key,value,at) VALUES ('k','v',1)");
  // the same file opened again (a restart): everything is in place, nothing is lost or rebuilt
  w.store.close();
  const reopened = createRequestStore({ path: w.path }).trackerHandle();
  assert.equal(reopened.get("SELECT value FROM work_meta WHERE key='k'").value, "v");
  assert.equal(reopened.get("PRAGMA user_version").user_version, 4);
  assert.equal(reopened.all("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'item_run%'").length, 9);
});
