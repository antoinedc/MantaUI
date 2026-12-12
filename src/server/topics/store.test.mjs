import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTopicStore, TOPIC_TABLES, TopicStoreError } from "./store.mjs";

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "topics-store-"));
  return { dir, path: join(dir, "topics", "state.sqlite"), done: () => rmSync(dir, { recursive: true, force: true }) };
}
const topic = (id, over = {}) => ({ id, project: "envie", title: `Topic ${id}`, members: [{ sessionId: "ses_a", messageId: `msg_${id}_1` }, { sessionId: "ses_a", messageId: `msg_${id}_2` }], ...over });
const chatUnit = (topics, over = {}) => ({ kind: "chat", threadKey: "ses_a", topics, ...over });

function seedRun(store, runId, units, { startedAt = 1000 } = {}) {
  store.startRun({ runId, version: 1, startedAt });
  for (const [unitKey, plan] of Object.entries(units)) store.savePlanUnit({ runId, unitKey, plan, inputHash: `h_${unitKey}` });
}

test("construction creates nothing; the first use creates the file with 0600 inside a 0700 folder and every table", () => {
  const s = scratch();
  try {
    const store = createTopicStore({ path: s.path });
    assert.equal(existsSync(s.path), false, "lazy");
    store.ensure();
    assert.equal(statSync(s.path).mode & 0o777, 0o600);
    assert.equal(statSync(join(s.dir, "topics")).mode & 0o777, 0o700);
    assert.deepEqual(Object.keys(store.rowCounts()), [...TOPIC_TABLES]);
    const raw = new DatabaseSync(s.path, { readOnly: true });
    assert.equal(raw.prepare("PRAGMA user_version").get().user_version, 1);
    const idx = raw.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map((r) => r.name);
    for (const want of ["topic_message_topic", "topic_project_done", "topic_migration_unit_state"]) assert.ok(idx.includes(want), want);
    raw.close();
    store.close();
  } finally {
    s.done();
  }
});

test("a newer version and a file that is not a database are refused and left exactly as they were", () => {
  const s = scratch();
  try {
    createTopicStore({ path: s.path }).ensure();
    const raw = new DatabaseSync(s.path);
    raw.exec("PRAGMA user_version=2");
    raw.close();
    assert.throws(() => createTopicStore({ path: s.path }).ensure(), (e) => e instanceof TopicStoreError && e.code === "unsupported_version");

    const junk = join(s.dir, "junk.sqlite");
    writeFileSync(junk, "this is not a database at all, just text that must survive");
    assert.throws(() => createTopicStore({ path: junk }).ensure(), (e) => e instanceof TopicStoreError && e.code === "unreadable");
    assert.equal(readFileSync(junk, "utf8"), "this is not a database at all, just text that must survive");

    // a real database of somebody else's is not a blank topic store either
    const foreign = join(s.dir, "foreign.sqlite");
    const f = new DatabaseSync(foreign);
    f.exec("CREATE TABLE other (x)");
    f.close();
    assert.throws(() => createTopicStore({ path: foreign }).ensure(), (e) => e.code === "unreadable");
  } finally {
    s.done();
  }
});

test("applyRun writes each unit in its own transaction: a throw inside unit k rolls back unit k only", () => {
  const s = scratch();
  try {
    const store = createTopicStore({ path: s.path });
    // the second unit's topic carries a title that cannot be stored (NOT NULL), after one good row of its own was written
    seedRun(store, "run1", {
      u1: chatUnit([topic("top_1")]),
      u2: chatUnit([topic("top_2a"), topic("top_2b", { title: null })]),
      u3: chatUnit([topic("top_3")]),
    });
    const r = store.applyRun("run1", { at: 5000 });
    assert.equal(r.applied, 2);
    assert.deepEqual(r.failed.map((f) => f.unitKey), ["u2"]);
    assert.deepEqual(store.query("SELECT id FROM topic ORDER BY id").map((t) => t.id), ["top_1", "top_3"], "nothing of the failed unit stayed, not even its first topic");
    assert.equal(store.query("SELECT count(*) AS n FROM topic_message WHERE topic_id LIKE 'top_2%'")[0].n, 0);
    const states = Object.fromEntries(store.unitsOfRun("run1").map((u) => [u.unitKey, u.state]));
    assert.deepEqual(states, { u1: "applied", u2: "failed", u3: "applied" });
    assert.equal(store.latestRun({ runId: "run1" }).mode, "apply");
    store.close();
  } finally {
    s.done();
  }
});

test("a project chat is written before the topics that name it, and a re-apply changes nothing", () => {
  const s = scratch();
  try {
    const store = createTopicStore({ path: s.path });
    seedRun(store, "run1", { chat1: chatUnit([topic("top_1")]), "thread:envie": { kind: "thread", project: "envie", key: "ses_a", liveSessionId: "ses_live" } });
    store.applyRun("run1");
    const before = store.rowCounts();
    assert.equal(before.project_thread, 1);
    store.applyRun("run1");
    assert.deepEqual(store.rowCounts(), before);
    assert.equal(store.query("SELECT thread_key FROM topic WHERE id='top_1'")[0].thread_key, "ses_a");
    store.close();
  } finally {
    s.done();
  }
});

test("undoRun deletes what the run added but keeps a membership the founder changed and the topic that holds it", () => {
  const s = scratch();
  try {
    const store = createTopicStore({ path: s.path });
    seedRun(store, "run1", {
      u1: chatUnit([topic("top_1"), topic("top_2", { sourceSessions: ["ses_old"], members: [] })]),
      "thread:envie": { kind: "thread", project: "envie", key: "ses_a", liveSessionId: "ses_a" },
    });
    store.applyRun("run1");
    assert.ok(store.rowCounts().topic_message === 2 && store.rowCounts().topic_source === 1);
    // the founder moves one message of top_1 into top_2 (a journal row and a membership whose reason is "moved")
    const raw = new DatabaseSync(s.path);
    raw.prepare("INSERT INTO topic_move (session_id, message_id, from_topic, to_topic, at, by) VALUES (?,?,?,?,?,?)").run("ses_a", "msg_top_1_2", "top_1", "top_2", 9000, "user");
    raw.prepare("UPDATE topic_message SET topic_id='top_2', reason='moved' WHERE message_id='msg_top_1_2'").run(); // the row keeps its run id: only its reason says a person moved it
    raw.close();

    const r = store.undoRun("run1");
    assert.equal(r.undone, true);
    assert.deepEqual(store.query("SELECT message_id, topic_id, reason FROM topic_message"), [{ message_id: "msg_top_1_2", topic_id: "top_2", reason: "moved" }]);
    assert.deepEqual(store.query("SELECT id FROM topic ORDER BY id").map((t) => t.id), ["top_2"], "only the topic that still holds the moved message stays");
    assert.equal(store.rowCounts().topic_source, 0);
    assert.equal(store.rowCounts().project_thread, 1, "the chat stays: the remaining topic names it");
    assert.equal(store.latestRun({ runId: "run1" }).mode, "undone");
    assert.equal(store.rowCounts().topic_move, 1, "the journal of the founder's move is not the run's to delete");
    const after = store.rowCounts();
    assert.deepEqual(store.undoRun("run1"), { undone: false, removed: {} }, "undoing twice is a no-op");
    assert.deepEqual(store.rowCounts(), after);
    assert.throws(() => store.applyRun("run1"), (e) => e.code === "invalid_state", "an undone run is not applied again");
    store.close();
  } finally {
    s.done();
  }
});

test("applying and undoing a run with nothing moved leaves no row of that run at all; a run that only planned is just marked", () => {
  const s = scratch();
  try {
    const store = createTopicStore({ path: s.path });
    const empty = store.rowCounts();
    seedRun(store, "plan-only", { u1: chatUnit([topic("top_p")]) });
    store.undoRun("plan-only");
    assert.equal(store.latestRun({ runId: "plan-only" }).mode, "undone");
    assert.deepEqual({ ...store.rowCounts(), topic_migration: 0, topic_migration_unit: 0 }, { ...empty, topic_migration: 0, topic_migration_unit: 0 });

    seedRun(store, "run2", { u1: chatUnit([topic("top_1")]), t: { kind: "thread", project: "envie", key: "ses_a" } }, { startedAt: 2000 });
    store.applyRun("run2");
    store.undoRun("run2");
    const c = store.rowCounts();
    for (const t of ["topic", "topic_message", "topic_source", "topic_outcome", "topic_link", "project_thread"]) assert.equal(c[t], 0, t);
    store.close();
  } finally {
    s.done();
  }
});

test("a membership the founder owns is not overwritten when a run is applied again", () => {
  const s = scratch();
  try {
    const store = createTopicStore({ path: s.path });
    seedRun(store, "run1", { u1: chatUnit([topic("top_1")]) });
    store.applyRun("run1");
    const raw = new DatabaseSync(s.path);
    raw.prepare("UPDATE topic_message SET topic_id='top_x', reason='moved', run_id=NULL WHERE message_id='msg_top_1_1'").run();
    raw.close();
    store.applyRun("run1");
    assert.equal(store.query("SELECT topic_id FROM topic_message WHERE message_id='msg_top_1_1'")[0].topic_id, "top_x");
    store.close();
  } finally {
    s.done();
  }
});

test("pruneRuns keeps the 5 newest runs and their units, and never an applied one", () => {
  const s = scratch();
  try {
    const store = createTopicStore({ path: s.path });
    for (let i = 1; i <= 8; i++) seedRun(store, `run${i}`, { u1: chatUnit([topic(`top_${i}`)]) }, { startedAt: i * 1000 });
    store.applyRun("run1");
    assert.equal(store.pruneRuns(5), 2, "run2 and run3 go; run1 was applied and stays");
    assert.deepEqual(store.query("SELECT run_id FROM topic_migration ORDER BY started_at").map((r) => r.run_id), ["run1", "run4", "run5", "run6", "run7", "run8"]);
    assert.equal(store.query("SELECT count(*) AS n FROM topic_migration_unit WHERE run_id IN ('run2','run3')")[0].n, 0);
    store.close();
  } finally {
    s.done();
  }
});

test("latestRun, unfinishedRun and previousUnit tell runs apart", () => {
  const s = scratch();
  try {
    const store = createTopicStore({ path: s.path });
    assert.equal(store.latestRun(), null);
    seedRun(store, "a", { u1: chatUnit([topic("top_1")]) }, { startedAt: 1000 });
    store.finishRun("a", { totals: 1 }, 1500);
    seedRun(store, "b", { u1: chatUnit([topic("top_1")]) }, { startedAt: 2000 });
    assert.equal(store.unfinishedRun().runId, "b");
    assert.equal(store.latestRun().runId, "b");
    assert.equal(store.latestRun({ finishedOnly: true }).runId, "a");
    assert.deepEqual(store.latestRun({ runId: "a" }).report, { totals: 1 });
    assert.equal(store.previousUnit("u1", { exceptRunId: "b" }).runId, "a");
    assert.equal(store.previousUnit("u1", { exceptRunId: "a" }).runId, "b");
    assert.equal(store.previousUnit("nope"), null);
    assert.throws(() => store.finishRun("missing", {}), (e) => e.code === "not_found");
    store.close();
  } finally {
    s.done();
  }
});

test("model usage is booked per day and survives a reopen", () => {
  const s = scratch();
  try {
    const a = createTopicStore({ path: s.path });
    assert.deepEqual(a.modelUsage("2026-12-10"), { calls: 0, inTokens: 0, outTokens: 0 });
    a.addModelUsage("2026-12-10", { calls: 2, inTokens: 1000, outTokens: 200 });
    a.addModelUsage("2026-12-10", { calls: 1, inTokens: 500, outTokens: 100 });
    a.addModelUsage("2026-12-11", { calls: 7, inTokens: 1, outTokens: 1 });
    a.close();
    const b = createTopicStore({ path: s.path });
    assert.deepEqual(b.modelUsage("2026-12-10"), { calls: 3, inTokens: 1500, outTokens: 300 });
    assert.equal(b.modelUsage("2026-12-11").calls, 7);
    b.close();
  } finally {
    s.done();
  }
});
