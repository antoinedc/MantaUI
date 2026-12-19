// The tracker's next wake after every write (tracker/engine.mjs `nextWake`): the earliest time a chase pass may take an item, max(deadline, last chase + the item's window), in ONE statement.
// A read of each watched item here cost ~100 ms per write at ten times today's items (loadGate.test.mjs measures it). Facts only: no label or step name.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ACTIVE_MS, HOUR, UNSORTED_MS } from "../tracker/engine.mjs";
import { runWorld } from "./runItemWorld.mjs";

test("the next wake is the earliest chase time: a deadline, or one window after the last chase when that is later", async (t) => {
  const w = runWorld(t);
  const h = w.store.trackerHandle();
  const [a, b, c, d, e] = (await Promise.all(["A", "B", "C", "D", "E"].map((title) => w.file(title)))).map((i) => i.id);
  h.run("UPDATE item SET sort_due_at=NULL"); // (only the chase wakes are left)
  const set = (id, deadline) => h.run("UPDATE item SET deadline_at=? WHERE id=?", deadline, id);
  const chased = (id, at) => h.run("INSERT INTO item_event(item_id,kind,actor,data,at) VALUES (?,?,?,?,?)", id, "chased", JSON.stringify({ kind: "chaser", id: "x" }), "{}", at);
  set(a, w.now - 2 * HOUR); chased(a, w.now - HOUR); // expired, chased an hour ago: due again one window (48 h, it is unsorted) after that
  set(b, w.now + 30 * HOUR); // never chased: due at its deadline
  set(c, w.now + 40 * HOUR); chased(c, w.now - 100 * HOUR); // chased long ago: due at its deadline
  set(d, w.now + 10 * HOUR); chased(d, w.now - 60 * HOUR); // chased long ago: due at its deadline
  h.run("UPDATE item SET state_category='done' WHERE id=?", e); // (a closed item wakes nothing)
  set(e, w.now - 5 * HOUR);
  // each step takes the earliest item out of the running (a low-priority item's deadline wakes nothing) and names the next wake
  const steps = [[null, w.now + 10 * HOUR], [d, w.now + 30 * HOUR], [b, w.now + 40 * HOUR], [c, w.now - HOUR + UNSORTED_MS]];
  for (const [lowered, wake] of steps) {
    if (lowered) h.run("UPDATE item SET priority='low' WHERE id=?", lowered);
    assert.equal(w.engine.nextWake(), wake);
  }
  h.run("UPDATE item SET state_category='active', deadline_at=? WHERE id=?", w.now - HOUR, a); // an active item has the 24 h window
  assert.equal(w.engine.nextWake(), w.now - HOUR + ACTIVE_MS, "an active item is due one active window after its last chase");
});

test("an item that waits for a plan limit is not chased, so its deadline wakes nothing", async (t) => {
  const w = runWorld(t);
  const h = w.store.trackerHandle();
  const id = (await w.file("Limited")).id;
  h.run("UPDATE item SET sort_due_at=NULL, deadline_at=? WHERE id=?", w.now + 5 * HOUR, id);
  assert.equal(w.engine.nextWake(), w.now + 5 * HOUR);
  h.run("INSERT INTO label(id,project_slug,name,handlers,next) VALUES ('lab_x','proj-1','X','[]','[]')");
  h.run("INSERT INTO dispatch(id,item_id,label_id,round,state,job_id,session_id,message_id,completion_message_id,next_at) VALUES ('dsp_x',?,'lab_x',1,'waiting','j','s','m','m2',?)", id, w.now + 99 * HOUR);
  h.run("INSERT INTO tracker_limit(dispatch_id,project_slug,provider,provider_label,resets_at) VALUES ('dsp_x','proj-1','openai','Codex',?)", w.now + 3 * HOUR);
  assert.notEqual(w.engine.nextWake(), w.now + 5 * HOUR, "the limit-waiting item's deadline is not a wake");
});
