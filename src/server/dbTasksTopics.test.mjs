// dbTasksTopics.test.mjs — the two read-only tasks the topic planner runs in the db worker, on the synthetic V2 fixture database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createFixtureDb, assertNoLiveDbFallback } from "./fixtures/opencodeV2DbFixture.mjs";
import { TASKS } from "./dbTasks.mjs";
import { attachArchive } from "./historyArchiveFile.mjs";

const text = (id, messageId, t) => ({ id, messageId, sessionId: "unused", timeCreated: 1, data: { type: "text", text: t } });
async function fixture() {
  const long = "x".repeat(900);
  const fx = await createFixtureDb({
    sessions: [
      { id: "ses_chat", directory: "/work/envie", title: "Envie chat", timeCreated: 100, timeUpdated: 900 },
      { id: "ses_home", directory: "/home/u/.manta/agents/manta/home", title: "Manta", timeCreated: 110, timeUpdated: 800 },
      { id: "ses_agent", directory: "/home/u/.manta/agents/dev/home", title: "Dev", timeCreated: 120, timeUpdated: 700 },
      { id: "ses_child", parentId: "ses_chat", directory: "/work/envie", timeCreated: 130, timeUpdated: 600 },
      { id: "ses_empty", directory: "/work/envie", timeCreated: 140, timeUpdated: 140 },
      { id: "ses_title", directory: "/work/envie", agent: "title", timeCreated: 150, timeUpdated: 150 },
    ],
    messages: [
      { id: "m1", sessionId: "ses_chat", timeCreated: 1000, data: { role: "user" } },
      { id: "m2", sessionId: "ses_chat", timeCreated: 1100, data: { role: "assistant" } },
      { id: "m3", sessionId: "ses_chat", timeCreated: 1200, data: { role: "user" } },
      { id: "m4", sessionId: "ses_chat", timeCreated: 1300, data: { role: "assistant" } },
      { id: "m5", sessionId: "ses_chat", timeCreated: 1400, data: { role: "assistant" } },
      { id: "m6", sessionId: "ses_chat", timeCreated: 1500, data: { role: "user" } },
      { id: "m7", sessionId: "ses_home", timeCreated: 1000, data: { role: "user" } },
      { id: "m8", sessionId: "ses_agent", timeCreated: 1000, data: { role: "user" } },
      { id: "m9", sessionId: "ses_child", timeCreated: 1000, data: { role: "user" } },
      { id: "m10", sessionId: "ses_title", timeCreated: 1000, data: { role: "user" } },
    ],
    parts: [
      text("p1", "m1", long),
      text("p2", "m2", "First answer line. More that is cut"),
      text("p3", "m3", "second human message"),
      { id: "p4", messageId: "m4", sessionId: "x", timeCreated: 1, data: { type: "tool", tool: "bash", state: { status: "completed", input: {}, output: "ok" } } },
      text("p5", "m5", "The answer after a tool step"),
      text("p6", "m6", "third, no answer yet"),
      text("p7", "m7", "home"),
      text("p8", "m8", "agent"),
      text("p9", "m9", "child"),
      text("p10", "m10", "title agent"),
    ],
  });
  return fx;
}

test("topicSessionFacts: the facts the planner needs per session, the agent-home scan, the table sizes; no live database is read", async () => {
  const fx = await fixture();
  try {
    assertNoLiveDbFallback();
    const db = new DatabaseSync(fx.dbPath);
    db.exec("ALTER TABLE session_v2 ADD COLUMN metadata TEXT");
    db.prepare("UPDATE session_v2 SET metadata = ? WHERE id = 'ses_agent'").run(JSON.stringify({ manta: { routineId: "r1" } }));
    db.prepare("UPDATE session_v2 SET metadata = ? WHERE id = 'ses_home'").run(JSON.stringify({ manta: { internal: true } }));
    attachArchive(db, fx.dbPath); // the views every history handle has
    const r = TASKS.topicSessionFacts(db, { ids: ["ses_chat", "ses_child", "ses_empty", "ses_gone"], scanHomes: true });
    assert.deepEqual(r.homeIds.sort(), ["ses_agent", "ses_home"]);
    assert.equal(r.sessions.ses_gone, undefined, "a missing session is absent");
    assert.deepEqual(
      { ...r.sessions.ses_chat },
      { parentID: null, directory: "/work/envie", title: "Envie chat", createdAt: 100, updatedAt: 900, empty: false, routineId: null, internal: false },
    );
    assert.equal(r.sessions.ses_child.parentID, "ses_chat");
    assert.equal(r.sessions.ses_empty.empty, true);
    assert.equal(r.sessions.ses_agent.routineId, "r1", "the home scan's sessions carry their facts too");
    assert.equal(r.sessions.ses_home.internal, true);
    assert.deepEqual(r.totals, { sessions: 6, topLevel: 5 });
    const noScan = TASKS.topicSessionFacts(db, { ids: ["ses_title"] });
    assert.deepEqual(noScan.homeIds, []);
    assert.equal(noScan.sessions.ses_title.internal, true, "a title agent's session is internal");
    db.close();
  } finally {
    fx.close();
  }
});

test("topicSessionFacts works on a session table without a metadata column", async () => {
  const fx = await fixture();
  try {
    const db = new DatabaseSync(fx.dbPath);
    attachArchive(db, fx.dbPath); // the views every history handle has
    const r = TASKS.topicSessionFacts(db, { ids: ["ses_chat"] });
    assert.equal(r.sessions.ses_chat.routineId, null);
    assert.equal(r.sessions.ses_chat.internal, false);
    db.close();
  } finally {
    fx.close();
  }
});

test("topicUnitMessages: human messages only, text cut to 600 characters, the answer found by the message it follows", async () => {
  const fx = await fixture();
  try {
    const db = new DatabaseSync(fx.dbPath);
    attachArchive(db, fx.dbPath); // the views every history handle has
    const r = TASKS.topicUnitMessages(db, { sessionIds: ["ses_chat", "ses_empty", "ses_gone"], maxChars: 600, answerChars: 20 });
    assert.equal(r.complete, true);
    const list = r.sessions.ses_chat;
    assert.deepEqual(list.map((m) => m.id), ["m1", "m3", "m6"], "no assistant message is listed as a message");
    assert.equal(list[0].text.length, 600);
    assert.equal(list[0].answer, "First answer line. M", "the first text of the answer, cut");
    assert.equal(list[1].answer, "The answer after a t", "a tool-only step is skipped: the first TEXT of the turn");
    assert.equal(list[2].answer, "", "no answer yet");
    assert.deepEqual(list.map((m) => m.at), [1000, 1200, 1500]);
    assert.deepEqual(r.sessions.ses_empty, []);
    assert.deepEqual(r.sessions.ses_gone, []);
    db.close();
  } finally {
    fx.close();
  }
});

test("topicUnitMessages stops at its time budget and says the lists are not whole", async () => {
  const fx = await fixture();
  try {
    const db = new DatabaseSync(fx.dbPath);
    attachArchive(db, fx.dbPath); // the views every history handle has
    const r = TASKS.topicUnitMessages(db, { sessionIds: ["ses_chat"], budgetMs: -1 });
    assert.equal(r.complete, false);
    db.close();
  } finally {
    fx.close();
  }
});

test("topicUnitMessages reads an answer excerpt only for the newest `answersFor` messages of a session", async () => {
  const fx = await fixture();
  try {
    const db = new DatabaseSync(fx.dbPath);
    attachArchive(db, fx.dbPath); // the views every history handle has
    const r = TASKS.topicUnitMessages(db, { sessionIds: ["ses_chat"], answerChars: 20, answersFor: 2 });
    assert.deepEqual(r.sessions.ses_chat.map((m) => m.answer), ["", "The answer after a t", ""], "the oldest of three has none; the newest two are read (the last has no answer yet)");
    db.close();
  } finally {
    fx.close();
  }
});

test("topicHistory: the small indexed reads of the live topics engine, each bounded, on the synthetic V2 database", async () => {
  const fx = await fixture();
  try {
    assertNoLiveDbFallback();
    const db = new DatabaseSync(fx.dbPath);
    attachArchive(db, fx.dbPath); // the views every history handle has
    const h = (args) => TASKS.topicHistory(db, args);
    assert.deepEqual(h({ op: "texts", sessionId: "ses_chat", ids: ["m1", "m3", "m2", "gone"], maxChars: 10 }), { texts: { m1: "xxxxxxxxxx", m3: "second hum" } }, "user messages only, cut");
    assert.deepEqual(h({ op: "humansBefore", sessionId: "ses_chat", at: 1300, limit: 8, maxChars: 600 }).rows.map((r) => [r.id, r.at, r.text.slice(0, 6)]), [["m3", 1200, "second"], ["m1", 1000, "xxxxxx"]], "newest first, nothing after `at`");
    assert.equal(h({ op: "humansBefore", sessionId: "ses_chat", at: 1500, limit: 1 }).rows.length, 1);
    assert.deepEqual(h({ op: "firstAfter", sessionIds: ["ses_chat", "ses_home"], at: 1150 }), { first: { id: "m4", at: 1300 } });
    assert.deepEqual(h({ op: "firstAfter", sessionIds: ["ses_chat"], at: 1500 }), { first: null }, "only the person's message after it");
    assert.deepEqual(h({ op: "assistantAfter", sessionId: "ses_chat", messageId: "m3" }), { id: "m4" });
    assert.deepEqual(h({ op: "assistantAfter", sessionId: "ses_chat", messageId: "m6" }), { id: null });
    assert.deepEqual(h({ op: "assistantAfter", sessionId: "ses_chat", messageId: "nope" }), { id: null });
    assert.deepEqual(h({ op: "userBefore", sessionId: "ses_chat", messageId: "m4" }), { id: "m3" });
    assert.deepEqual(h({ op: "lastExchanges", sessionId: "ses_chat", n: 2, maxChars: 40 }), { lines: ["second human message", "third, no answer yet"] });
    assert.deepEqual(h({ op: "lastAnswer", sessionId: "ses_chat", maxChars: 14 }), { text: "The answer aft" });
    assert.throws(() => h({ op: "nope" }), /unknown topicHistory op/);
    db.close();
  } finally {
    fx.close();
  }
});
