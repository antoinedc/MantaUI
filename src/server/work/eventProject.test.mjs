// The project feed reads item events by their own project (`item_event.project_slug`, index `item_event_feed`): written with each event, given to an unplaced item's
// events when it is placed, settled at boot for the feed's recent events that were written without one, and added to an older store once.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWorld, you, P } from "./runItemWorld.mjs";
import { feedFixture, T, DAY, MIN } from "./feedFixture.mjs";
import { ensureWorkSchema, backfillEventProjects, FEED_EVENT_KINDS } from "./schema.mjs";
import { createRequestStore } from "../requests/store.mjs";

const projectsOf = (h, itemId) => h.all("SELECT project_slug FROM item_event WHERE item_id=? ORDER BY seq", itemId).map((r) => r.project_slug);

test("the tracker writes every event with its item's project", async (t) => {
  const w = runWorld(t);
  const item = await w.file("An item", P);
  await w.engine.label(you(), { item: item.id, add: ["L1"], note: "n" });
  const events = projectsOf(w.store.trackerHandle(), item.id);
  assert.ok(events.length >= 2, "created, label-added …");
  assert.deepEqual([...new Set(events)], [P]);
});

test("an unplaced item's events have no project until it is placed; then they belong to it", async (t) => {
  const w = runWorld(t);
  const h = w.store.trackerHandle();
  const loose = (await w.engine.file(you(null), { title: "Loose end", why: "no project known" })).item;
  assert.deepEqual([...new Set(projectsOf(h, loose.id))], [null]);
  await w.engine.set(you(null), { item: loose.id, project: P });
  const after = projectsOf(h, loose.id);
  assert.ok(after.length >= 2, "its created event and the placement");
  assert.deepEqual([...new Set(after)], [P]);
});

test("the boot pass gives the feed's recent events their project: only its kinds, only its 7 days, only items that have one; and it is done once", () => {
  const w = feedFixture();
  try {
    const mk = (id, number, project) => w.h.run("INSERT INTO item (id,project_slug,number,title,why,filer_kind,filer_id,state_category,suggested,dedupe_key,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", id, project, number, "t", "w", "box", "x", "open", "{}", `k${id}`, 1, 1);
    mk("itm_a", 1, "envie"); mk("itm_none", 2, null);
    const raw = (item, kind, at) => w.h.run("INSERT INTO item_event(item_id,kind,actor,cause_seq,data,at,project_slug) VALUES (?,?,?,NULL,?,?,NULL)", item, kind, "{}", "{}", at);
    for (const kind of FEED_EVENT_KINDS) raw("itm_a", kind, T - MIN);
    raw("itm_a", "label-added", T - MIN); // not a kind the feed reads
    raw("itm_a", "shipped", T - 8 * DAY); // older than the feed's window
    raw("itm_none", "shipped", T - MIN); // an item with no project has none to give
    assert.equal(backfillEventProjects(w.h, { now: T }), FEED_EVENT_KINDS.length);
    const rows = w.h.all("SELECT item_id, kind, at, project_slug FROM item_event ORDER BY seq").map((r) => [r.item_id, r.kind, r.at === T - MIN ? "recent" : "old", r.project_slug]);
    assert.deepEqual(rows, [...FEED_EVENT_KINDS.map((k) => ["itm_a", k, "recent", "envie"]), ["itm_a", "label-added", "recent", null], ["itm_a", "shipped", "old", null], ["itm_none", "shipped", "recent", null]]);
    assert.equal(backfillEventProjects(w.h, { now: T }), 0, "nothing left to settle");
  } finally { w.close(); }
});

test("a store from before the column gets it, and its index, once; reopening changes nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "feed-schema-"));
  try {
    const path = join(dir, "state.sqlite");
    const store = createRequestStore({ path });
    store.trackerHandle().run("INSERT INTO item (id,project_slug,number,title,why,filer_kind,filer_id,state_category,suggested,dedupe_key,created_at,updated_at) VALUES ('i1','envie',1,'t','w','box','x','open','{}','k',1,1)");
    store.trackerHandle().run("INSERT INTO item_event(item_id,kind,actor,cause_seq,data,at) VALUES ('i1','created','{}',NULL,'{}',5)");
    store.close();
    const old = new DatabaseSync(path); // make it look like a store of an older build: no column, no index
    old.exec("DROP INDEX item_event_feed; ALTER TABLE item_event DROP COLUMN project_slug");
    assert.equal(old.prepare("PRAGMA table_info(item_event)").all().some((c) => c.name === "project_slug"), false);
    ensureWorkSchema(old);
    ensureWorkSchema(old); // idempotent
    assert.equal(old.prepare("PRAGMA table_info(item_event)").all().filter((c) => c.name === "project_slug").length, 1);
    assert.ok(old.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='item_event_feed'").get());
    assert.equal(old.prepare("SELECT COUNT(*) AS n FROM item_event").get().n, 1, "no row was lost or rewritten");
    old.close();
    const reopened = createRequestStore({ path }).trackerHandle();
    assert.equal(reopened.get("SELECT project_slug FROM item_event WHERE item_id='i1'").project_slug, null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a store from before the run's auto flag gets the column once, its rows keep their data with the flag unrecorded", () => {
  const dir = mkdtempSync(join(tmpdir(), "run-schema-"));
  try {
    const path = join(dir, "state.sqlite");
    const store = createRequestStore({ path });
    store.trackerHandle().run("INSERT INTO item_run(job_id,project_slug,kind,how,title,status,created_at,model) VALUES ('j1','envie','task','filed','t','done',1,'a/b')");
    store.close();
    const old = new DatabaseSync(path);
    old.exec("ALTER TABLE item_run DROP COLUMN auto_routed");
    assert.equal(old.prepare("PRAGMA table_info(item_run)").all().some((c) => c.name === "auto_routed"), false);
    ensureWorkSchema(old);
    ensureWorkSchema(old);
    assert.equal(old.prepare("PRAGMA table_info(item_run)").all().filter((c) => c.name === "auto_routed").length, 1);
    const row = old.prepare("SELECT model, auto_routed FROM item_run WHERE job_id='j1'").get();
    assert.deepEqual([row.model, row.auto_routed], ["a/b", null]);
    old.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
