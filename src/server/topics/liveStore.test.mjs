import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTopicStore, TOPIC_TABLES, TOPICS_SCHEMA_VERSION } from "./store.mjs";
import { createLiveStore, LIVE_TABLES } from "./liveStore.mjs";

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "topics-live-store-"));
  return { path: join(dir, "topics", "state.sqlite"), done: () => rmSync(dir, { recursive: true, force: true }) };
}

/** A store with one project chat and one topic in it. */
function seeded(path, extra = {}) {
  const store = createTopicStore({ path });
  const live = createLiveStore({ store, ...extra });
  live.createThread({ project: "envie", key: "ses_a", liveSessionId: "ses_a", createdBy: "migration" });
  live.createTopic({ id: "t1", project: "envie", threadKey: "ses_a", title: "T", createdBy: "manta" });
  return { store, live };
}

test("the live tables are added to an existing stage-2 file without bumping its version", () => {
  const s = scratch();
  try {
    const store = createTopicStore({ path: s.path });
    store.ensure();
    store.close();
    const again = createTopicStore({ path: s.path });
    const live = createLiveStore({ store: again });
    live.ensure();
    live.ensure();
    const raw = new DatabaseSync(s.path, { readOnly: true });
    assert.equal(raw.prepare("PRAGMA user_version").get().user_version, TOPICS_SCHEMA_VERSION, "no version bump for a new table");
    const tables = raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name);
    for (const t of [...TOPIC_TABLES, ...LIVE_TABLES]) assert.ok(tables.includes(t), t);
    raw.close();
    again.close();
  } finally {
    s.done();
  }
});

test("a box rolled back to the stage-2 release opens the file with the stage-2 store code and keeps planning: nothing refuses it", () => {
  const s = scratch();
  try {
    const { store, live } = seeded(s.path);
    live.setRow({ sessionId: "ses_a", messageId: "m1", topicId: "t1", reason: "chip" });
    store.close();
    // the stage-2 code path: a plain store over the same file, never aware of the live tables
    const old = createTopicStore({ path: s.path });
    old.startRun({ runId: "run_x", version: 1, startedAt: 5 });
    old.savePlanUnit({ runId: "run_x", unitKey: "u", plan: { kind: "chat", threadKey: "ses_a", topics: [{ id: "t2", project: "envie", title: "Two", members: [{ sessionId: "ses_a", messageId: "m2" }] }] } });
    old.finishRun("run_x", { ok: true });
    assert.deepEqual(old.applyRun("run_x"), { applied: 1, failed: [] });
    assert.equal(old.query("SELECT topic_id FROM topic_message WHERE message_id = 'm1'")[0].topic_id, "t1", "the live rows are untouched");
    assert.equal(old.undoRun("run_x").undone, true);
    assert.equal(old.rowCounts().topic >= 1, true);
    old.close();
  } finally {
    s.done();
  }
});

test("every write bumps its thread's revision and schedules ONE announcement per batch", () => {
  const s = scratch();
  try {
    const seen = [];
    const store = createTopicStore({ path: s.path });
    const live = createLiveStore({ store, onChange: (keys) => seen.push(keys) });
    live.createThread({ project: "envie", key: "ses_a", liveSessionId: "ses_a", createdBy: "migration" });
    const r0 = live.revisionOf("ses_a");
    live.createTopic({ id: "t1", project: "envie", threadKey: "ses_a", title: "T", createdBy: "manta" });
    live.setRow({ sessionId: "ses_a", messageId: "m1", topicId: "t1", reason: "chip" });
    live.setTitle("t1", "New");
    assert.equal(live.revisionOf("ses_a"), r0 + 3);
    assert.deepEqual(seen.at(-1), ["ses_a"]);
    assert.equal(live.revisionOf("ses_other"), 0);
    store.close();
  } finally {
    s.done();
  }
});

test("the writer is one transaction: a throw inside it leaves nothing behind", () => {
  const s = scratch();
  try {
    const store = createTopicStore({ path: s.path });
    const live = createLiveStore({ store });
    live.ensure();
    assert.throws(() => store.write((h) => { h.run("INSERT INTO topic_note (topic_id, asked) VALUES ('t','a')"); throw new Error("boom"); }), /boom/);
    assert.equal(live.note("t"), null);
    store.close();
  } finally {
    s.done();
  }
});

test("a membership row written by a person is not replaced by the migration's insert, and a move journal restores exactly", () => {
  const s = scratch();
  try {
    const { store, live } = seeded(s.path);
    live.setRow({ sessionId: "ses_a", messageId: "m1", topicId: "t1", reason: "chip", at: 10 });
    live.addMigrationRow({ sessionId: "ses_a", messageId: "m1", topicId: "t9", at: 20, runId: "r" });
    assert.equal(live.row("ses_a", "m1").topic_id, "t1");
    const prev = live.row("ses_a", "m1");
    const token = live.journalMove({ sessionId: "ses_a", messageId: "m1", from: "t1", to: null, prev: { row: prev, outcomeSeen: null }, at: 30 });
    live.setRow({ sessionId: "ses_a", messageId: "m1", topicId: "", reason: "moved", at: 31 });
    assert.equal(live.applyUndo(token, 40), true);
    assert.deepEqual({ ...live.row("ses_a", "m1") }, { ...prev });
    assert.equal(live.applyUndo(token, 41), false, "once");
    store.close();
  } finally {
    s.done();
  }
});

test("joinWork re-reads in its one write: a message with a row, a job with a link, a done topic or a topic of another thread each refuse the join; otherwise row + job + source land together", () => {
  const s = scratch();
  try {
    const { store, live } = seeded(s.path);
    live.createThread({ project: "ronda", key: "ses_b", liveSessionId: "ses_b", createdBy: "migration" });
    live.createTopic({ id: "t_done", project: "envie", threadKey: "ses_a", title: "D", createdBy: "manta" });
    live.setDone({ id: "t_done", at: 5000, kind: "done" });
    live.createTopic({ id: "t_other", project: "ronda", threadKey: "ses_b", title: "O", createdBy: "manta" });
    const join = (over) => live.joinWork({ sessionId: "ses_a", messageId: "m1", jobId: "j1", topicId: "t1", threadKey: "ses_a", at: 9000, ...over });
    assert.equal(join({ topicId: "t_done" }), "refused");
    assert.equal(join({ topicId: "t_other" }), "refused");
    assert.equal(join({ topicId: "t_missing" }), "refused");
    live.setRow({ sessionId: "ses_a", messageId: "m1", topicId: "t1", reason: "chip" });
    assert.equal(join({}), "message-placed");
    assert.equal(join({ messageId: "m2" }) , "joined");
    assert.deepEqual([live.jobTopic("j1"), live.row("ses_a", "m2").reason, { ...live.jobSource("j1") }], ["t1", "handoff-joined", { session_id: "ses_a", message_id: "m2" }]);
    assert.equal(join({ messageId: "m3" }), "job-placed");
    assert.equal(live.row("ses_a", "m3"), null, "a refused or repeated join writes nothing");
    store.close();
  } finally {
    s.done();
  }
});

test("joinJob links ONE job to the topic and writes no message row and no launching-message source; a link that exists, a done topic, another thread's topic or a missing one refuse it", () => {
  const s = scratch();
  try {
    const { store, live } = seeded(s.path);
    live.createThread({ project: "ronda", key: "ses_b", liveSessionId: "ses_b", createdBy: "migration" });
    live.createTopic({ id: "t_done", project: "envie", threadKey: "ses_a", title: "D", createdBy: "manta" });
    live.setDone({ id: "t_done", at: 5000, kind: "done" });
    live.createTopic({ id: "t_other", project: "ronda", threadKey: "ses_b", title: "O", createdBy: "manta" });
    const join = (over) => live.joinJob({ jobId: "j1", topicId: "t1", threadKey: "ses_a", at: 9000, ...over });
    for (const topicId of ["t_done", "t_other", "t_missing"]) assert.equal(join({ topicId }), "refused", topicId);
    assert.equal(live.jobTopic("j1"), null);
    assert.equal(join({}), "joined");
    assert.equal(live.jobTopic("j1"), "t1");
    assert.equal(live.jobSource("j1"), null);
    assert.equal(join({ topicId: "t_done" }), "job-placed", "a job that already has a link is never moved");
    assert.equal(live.jobTopic("j1"), "t1");
    store.close();
  } finally {
    s.done();
  }
});
