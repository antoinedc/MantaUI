// The conversation archive's file and the one reader seam (#93): every reader sees both files as one history.
import { test } from "node:test";
import { strict as assert } from "node:assert/strict";
import { existsSync, statSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { archiveFixtureSessions, createFixtureDb, withFixtureDb } from "./fixtures/opencodeV2DbFixture.mjs";
import { archivePath, attachArchive } from "./historyArchiveFile.mjs";
import { TASKS } from "./dbTasks.mjs";
import { USER_MESSAGES_SQL } from "./knowledge/corrections.mjs";
import { _getDbHandle, getDb, getDbOpenFailure, suspendDb, resumeDb } from "./opencodeDb.mjs";
import { runDbTask, _setOffloadMode, _shutdownOffload } from "./dbOffload.mjs";

const seed = () => ({
  sessions: [
    { id: "ses_old", directory: "/repo", title: "old", timeCreated: 10, timeUpdated: 20 },
    { id: "ses_new", directory: "/repo", title: "new", timeCreated: 30, timeUpdated: 40 },
  ],
  messages: [
    { id: "msg_a", sessionId: "ses_old", timeCreated: 11, data: { role: "user", text: "héllo ✓" } },
    { id: "msg_b", sessionId: "ses_old", timeCreated: 12, v2: { type: "assistant", data: { content: [{ type: "text", text: "answer" }] } } },
    { id: "msg_c", sessionId: "ses_new", timeCreated: 31, data: { role: "user", text: "fresh" } },
  ],
});
const all = async () => {
  const db = await getDb();
  return {
    sessions: db.prepare("SELECT * FROM session_v2 ORDER BY id").all().map((r) => ({ ...r })),
    messages: db.prepare("SELECT * FROM session_message ORDER BY id").all().map((r) => ({ ...r })),
    keys: db.prepare("SELECT * FROM session_message_keys ORDER BY id").all().map((r) => ({ ...r })),
  };
};

async function fixture(fn) {
  const fx = await createFixtureDb(seed());
  try {
    await withFixtureDb(fx, fn);
  } finally {
    await _shutdownOffload();
    fx.close();
  }
}

test("readers give the same rows once a conversation is archived, on a handle opened before the archive existed", () =>
  fixture(async (fx) => {
    const before = await all();
    await archiveFixtureSessions(fx.dbPath, ["ses_old"]);
    assert.equal(fx.rowCount("session_message"), 1, "it did leave the history file");
    assert.deepEqual(await all(), before);
    assert.equal(statSync(archivePath(fx.dbPath)).mode & 0o777, 0o600);
  }));

test("a conversation in both files is read once, from the history file", () =>
  fixture(async (fx) => {
    await archiveFixtureSessions(fx.dbPath, ["ses_old"]);
    const w = new DatabaseSync(fx.dbPath);
    w.prepare("INSERT INTO session_v2 (id, title) VALUES ('ses_old', 'back')").run();
    w.close();
    const now = await all();
    assert.deepEqual(now.sessions.filter((r) => r.id === "ses_old").map((r) => r.title), ["back"]);
    assert.deepEqual(now.messages.map((r) => r.id), ["msg_c"], "the live conversation has none yet, and the archived ones don't count");
  }));

test("a column the history file gained reads as null for archived conversations, and the next copy keeps it", () =>
  fixture(async (fx) => {
    await archiveFixtureSessions(fx.dbPath, ["ses_old"]);
    const w = new DatabaseSync(fx.dbPath);
    w.exec("ALTER TABLE session_v2 ADD COLUMN flavour TEXT; UPDATE session_v2 SET flavour = 'mint'");
    w.close();
    const flavours = async () => (await getDb()).prepare("SELECT id, flavour FROM session_v2 ORDER BY id").all().map((r) => r.flavour);
    suspendDb();
    resumeDb();
    assert.deepEqual(await flavours(), ["mint", null]);
    await archiveFixtureSessions(fx.dbPath, ["ses_new"]);
    assert.deepEqual(await flavours(), ["mint", null], "the newly archived one still has its value");
  }));

test("an archive that can't be opened makes the history unavailable, never a shorter one", () =>
  fixture(async (fx) => {
    writeFileSync(archivePath(fx.dbPath), "this is not a database, it is a long enough line of text to be rejected");
    assert.equal(await getDb(), null);
    assert.equal(getDbOpenFailure().reason, "source_unavailable");
    await assert.rejects(runDbTask("sessionsById", { ids: ["ses_new"] }), { code: "no_db" });
  }));

test("the worker thread reads both files too, and picks up an archive made after it opened", () =>
  fixture(async (fx) => {
    _setOffloadMode("worker");
    try {
      const ask = () => runDbTask("sessionsById", { ids: ["ses_old", "ses_new"], withTitle: true });
      const before = await ask();
      await archiveFixtureSessions(fx.dbPath, ["ses_old"]);
      assert.deepEqual(await ask(), before);
    } finally {
      _setOffloadMode("inline");
    }
  }));

test("the reader handle can write neither file, and suspending closes it", () =>
  fixture(async (fx) => {
    await archiveFixtureSessions(fx.dbPath, ["ses_old"]);
    const db = await getDb();
    assert.throws(() => db.exec("DELETE FROM arch.session_message"), /readonly|read-only/i);
    assert.throws(() => db.exec("DELETE FROM main.session_message"), /readonly|read-only/i);
    suspendDb();
    assert.equal(db.isOpen, false);
    assert.equal(_getDbHandle(), null);
    resumeDb();
    assert.ok(existsSync(archivePath(fx.dbPath)));
  }));

test("a per-conversation read ordered by seq or time stays an indexed walk over both files", async () => {
  const messages = Array.from({ length: 6 }, (_, i) => ({ id: `msg_${i}`, sessionId: "ses_a", timeCreated: 10 + i, data: { role: i % 2 ? "assistant" : "user", text: `t${i}`, content: [{ type: "text", text: `a${i}` }] } }));
  const fx = await createFixtureDb({ sessions: [{ id: "ses_a" }], messages });
  try {
    await archiveFixtureSessions(fx.dbPath);
    const db = new DatabaseSync(fx.dbPath, { readOnly: true });
    attachArchive(db, fx.dbPath);
    const asked = [];
    const spy = { prepare: (sql) => (asked.push(sql), db.prepare(sql)) };
    const sid = "ses_a";
    for (const args of [{ op: "humansBefore", at: 99 }, { op: "assistantAfter", messageId: "msg_0" }, { op: "userBefore", messageId: "msg_1" }, { op: "lastAnswer" }, { op: "lastExchanges" }, { op: "firstAfter", sessionIds: [sid], at: 0 }]) {
      TASKS.topicHistory(spy, { sessionId: sid, ...args });
    }
    TASKS.topicUnitMessages(spy, { sessionIds: [sid] });
    TASKS.sessionPaused(spy, { sessionId: sid });
    asked.push(USER_MESSAGES_SQL);
    const ordered = asked.filter((sql) => /ORDER BY (a\.)?(seq|time_created)\b[^)]*LIMIT|ORDER BY (seq|time_created)$/.test(sql.trim()) || /ORDER BY seq/.test(sql));
    assert.ok(ordered.length >= 9, `${ordered.length} ordered reads seen`);
    for (const sql of ordered) {
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(sql.split("?").length - 1).fill(1)).map((r) => r.detail);
      assert.ok(plan.includes("MERGE (UNION ALL)"), `${sql}\n${plan.join("\n")}`);
    }
    db.close();
  } finally {
    fx.close();
  }
});
