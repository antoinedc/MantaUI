// A summary keeps each chat's STORED part until that chat's revision moves (or another process writes the file). Every write to a table the
// summary reads must therefore show in the next one; tasks, questions, running turns and the clock are read every time.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { makeLive, job, NOW, HOUR, DAY } from "./liveKit.mjs";

const run = async (spec, fn) => {
  const w = makeLive(spec);
  try {
    await fn(w);
  } finally {
    w.close();
  }
};
const summaries = async (w) => (await w.engine.core.summaries(w.live.threadByKey("ses_chat"))).list;
const one = async (w, id = "t_a") => (await summaries(w)).find((t) => t.id === id);

/** `write` shows in the next summary: read (and keep) before, write, read again. */
const shows = (name, write, look, expected, before = () => {}) =>
  test(`kept summary: ${name} shows in the next one`, () =>
    run({ jobs: [job("j1", { status: "running" })] }, async (w) => {
      w.topic("t_a", { messages: ["m1"], at: NOW - 5 * HOUR });
      before(w);
      await summaries(w);
      write(w);
      assert.deepEqual(await look(w), expected);
    }));

const count = async (w) => (await summaries(w)).length;
const field = (key) => async (w) => (await one(w))[key];
shows("a new topic", (w) => w.topic("t_b"), count, 2);
shows("a title", (w) => w.live.setTitle("t_a", "Renamed"), field("title"), "Renamed");
shows("a touch", (w) => w.live.touch("t_a", NOW), field("updatedAt"), NOW);
shows("a Done mark", (w) => w.live.setDone({ id: "t_a", at: NOW, kind: "done" }), field("status"), "done");
shows("a seen outcome", (w) => w.live.markSeen("ses_chat", NOW - 3 * DAY, ["t_a"], NOW - 3 * DAY), field("older"), true, (w) => w.live.setDone({ id: "t_a", at: NOW - 4 * HOUR, kind: "done" }));
shows("an outcome", (w) => w.live.saveOutcome({ id: "t_a", asked: "A?", conclusion: "Yes", startedAt: 1, endedAt: 2 }), async (w) => (await one(w)).outcome?.conclusion, "Yes", (w) => w.live.setDone({ id: "t_a", at: NOW, kind: "done" }));
shows("a note", (w) => w.live.saveNote("t_a", { asked: "What was asked", whereItStood: null }), async (w) => (await one(w)).outcome?.asked, "What was asked", (w) => {
  w.live.setDone({ id: "t_a", at: NOW, kind: "done" });
  w.live.saveOutcome({ id: "t_a", asked: null, conclusion: "c", startedAt: 1, endedAt: 2 });
  w.store.write((h) => h.run("UPDATE topic_outcome SET asked = NULL"));
});
shows("a posted outcome", (w) => w.live.settlePost({ topicId: "t_a", kind: "outcome", state: "posted", attempts: 1 }), async (w) => (await one(w)).outcome.messageId, "msg_post", (w) => {
  w.live.setDone({ id: "t_a", at: NOW, kind: "done" });
  w.live.saveOutcome({ id: "t_a", asked: "a", conclusion: "c", startedAt: 1, endedAt: 2 });
  w.live.beginPost({ topicId: "t_a", kind: "outcome", messageId: "msg_post" });
});
shows("a message", (w) => w.live.setRow({ sessionId: "ses_chat", messageId: "m2", topicId: "t_a", reason: "manta", at: NOW }), field("messageCount"), 2);
shows("a migration row", (w) => w.live.addMigrationRow({ sessionId: "ses_chat", messageId: "m2", topicId: "t_a", at: NOW, runId: "r" }), field("messageCount"), 2);
let token;
shows("an undone move", (w) => w.live.applyUndo(token), field("messageCount"), 1, (w) => {
  token = w.live.journalMove({ sessionId: "ses_chat", messageId: "m9", from: "", to: "t_a", prev: { row: null } });
  w.live.setRow({ sessionId: "ses_chat", messageId: "m9", topicId: "t_a", reason: "user", at: NOW });
});
shows("a hold", (w) => w.live.addHold({ topicId: "t_a", kind: "ask", text: "Which?", sourceRef: "s1" }), async (w) => (await one(w)).waiting?.text, "Which?");
shows("a cleared hold", (w) => w.live.clearHold({ topicId: "t_a", sourceRef: "s1" }), field("waiting"), null, (w) => w.live.addHold({ topicId: "t_a", kind: "ask", text: "Which?", sourceRef: "s1" }));
shows("a linked task", (w) => w.live.linkJob("j1", "t_a", NOW), async (w) => (await one(w)).work.map((x) => x.key), ["j1"]);
shows("links", (w) => w.live.replaceLinks("t_a", "forge", [{ kind: "pr", url: "https://x/1", label: "PR" }]), async (w) => (await one(w)).outcome.links.map((l) => l.url), ["https://x/1"], (w) => {
  w.live.setDone({ id: "t_a", at: NOW, kind: "done" });
  w.live.saveOutcome({ id: "t_a", asked: "a", conclusion: "c", startedAt: 1, endedAt: 2 });
});

test("kept summary: a sorting run's apply and undo show in the next one", () =>
  run({}, async (w) => {
    await summaries(w);
    w.store.startRun({ runId: "r1", version: 1, startedAt: NOW });
    w.store.savePlanUnit({ runId: "r1", unitKey: "u", plan: { kind: "chat", threadKey: "ses_chat", topics: [{ id: "t_m", project: "envie", title: "Sorted", members: [], sourceSessions: ["ses_old"] }] } });
    w.store.applyRun("r1");
    assert.deepEqual((await summaries(w)).map((t) => [t.id, t.source?.sessionId]), [["t_m", "ses_old"]]);
    w.store.undoRun("r1");
    assert.deepEqual(await summaries(w), []);
  }));

test("kept summary: a deleted source and another process's write show in the next one", () =>
  run({}, async (w) => {
    w.topic("t_a");
    w.store.write((h) => h.run("INSERT INTO topic_source (session_id, topic_id) VALUES ('ses_old', 't_a')"));
    w.live.touch("t_a", NOW);
    assert.equal((await one(w)).source.sessionId, "ses_old");
    w.live.deleteSource("ses_old");
    assert.equal((await one(w)).source, null);
    // another connection, no revision bumped
    const path = w.store.query("PRAGMA database_list")[0].file;
    const other = new DatabaseSync(path);
    other.prepare("UPDATE topic SET title = 'From outside' WHERE id = 't_a'").run();
    other.close();
    assert.equal((await one(w)).title, "From outside");
  }));

test("kept summary: a task, a question, a running turn and the clock change the status with no write", () =>
  run({ jobs: [job("j1", { status: "running" })] }, async (w) => {
    w.topic("t_a", { messages: ["m1"] });
    w.live.linkJob("j1", "t_a", NOW - HOUR);
    assert.equal((await one(w)).status, "inProgress");
    w.state.asks.set("ses_child_j1", "question");
    assert.equal((await one(w)).status, "waiting");
    w.state.asks.clear();
    w.state.jobs = [job("j1", { status: "failed", finishedAt: NOW })];
    assert.equal((await one(w)).status, "waiting");
    w.clock.now += 3 * DAY;
    assert.notEqual((await one(w)).status, "waiting");
    w.state.running.add("ses_chat");
    assert.equal((await one(w)).status, "inProgress");
  }));

test("kept summary: 20 rounds with no topic change read no topic table", () =>
  run({}, async (w) => {
    w.topic("t_a", { messages: ["m1"] });
    let reads = 0;
    const read = w.store.read;
    w.store.read = (fn) => read((h) => fn({ ...h, get: (sql, ...a) => (/\btopic/.test(sql) && reads++, h.get(sql, ...a)), all: (sql, ...a) => (/\btopic/.test(sql) && reads++, h.all(sql, ...a)) }));
    await summaries(w);
    assert.ok(reads > 0);
    reads = 0;
    for (let i = 0; i < 20; i++) await summaries(w);
    assert.equal(reads, 0);
  }));
