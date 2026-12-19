// The tracker's change hook names the projects it touched and stays silent when a pass wrote nothing (review item 2; spec §9.3), against a real request store and engine.
import { test } from "node:test";
import assert from "node:assert/strict";
import { P, Q, statusWorld, you } from "./statusWorld.mjs";
import { createTouchLog, TOUCH_TABLES } from "../tracker/touchLog.mjs";

const hintProjects = (w) => w.hints.map((h) => h.payload.projects);

test("a no-op pass emits no hint and moves no version: nothing is invalidated", async (t) => {
  const w = statusWorld(t);
  await w.file("An item");
  const hooks = w.hooks;
  const hints = w.hints.length;
  const [pv, qv, box] = [w.versions.of(P), w.versions.of(Q), w.versions.box()];
  await w.engine.dispatchDue(); // nothing waits: the pass writes nothing
  assert.equal(w.hooks, hooks, "the change hook was not called");
  assert.equal(w.hints.length, hints);
  assert.deepEqual([w.versions.of(P), w.versions.of(Q), w.versions.box()], [pv, qv, box]);
});

test("a pass that re-saves rows with the values they have emits no work hint either", async (t) => {
  const w = statusWorld(t);
  const row = await w.waitingRow(P);
  w.waitRow(row.dispatch.id, "slots");
  await w.engine.workSeam.tx(() => {}); // flush what the setup wrote
  const [v, hints] = [w.versions.of(P), w.hints.length];
  await w.engine.workSeam.tx(() => {
    w.store.trackerHandle().run("UPDATE dispatch SET next_at=next_at WHERE id=?", row.dispatch.id);
    w.store.trackerHandle().run("UPDATE tracker_wait SET last_at=last_at+1 WHERE dispatch_id=?", row.dispatch.id); // (last_at is not shown by any read)
    w.store.trackerHandle().run("UPDATE item SET deadline_at=1, updated_at=updated_at+1, chase_count=chase_count WHERE id=?", row.item.id); // (nor is a deadline)
  });
  assert.equal(w.versions.of(P), v, "no version moved");
  assert.equal(w.hints.length, hints, "no hint went out");
});

test("a write of one project invalidates only that project: an item, a launch, a settled end", async (t) => {
  const w = statusWorld(t);
  await w.file("In Q first", Q);
  w.flushHints();
  w.hints.length = 0;
  const qBefore = w.versions.of(Q);
  const item = await w.file("An item of P", P);
  assert.deepEqual(hintProjects(w).at(-1), [P]);
  w.flushHints();
  await w.engine.label(you(P), { item: item.id, add: ["L3"], note: "n" });
  await w.engine.dispatchDue(); // claims and launches the row
  assert.ok(w.launches.length >= 1);
  const jobId = w.launches.at(-1).ids.jobId;
  await w.engine.jobEnded({ id: jobId, status: "done", finishedAt: w.now, tracker: w.launches.at(-1).tracker });
  w.flushHints();
  assert.equal(w.versions.of(Q), qBefore, "Q was never touched");
  assert.ok(w.hints.length >= 2);
  for (const projects of hintProjects(w)) assert.deepEqual(projects, [P], "every hint names the project it is about, and only that");
});

test("a wait and a plan limit written by a pass name their project through the item behind the row", async (t) => {
  const w = statusWorld(t);
  const row = await w.waitingRow(Q);
  w.flushHints();
  w.hints.length = 0;
  const [pBefore, qBefore] = [w.versions.of(P), w.versions.of(Q)];
  await w.engine.workSeam.tx(() => w.waitRow(row.dispatch.id, "slots"));
  assert.deepEqual(hintProjects(w), [[Q]]);
  w.flushHints();
  await w.engine.workSeam.tx(() => w.store.trackerHandle().run("INSERT INTO tracker_limit(dispatch_id,project_slug,provider,provider_label,resets_at) VALUES (?,?,?,?,?)", row.dispatch.id, Q, "openai", "Codex", w.now + 1000));
  await w.engine.workSeam.tx(() => w.store.trackerHandle().run("DELETE FROM tracker_wait WHERE dispatch_id=?", row.dispatch.id));
  w.flushHints();
  assert.equal(w.versions.of(P), pBefore);
  assert.ok(w.versions.of(Q) > qBefore);
  for (const projects of hintProjects(w)) assert.deepEqual(projects, [Q]);
});

test("a write of something no work read shows still calls the hook (the Fleet page refreshes) but moves no version", async (t) => {
  const w = statusWorld(t);
  await w.file("An item");
  const [hooks, v, hints] = [w.hooks, w.versions.box(), w.hints.length];
  await w.engine.workSeam.tx(() => w.store.trackerHandle().run("INSERT INTO tracker_note(project_slug,key,kind,text,at) VALUES (?,?,?,?,?)", P, "k", "n", "text", w.now));
  assert.equal(w.hooks, hooks + 1);
  assert.equal(w.versions.box(), v);
  assert.equal(w.hints.length, hints);
});

test("an item of no project touches no project", async (t) => {
  const w = statusWorld(t);
  const before = w.versions.box();
  await w.engine.workSeam.tx(() => w.store.trackerHandle().run("INSERT INTO item (id,project_slug,number,title,why,filer_kind,filer_id,state_category,suggested,dedupe_key,created_at,updated_at) VALUES ('itm_np',NULL,1,'t','w','box','x','open','{}','np',1,1)"));
  assert.equal(w.versions.box(), before);
});

test("the touch log answers 'unknown' when the connection's temp objects are gone, and works again after", (t) => {
  const w = statusWorld(t);
  const h = w.store.trackerHandle();
  const log = createTouchLog(h);
  h.run("INSERT INTO item (id,project_slug,number,title,why,filer_kind,filer_id,state_category,suggested,dedupe_key,created_at,updated_at) VALUES ('itm_a','pa',1,'t','w','box','x','open','{}','a',1,1)");
  assert.deepEqual(log.take(), { projects: ["pa"], unknown: false, any: true });
  assert.deepEqual(log.take(), { projects: [], unknown: false, any: false });
  h.run("DROP TABLE temp.work_touch");
  assert.equal(log.take().unknown, true);
  h.run("INSERT INTO item (id,project_slug,number,title,why,filer_kind,filer_id,state_category,suggested,dedupe_key,created_at,updated_at) VALUES ('itm_b','pb',2,'t','w','box','x','open','{}','b',1,1)");
  assert.deepEqual(log.take().projects, ["pb"]);
  assert.deepEqual([...TOUCH_TABLES].sort(), ["dispatch", "item", "item_event", "item_label", "item_link", "item_run", "request", "tracker_limit", "tracker_wait"]);
});

test("a run starting, ending or changing model, and a request made, name their project; a run saved with the same values names none (the feed's reads show runs and requests)", (t) => {
  const w = statusWorld(t);
  const h = w.store.trackerHandle();
  const log = createTouchLog(h);
  h.run("INSERT INTO item_run(job_id,item_id,project_slug,kind,how,title,status,created_at) VALUES ('j1',NULL,'pa','task','filed','t','running',1)");
  assert.deepEqual(log.take().projects, ["pa"], "a run starts");
  h.run("UPDATE item_run SET title='t2', branch='b' WHERE job_id='j1'"); // not shown by any read
  assert.deepEqual(log.take().projects, [], "nothing a read shows changed");
  h.run("UPDATE item_run SET model='m/x' WHERE job_id='j1'");
  assert.deepEqual(log.take().projects, ["pa"], "its model");
  h.run("UPDATE item_run SET status='done', ended_at=5 WHERE job_id='j1'");
  assert.deepEqual(log.take().projects, ["pa"], "its end");
  h.run("INSERT INTO enrollment(id,root_session,project_slug,enabled,since_at) VALUES ('enr',?,?,1,1)", "ses_l", "pb");
  h.run("INSERT INTO request VALUES ('req','enr','pb',1,1,'t','o','{}','ses_l',1,1)");
  assert.deepEqual(log.take().projects, ["pb"], "a request");
});
