// A tracker pass at the size of the live history (spec 2026-12-20-fix-design-tracker-pass-freeze §5): every read of the event log by item that a pass issues is
// answered from the item's own index entries, and the pass itself is quick. A statement the planner answers from another index (`item_event_kind`) walks every event
// of that kind for each item: on the live store that was 6 million JSON reads and a 15 s freeze of the whole server, every pass.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequestStore } from "../requests/store.mjs";
import { createDeliveryJournal } from "../requests/delivery.mjs";
import { requestTitleOfChild, sourceMessageOfChild } from "../topics/requestFacts.mjs";
import { createTrackerEngine } from "./engine.mjs";
import { seq } from "../work/scaleFixture.mjs";
import { planOf, unkeyedLookups } from "../work/queryPlan.mjs";

const NOW = 1_800_000_000_000;
const P = "proj-1";
const ENDED = 4_000; // the live store had 2,630 ended dispatch rows and 2,358 work-ended events; the cost of a pass without the index is their product, so a larger one shows it sooner
const LABELLED = 3_000; // of them, the ones whose label is still open
const HELD = 150;
const LOOKED_AT = 1_000;

/** A request store holding a tracker's history at about the live size, built with set-based statements. Every ended task's end was already looked at (`end-checked`). */
function trackerStore(path) {
  const store = createRequestStore({ path, now: () => NOW });
  const h = store.trackerHandle();
  const items = ENDED + HELD;
  h.tx(() => {
    h.run("INSERT INTO label(id,project_slug,name,handlers,next) VALUES ('lab_1',?,'L1','[\"h1\"]','[]')", P);
    h.run(`${seq(items)} INSERT INTO item(id,project_slug,number,title,why,filer_kind,filer_id,state_category,suggested,dedupe_key,created_at,updated_at,held)
      SELECT 'itm_'||n, '${P}', n, 'Item '||n, 'why', CASE WHEN n>${LABELLED} AND n<=${ENDED} THEN 'agent' ELSE 'box' END, 'launch', 'open', '{}', 'k'||n, ${NOW} - n*60000, ${NOW} - n*30000,
        CASE WHEN n<=${ENDED} THEN NULL WHEN n%3=0 THEN '{"reason":"stuck","text":"x","manta":{"leadAt":1}}' WHEN n%3=1 THEN '{"reason":"scope","text":"x","labelId":"lab_1","round":1}' ELSE '{"reason":"scope","text":"x"}' END FROM c`);
    h.run(`${seq(ENDED)} INSERT INTO dispatch(id,item_id,label_id,round,state,handler,job_id,session_id,message_id,completion_message_id,next_at)
      SELECT 'dsp_'||n, 'itm_'||n, 'lab_1', 1, 'ended', 'h1', 'job_'||n, 'ses_'||n, 'm'||n, 'c'||n, ${NOW} FROM c`);
    // the label stays open on the first LABELLED (their ends are looked at on every pass); the rest closed with a code version
    h.run(`${seq(LABELLED)} INSERT INTO item_label(item_id,label_id,round,added_at) SELECT 'itm_'||n, 'lab_1', 1, ${NOW} FROM c`);
    h.run(`${seq(ENDED)} INSERT INTO item_event(item_id,kind,actor,data,at) SELECT 'itm_'||n, 'work-ended', '{}', '{"jobId":"job_'||n||'","status":"failed","error":"'||replace(hex(zeroblob(1500)),'00','x')||'"}', ${NOW} - n FROM c`);
    h.run(`${seq(ENDED)} INSERT INTO item_event(item_id,kind,actor,data,at) SELECT 'itm_'||n, 'end-checked', '{}', '{"dispatchId":"dsp_'||n||'","jobId":"job_'||n||'"}', ${NOW} - n FROM c`);
    h.run(`${seq(ENDED)} INSERT INTO item_event(item_id,kind,actor,data,at) SELECT 'itm_'||n, 'handler-owed', '{}', '{"dispatchId":"dsp_'||n||'"}', ${NOW} - n FROM c WHERE n%2=0`);
    h.run(`${seq(ENDED)} INSERT INTO item_event(item_id,kind,actor,data,at) SELECT 'itm_'||n, 'handler-settled', '{}', '{"dispatchId":"dsp_'||n||'"}', ${NOW} - n FROM c WHERE n%2=0`);
    h.run(`${seq(ENDED)} INSERT INTO item_event(item_id,kind,actor,data,at) SELECT 'itm_'||n, 'code-version', '{}', '{"commitSha":"abc'||n||'"}', ${NOW} - n FROM c WHERE n>${LABELLED}`);
    h.run(`${seq(HELD)} INSERT INTO item_event(item_id,kind,actor,data,at) SELECT 'itm_'||(n+${ENDED}), 'held', '{}', '{"reason":"scope"}', ${NOW} - n FROM c`);
    h.run(`${seq(HELD)} INSERT INTO item_event(item_id,kind,actor,data,at) SELECT 'itm_'||(n+${ENDED}), 'work-started', '{}', '{}', ${NOW} - n FROM c WHERE n%2=0`);
    // finished items whose noted lines were already looked at: each pass must skip them without a transaction of its own
    h.run(`${seq(LOOKED_AT)} INSERT INTO item(id,project_slug,number,title,why,filer_kind,filer_id,state_category,suggested,dedupe_key,created_at,updated_at)
      SELECT 'itm_done_'||n, '${P}', n+${items}, 'Done '||n, 'why', 'agent', 'a', 'done', '{}', 'd'||n, ${NOW}, ${NOW} FROM c`);
    h.run(`${seq(LOOKED_AT)} INSERT INTO item_event(item_id,kind,actor,data,at) SELECT 'itm_done_'||n, 'commented', '{}', '{"text":"x","finding":"f"}', ${NOW} FROM c`);
    h.run(`${seq(LOOKED_AT)} INSERT INTO item_event(item_id,kind,actor,data,at) SELECT 'itm_done_'||n, 'look-filed', '{}', '{}', ${NOW} FROM c`);
  });
  return store;
}

/** The tracker's own handle, recording every statement it is asked to run. */
function recording(store, seen, count) {
  return {
    ...store,
    trackerHandle() {
      const h = store.trackerHandle();
      const note = (fn) => (sql, ...args) => { seen.add(sql); return fn(sql, ...args); };
      return { ...h, tx: (fn) => { count.tx += 1; return h.tx(fn); }, get: note(h.get), all: note(h.all), run: note(h.run) };
    },
  };
}

/** One tracker pass with every dependency stubbed (nothing is launched, asked or read from opencode). */
async function onePass(t) {
  const dir = mkdtempSync(join(tmpdir(), "manta-tracker-plans-"));
  const store = trackerStore(join(dir, "state.sqlite"));
  const seen = new Set(), count = { tx: 0 };
  const engine = createTrackerEngine({
    requestStore: recording(store, seen, count), setup: async () => ({ labels: [], rules: [] }), now: () => NOW, autoKick: false, landed: async () => false,
    setTimer: () => ({ unref() {} }), clearTimer: () => {}, log: { warn() {} },
  });
  t.after(() => { engine.stop(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const started = performance.now();
  await engine.tick();
  return { store, seen, tx: count.tx, ms: performance.now() - started };
}

test("every read of the event log by item that a tracker pass issues starts from the item's index entries", async (t) => {
  const { store, seen } = await onePass(t);
  const statements = Object.fromEntries([...seen].filter((sql) => /\bitem_event\b/.test(sql)).map((sql, n) => [`#${n} ${sql.replace(/\s+/g, " ").slice(0, 110)}`, sql]));
  // the fixture must make the pass reach the statements this guard exists for: a pass that stops reaching one is a hole in the guard, not a pass
  for (const [what, fragment] of Object.entries({
    retryStrandedEnds: "kind='end-checked'", settleHandlerEnds: "kind='handler-settled'", shipCandidates: "e.kind='code-version'",
    lapseHolds: "kind='held' ORDER BY seq DESC", lapseHoldsLead: "seq>? AND (kind IN ('state-set'", lapseHoldsWork: "kind='work-started' OR",
    lastSeq: "SELECT COALESCE(MAX(seq),0)",
  })) assert.ok(Object.keys(statements).some((name) => statements[name].includes(fragment)), `the pass no longer issues ${what} (${fragment})`);
  assert.deepEqual(unkeyedLookups(store.trackerHandle(), statements, { table: "item_event", column: "item_id" }), []);
});

test("the guard reports a lookup by item that the planner answers from another index, and nothing else", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE item_event(seq INTEGER PRIMARY KEY, item_id TEXT, kind TEXT, at INTEGER, data TEXT);
    CREATE INDEX item_event_kind ON item_event(kind, at);`);
  const statements = {
    aliased: "SELECT 1 FROM item d WHERE EXISTS (SELECT 1 FROM item_event e INDEXED BY item_event_kind WHERE e.item_id=d.id AND e.kind='x')",
    plain: "SELECT * FROM item_event WHERE item_id=? AND kind='x'",
    notByItem: "SELECT * FROM item_event WHERE kind='x' AND at>?",
    rowid: "SELECT * FROM item_event WHERE seq=?",
  };
  db.exec("CREATE TABLE item(id TEXT)");
  const found = unkeyedLookups(db, statements, { table: "item_event", column: "item_id" });
  assert.deepEqual([...new Set(found.map((f) => f.split(":")[0]))], ["aliased", "plain"], found.join("\n"));
  db.exec("CREATE INDEX item_event_item_kind ON item_event(item_id, kind, seq)");
  const { aliased, ...unforced } = statements; // (the aliased one forces the other index by name: it stays reported)
  assert.deepEqual(unkeyedLookups(db, unforced, { table: "item_event", column: "item_id" }), []);
});

test("one tracker pass over a live-sized history takes well under the freeze it used to cause", async (t) => {
  const { ms } = await onePass(t);
  assert.ok(ms < 2_000, `a pass took ${Math.round(ms)} ms (the live store took 15 s before the index)`);
});

test("a pass opens no transaction for a finished item whose lines were already looked at", async (t) => {
  const { tx } = await onePass(t);
  assert.ok(tx < LOOKED_AT, `${tx} transactions for ${LOOKED_AT} such items (each one reads the whole store again)`);
});

/** A store opened by the real code (request store and delivery journal), in a folder of its own. */
function openedStore(t) {
  const dir = mkdtempSync(join(tmpdir(), "manta-lookup-plans-"));
  const path = join(dir, "state.sqlite");
  const store = createRequestStore({ path, now: () => NOW });
  const journal = createDeliveryJournal(store, path);
  journal.get("job", "none");
  t.after(() => { journal.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { path, store, journal };
}

/** The statements prepared while `fn` runs. */
function preparedBy(t, fn) {
  const seen = [];
  const prepare = DatabaseSync.prototype.prepare;
  const mock = t.mock.method(DatabaseSync.prototype, "prepare", function (sql) { seen.push(sql); return prepare.call(this, sql); });
  try { fn(); } finally { mock.mock.restore(); }
  return seen;
}

test("the launch, title and report look-ups of a task search their session's index", (t) => {
  const { path, journal } = openedStore(t);
  const launchLookUps = (read) => preparedBy(t, () => read("ses_x", { path })).filter((sql) => /FROM operation o/.test(sql));
  const reportLookUps = preparedBy(t, () => journal.jobsOfChild("ses_x"));
  const db = new DatabaseSync(path, { readOnly: true });
  t.after(() => db.close());
  for (const [what, sqls, index] of [
    ["launch", launchLookUps(sourceMessageOfChild), "SEARCH o USING INDEX operation_child (child_session_id=?)"],
    ["title", launchLookUps(requestTitleOfChild), "SEARCH o USING INDEX operation_child (child_session_id=?)"],
    ["report", reportLookUps, "SEARCH request_delivery USING INDEX request_delivery_job_child (<expr>=?)"],
  ]) {
    assert.equal(sqls.length, 1, `${what}: one statement`);
    const plan = planOf(db, sqls[0]);
    assert.ok(plan.includes(index), `${what}: ${plan.join(" | ")}`);
  }
});

test("a store made before the session indexes gets both on first open, and a second open changes nothing", (t) => {
  const { path, store, journal } = openedStore(t);
  journal.close(); store.close();
  const raw = (fn) => { const db = new DatabaseSync(path); try { return fn(db); } finally { db.close(); } };
  raw((db) => db.exec("DROP INDEX IF EXISTS operation_child; DROP INDEX IF EXISTS request_delivery_job_child"));
  const schema = () => raw((db) => ({ version: db.prepare("PRAGMA schema_version").get().schema_version, indexes: db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name IN ('operation_child','request_delivery_job_child') ORDER BY name").all().map((r) => r.name) }));
  const open = () => { const s = createRequestStore({ path, now: () => NOW }), j = createDeliveryJournal(s, path); j.get("job", "none"); j.close(); s.close(); return schema(); };
  assert.deepEqual(schema().indexes, []);
  const first = open();
  assert.deepEqual(first.indexes, ["operation_child", "request_delivery_job_child"]);
  assert.deepEqual(open(), first);
});

/** The tracker's two queries for finished tasks that still owe something, as a pass issues them (from a pass over `store`). */
async function endedQueries(t, store) {
  const seen = new Set();
  const engine = createTrackerEngine({
    requestStore: recording(store, seen, { tx: 0 }), setup: async () => ({ labels: [], rules: [] }), now: () => NOW, autoKick: false, landed: async () => false,
    setTimer: () => ({ unref() {} }), clearTimer: () => {}, log: { warn() {} },
  });
  t.after(() => engine.stop());
  await engine.tick();
  const only = (fragment) => {
    const found = [...seen].filter((sql) => sql.includes(fragment));
    assert.equal(found.length, 1, `one statement with ${fragment}`);
    return found[0];
  };
  return { settle: only("e.kind='handler-settled'"), stranded: only("e.kind='end-checked'") };
}

test("neither query for finished tasks walks them all by state: both start from the open items", async (t) => {
  const { store } = openedStore(t);
  for (const [what, sql] of Object.entries(await endedQueries(t, store))) {
    const plan = planOf(store.trackerHandle(), sql);
    assert.ok(!plan.some((step) => step.includes("dispatch_state")), `${what}: ${plan.join(" | ")}`);
    assert.ok(plan.some((step) => /^SEARCH d USING INDEX \S+ \(item_id=\?\)$/.test(step)), `${what}: ${plan.join(" | ")}`);
  }
});

// The two queries as they were before they started from the items: the rows, and their order, must not change.
const ENDED_OF_OPEN_ITEM = `FROM dispatch d JOIN item i ON i.id=d.item_id WHERE d.state='ended' AND d.handler<>'manta' AND i.held IS NULL AND i.state_category IN ('open','active')
  AND EXISTS (SELECT 1 FROM item_label il WHERE il.item_id=d.item_id AND il.label_id=d.label_id AND il.round=d.round AND il.removed_at IS NULL)`;
const BEFORE = {
  settle: `SELECT d.id AS id ${ENDED_OF_OPEN_ITEM}
    AND EXISTS (SELECT 1 FROM item_event e WHERE e.item_id=d.item_id AND e.kind='handler-owed' AND json_extract(e.data,'$.dispatchId')=d.id)
    AND NOT EXISTS (SELECT 1 FROM item_event e WHERE e.item_id=d.item_id AND e.kind='handler-settled' AND json_extract(e.data,'$.dispatchId')=d.id)`,
  stranded: `SELECT d.* ${ENDED_OF_OPEN_ITEM}
    AND EXISTS (SELECT 1 FROM item_event e WHERE e.item_id=d.item_id AND e.kind='work-ended' AND json_extract(e.data,'$.jobId')=d.job_id AND json_extract(e.data,'$.status')='failed')
    AND NOT EXISTS (SELECT 1 FROM item_event e WHERE e.item_id=d.item_id AND e.kind='end-checked' AND json_extract(e.data,'$.dispatchId')=d.id AND json_extract(e.data,'$.jobId')=d.job_id)`,
};

test("the queries for finished tasks give the same rows in the same order as before", async (t) => {
  const { store } = openedStore(t);
  const now = await endedQueries(t, store);
  const h = store.trackerHandle();
  h.tx(() => {
    h.run("INSERT INTO label(id,project_slug,name,handlers,next) VALUES ('lab_1',?,'L1','[]','[]'),('lab_2',?,'L2','[]','[]')", P, P);
    let number = 0;
    const item = (id, state = "open", held = null) => h.run("INSERT INTO item(id,project_slug,number,title,why,filer_kind,filer_id,state_category,suggested,dedupe_key,created_at,updated_at,held) VALUES (?,?,?,'t','w','box','b',?,'{}',?,?,?,?)", id, P, ++number, state, id, NOW, NOW, held);
    const event = (itemId, kind, data) => h.run("INSERT INTO item_event(item_id,kind,actor,data,at) VALUES (?,?,'{}',?,?)", itemId, kind, JSON.stringify(data), NOW);
    /** One round of a label on an item that ended: it owes its handler decision and its run failed. */
    const ended = (id, itemId, { label = "lab_1", round = 1, state = "ended", handler = "h1", nextAt = 100, removed = false } = {}) => {
      h.run("INSERT INTO dispatch(id,item_id,label_id,round,state,handler,job_id,session_id,message_id,completion_message_id,next_at) VALUES (?,?,?,?,?,?,?,'s','m','c',?)", id, itemId, label, round, state, handler, `job_${id}`, nextAt);
      h.run("INSERT INTO item_label(item_id,label_id,round,added_at,removed_at) VALUES (?,?,?,?,?)", itemId, label, round, NOW, removed ? NOW : null);
      event(itemId, "handler-owed", { dispatchId: id });
      event(itemId, "work-ended", { jobId: `job_${id}`, status: "failed" });
    };
    // made in this order, so rows sharing a time are told apart by the order they were written in
    for (const [id, state, held] of [["open", "open"], ["active", "active"], ["held", "open", '{"reason":"stuck"}'], ["done", "done"], ["dropped", "dropped"], ["rounds", "open"], ["unlabelled", "open"], ["settled", "open"], ["checked", "open"], ["manta", "open"], ["running", "open"], ["two", "open"]]) item(id, state, held);
    ended("d_open", "open", { nextAt: 300 });
    ended("d_active", "active", { nextAt: 100 });
    ended("d_held", "held");
    ended("d_done", "done");
    ended("d_dropped", "dropped");
    ended("d_round1", "rounds", { removed: true });
    ended("d_round2", "rounds", { round: 2, nextAt: 200 });
    ended("d_unlabelled", "unlabelled", { removed: true });
    ended("d_settled", "settled");
    event("settled", "handler-settled", { dispatchId: "d_settled" });
    ended("d_checked", "checked", { nextAt: 50 });
    event("checked", "end-checked", { dispatchId: "d_checked", jobId: "job_d_checked" });
    ended("d_manta", "manta", { handler: "manta" });
    ended("d_running", "running", { state: "launched" });
    ended("d_two_b", "two", { label: "lab_2", nextAt: 100 });
    ended("d_two_a", "two", { nextAt: 100 });
  });
  const expected = {
    settle: ["d_checked", "d_active", "d_two_b", "d_two_a", "d_round2", "d_open"],
    stranded: ["d_active", "d_settled", "d_two_b", "d_two_a", "d_round2", "d_open"],
  };
  for (const what of ["settle", "stranded"]) {
    const rows = h.all(now[what]);
    assert.deepEqual(rows, h.all(BEFORE[what]), what);
    assert.deepEqual(rows.map((r) => r.id), expected[what], what);
  }
});
