// S2: has anything picked up a failed routine run? Answered from the request store by key, the way the project status's Failed rule does (statusReads.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { openFixture } from "./artifactFixture.mjs";
import { createRoutineFailures, SQL } from "./routineFailures.mjs";
import { planOf, planProblems } from "./queryPlan.mjs";

const T0 = 1_800_000_000_000;

function rig() {
  const fx = openFixture({ now: () => T0 });
  const failures = createRoutineFailures({ handle: fx.handle });
  const item = fx.addItem({ project: "envie" });
  const run = (jobId, over = {}) => fx.handle.run("INSERT INTO item_run(job_id,item_id,project_slug,kind,how,title,status,created_at,ended_at) VALUES (?,?,?,?,?,?,?,?,?)",
    jobId, over.item ?? item, "envie", "routine", "filed", "Digest", over.status ?? "failed", over.createdAt ?? T0 - 3_600_000, "endedAt" in over ? over.endedAt : T0 - 3_000_000);
  return { fx, failures, item, run, close: () => fx.close() };
}

test("S2 a failed run whose item is open, quiet and has no newer run or launch waiting is not picked up", () => {
  const r = rig();
  try {
    r.run("job_a");
    assert.equal(r.failures.pickedUpReason("job_a"), null);
  } finally { r.close(); }
});

test("S2 a run the store has no row for, or no item for, has nothing to ask: not picked up", () => {
  const r = rig();
  try {
    assert.equal(r.failures.pickedUpReason("job_unknown"), null);
    assert.equal(r.failures.pickedUpReason(null), null);
    assert.equal(r.failures.pickedUpReason(undefined), null);
    r.fx.handle.run("INSERT INTO item_run(job_id,item_id,project_slug,kind,how,title,status,created_at,ended_at) VALUES (?,?,?,?,?,?,?,?,?)", "job_noitem", null, "envie", "routine", "filed", "Digest", "failed", 1, 2);
    assert.equal(r.failures.pickedUpReason("job_noitem"), null);
  } finally { r.close(); }
});

test("S2 each way the store can say it was picked up", () => {
  const r = rig();
  try {
    r.run("job_a");
    // a newer run on the item (a retry, or a task Manta started)
    r.run("job_b", { status: "running", createdAt: T0 - 1000, endedAt: null });
    assert.equal(r.failures.pickedUpReason("job_a"), "newer-run");
    assert.equal(r.failures.pickedUpReason("job_b"), null, "the newest run has nothing newer");
    // a hold on the item
    const held = r.fx.addItem({ project: "envie" });
    r.run("job_c", { item: held });
    r.fx.handle.run("UPDATE item SET held=? WHERE id=?", "needs the founder", held);
    assert.equal(r.failures.pickedUpReason("job_c"), "held");
    // a launch waiting or claimed on the item
    const launching = r.fx.addItem({ project: "envie" });
    r.run("job_d", { item: launching });
    r.fx.dispatch({ itemId: launching, session: "ses_d" });
    assert.equal(r.failures.pickedUpReason("job_d"), "launch-waiting");
    // the item closed (done or dropped), or gone
    const closed = r.fx.addItem({ project: "envie" });
    r.run("job_e", { item: closed });
    r.fx.handle.run("UPDATE item SET state_category='done' WHERE id=?", closed);
    assert.equal(r.failures.pickedUpReason("job_e"), "item-closed");
  } finally { r.close(); }
});

test("A9.1 every statement is answered from an index: no scan of the run table, the items or the launches", () => {
  const r = rig();
  try {
    assert.deepEqual(planProblems(r.fx.handle, SQL, { forbid: ["item_run", "item", "dispatch"] }), []);
    assert.ok(planOf(r.fx.handle, SQL.newerRun).some((s) => s.includes("item_run_item")), planOf(r.fx.handle, SQL.newerRun).join(" | "));
    assert.ok(planOf(r.fx.handle, SQL.runOfJob).some((s) => /SEARCH item_run USING (COVERING )?INDEX sqlite_autoindex_item_run|PRIMARY KEY/.test(s)), planOf(r.fx.handle, SQL.runOfJob).join(" | "));
  } finally { r.close(); }
});
