// dbTasksSessionsById.test.mjs — the one-query session-record read behind the chat windows' pass, on the synthetic V2 fixture database (read in a worker thread,
// the way the box runs it). The record must equal what opencode's HTTP read gives after `sessionFromV2`, so the same code can classify either.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createFixtureDb, withFixtureDb, assertNoLiveDbFallback, sqliteAvailable } from "./fixtures/opencodeV2DbFixture.mjs";
import { TASKS } from "./dbTasks.mjs";
import { runDbTask, _setOffloadMode, _shutdownOffload, _stats } from "./dbOffload.mjs";
import { sessionFromV2 } from "../shared/opencodeV2.mjs";

const skip = !(await sqliteAvailable());
const MARK = { manta: { internal: true, routineId: "rt_1", runId: "run_1" } };

async function inWorker(fx, fn) {
  _setOffloadMode("worker");
  try {
    await withFixtureDb(fx, async () => {
      assertNoLiveDbFallback(process.env.MANTA_OPENCODE_DB, fx.dbPath);
      await fn();
    });
  } finally {
    await _shutdownOffload();
    fx.close();
  }
}
function addMetadata(fx, byId) {
  const db = new DatabaseSync(fx.dbPath);
  db.exec("ALTER TABLE session_v2 ADD COLUMN metadata TEXT");
  for (const [id, md] of Object.entries(byId)) db.prepare("UPDATE session_v2 SET metadata = ? WHERE id = ?").run(typeof md === "string" ? md : JSON.stringify(md), id);
  db.close();
}
const strip = ({ title, location, ...rest }) => rest; // what the chat pass never reads from the HTTP record

test("sessionsById: the record is what opencode's read gives after sessionFromV2 (parentID, directory, agent, parsed metadata, time); an unknown id is absent", { skip }, async () => {
  const fx = await createFixtureDb({
    sessions: [
      { id: "ses_chat", directory: "/work/envie", agent: "build", timeCreated: 100, timeUpdated: 900 },
      { id: "ses_run", parentId: "ses_chat", directory: "/wt/run", agent: "plan", timeCreated: 110, timeUpdated: 800 },
      { id: "ses_bad", directory: "/work/envie", timeCreated: 120, timeUpdated: 700 },
    ],
  });
  addMetadata(fx, { ses_run: MARK, ses_bad: "{not json" });
  await inWorker(fx, async () => {
    const got = await runDbTask("sessionsById", { ids: ["ses_chat", "ses_run", "ses_bad", "ses_gone"] }, { timeoutMs: 10_000 });
    assert.ok(_stats().workers > 0, "the read ran in the worker pool, not on the main thread");
    assert.deepEqual(Object.keys(got).sort(), ["ses_bad", "ses_chat", "ses_run"], "an unknown id is absent");
    const http = (s) => strip(sessionFromV2({ id: s.id, parentID: s.parentID, agent: s.agent, metadata: s.metadata, location: { directory: s.directory }, time: s.time }));
    assert.deepEqual(got.ses_run, http({ id: "ses_run", parentID: "ses_chat", agent: "plan", directory: "/wt/run", metadata: MARK, time: { created: 110, updated: 800 } }));
    assert.deepEqual(got.ses_run.metadata, MARK, "metadata is the parsed object");
    assert.deepEqual(got.ses_chat, { id: "ses_chat", directory: "/work/envie", agent: "build", time: { created: 100, updated: 900 } }, "a top-level session has no parentID and no metadata");
    assert.equal(got.ses_bad.metadata, undefined, "unreadable metadata is left out, not thrown");
    assert.equal(got.ses_bad.directory, "/work/envie");
  });
});

test("sessionsById: more than 400 ids are read in chunks and every one comes back; a store without a metadata column answers without it", { skip }, async () => {
  const sessions = Array.from({ length: 1000 }, (_, i) => ({ id: `ses_${i}`, directory: `/d/${i}`, timeCreated: i, timeUpdated: i + 5 }));
  const fx = await createFixtureDb({ sessions });
  await inWorker(fx, async () => {
    const ids = [...sessions.map((s) => s.id), "ses_gone", "ses_5"]; // an unknown id and a repeat among them
    const got = await runDbTask("sessionsById", { ids }, { timeoutMs: 10_000 });
    assert.equal(Object.keys(got).length, 1000);
    assert.deepEqual(got.ses_999, { id: "ses_999", directory: "/d/999", time: { created: 999, updated: 1004 } });
    assert.deepEqual(await runDbTask("sessionsById", { ids: [] }, { timeoutMs: 10_000 }), {});
  });
});

test("sessionsById: asks for at most 400 ids per query and repeats are asked once", () => {
  const asked = [];
  const db = { prepare: (sql) => ({ all: (...p) => (sql.startsWith("PRAGMA") ? ["parent_id", "directory", "agent", "metadata", "time_created", "time_updated"].map((name) => ({ name })) : (asked.push(p.length), [])) }) };
  const ids = Array.from({ length: 1000 }, (_, i) => `ses_${i}`);
  assert.deepEqual(TASKS.sessionsById(db, { ids: [...ids, "ses_1", "ses_2"] }), {});
  assert.deepEqual(asked, [400, 400, 200]);
});

test("sessionsInDirectories: the sessions of the named folders only, each as the HTTP record after sessionFromV2 (with its title), newest update first; topLevelOnly leaves out children", { skip }, async () => {
  const fx = await createFixtureDb({
    sessions: [
      { id: "ses_old", directory: "/agents/dev/home", title: "Old one", agent: "build", timeCreated: 10, timeUpdated: 50 },
      { id: "ses_new", directory: "/agents/dev/home", title: "New one", timeCreated: 20, timeUpdated: 90 },
      { id: "ses_child", parentId: "ses_new", directory: "/agents/dev/home", title: "A subagent", agent: "plan", timeCreated: 30, timeUpdated: 95 },
      { id: "ses_real", directory: "/real/agents/qa/home", title: "Via the real path", timeCreated: 40, timeUpdated: 70 },
      { id: "ses_other", directory: "/work/envie", title: "A project chat", timeCreated: 50, timeUpdated: 99 },
      { id: "ses_untitled", directory: "/agents/dev/home", timeCreated: 60, timeUpdated: 60 },
    ],
  });
  addMetadata(fx, { ses_old: MARK, ses_child: "{not json" });
  await inWorker(fx, async () => {
    const dirs = ["/agents/dev/home", "/real/agents/qa/home", "/agents/gone/home"];
    const all = await runDbTask("sessionsInDirectories", { dirs }, { timeoutMs: 10_000 });
    assert.ok(_stats().workers > 0, "the read ran in the worker pool, not on the main thread");
    assert.deepEqual(all.sessions.map((s) => s.id), ["ses_child", "ses_new", "ses_real", "ses_untitled", "ses_old"], "only the named folders, newest update first");
    // what opencode's HTTP list gives for the session, after sessionFromV2 (absent fields dropped, as JSON does; the list's `location` is not read by the conversation list)
    const fromHttp = (s) => (({ location, ...rest }) => JSON.parse(JSON.stringify(rest)))(sessionFromV2({ id: s.id, parentID: s.parentID, agent: s.agent, metadata: s.metadata, title: s.title, location: { directory: s.directory }, time: s.time }));
    const old = all.sessions.find((s) => s.id === "ses_old");
    assert.deepEqual(old, fromHttp({ id: "ses_old", agent: "build", metadata: MARK, title: "Old one", directory: "/agents/dev/home", time: { created: 10, updated: 50 } }), "the HTTP record, title included");
    assert.equal(all.sessions.find((s) => s.id === "ses_untitled").title, "", "an unset title is the empty string, as sessionFromV2 gives it");
    assert.equal(all.sessions.find((s) => s.id === "ses_child").parentID, "ses_new");
    assert.equal(all.sessions.find((s) => s.id === "ses_child").metadata, undefined, "unreadable metadata is left out, not thrown");
    const top = await runDbTask("sessionsInDirectories", { dirs, topLevelOnly: true }, { timeoutMs: 10_000 });
    assert.deepEqual(top.sessions.map((s) => s.id), ["ses_new", "ses_real", "ses_untitled", "ses_old"], "no child session");
    assert.deepEqual((await runDbTask("sessionsInDirectories", { dirs: [] }, { timeoutMs: 10_000 })).sessions, [], "no folder: nothing");
  });
});

test("sessionsInDirectories: more than 400 folders are asked in chunks and every session comes back", () => {
  const asked = [];
  const db = {
    prepare: (sql) => ({
      all: (...p) =>
        sql.startsWith("PRAGMA")
          ? ["parent_id", "directory", "title", "time_created", "time_updated"].map((name) => ({ name }))
          : (asked.push(p.length), p.map((d, i) => ({ id: `s${asked.length}_${i}`, directory: d, parent_id: null, title: "t", time_created: 1, time_updated: i }))),
    }),
  };
  const dirs = Array.from({ length: 1000 }, (_, i) => `/d/${i}`);
  const got = TASKS.sessionsInDirectories(db, { dirs: [...dirs, "/d/1"], topLevelOnly: true });
  assert.deepEqual(asked, [400, 400, 200], "400 folders per query, a repeated folder asked once");
  assert.equal(got.sessions.length, 1000);
});
