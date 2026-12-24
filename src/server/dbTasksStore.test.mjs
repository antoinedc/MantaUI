// The history readers over both files: OpenCode's database and the coordinator's store (tasks that ran on a machine).
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { splitRecord } from "../shared/workerProtocol/index.mjs";
import { statePath } from "../shared/paths.mjs";
import { createSqliteStore } from "../coordinator/store/sqliteStore.mjs";
import { contextProjects, contextSearch, contextAround } from "./boxReadContext.mjs";
import { searchMessages } from "./messageSearch.mjs";
import { withAttachedFiles } from "../shared/attachedFiles.mjs";
import { registerBoxReadCoreTools } from "./boxRead.mjs";
import { runDbTask, closeDbWorkers } from "./dbOffload.mjs";
import { runOverFiles, TASKS } from "./dbTasks.mjs";
import { createFixtureDb, withFixtureDb } from "./fixtures/opencodeV2DbFixture.mjs";

const STORE = statePath("coordinator.sqlite");
const T = 1_700_000_000_000;
const DIR = "/repo-a";

test.after(() => closeDbWorkers());

const removeStore = () => {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(STORE + suffix, { force: true });
};

/** A conversation as both files hold it: its session, and the engine's own message records. */
function conversation(id, { at = T, updated = at + 500, word = "needle" } = {}) {
  return {
    id,
    updated,
    records: [
      { id: `msg_${id}a`, type: "user", time: { created: at + 100 }, text: `please find the ${word}` },
      {
        id: `msg_${id}b`,
        type: "assistant",
        time: { created: at + 200 },
        content: [
          { type: "text", text: "looking" },
          { type: "tool", id: "c1", name: "shell", state: { status: "completed", input: { command: "ls" }, content: [{ type: "text", text: `a ${word} in the output` }] } },
        ],
      },
      { id: `msg_${id}c`, type: "user", time: { created: at + 300 }, text: "thanks" },
    ],
  };
}

/** OpenCode's database: the given conversations; it always knows the folder's project. */
function engineSeed(convs) {
  return createFixtureDb({
    projectDirectories: [{ projectId: "prj_a", directory: DIR }],
    sessions: convs.map((c) => ({ id: c.id, projectId: "prj_a", directory: DIR, title: `title ${c.id}`, agent: "dev", timeCreated: c.updated, timeUpdated: c.updated })),
    messages: convs.flatMap((c) =>
      c.records.map((r) => {
        const { id, type, ...data } = r;
        return { id, sessionId: c.id, timeCreated: r.time.created, v2: { type, data } };
      }),
    ),
  });
}

/** The coordinator's store at its real place. Each: a conversation, plus how it is marked. */
function writeStore(entries) {
  removeStore();
  for (const { conv: c, source = "bundle", closed, abandoned } of entries) {
    const store = createSqliteStore(STORE, { now: () => c.updated });
    store.tx(() => {
      const runKey = `job-${c.id}:1`;
      store.putRun({ key: runKey, run: { status: "terminal" }, params: { session: { id: c.id, title: `title ${c.id}` } }, abandoned });
      const open = { convId: `conv-${c.id}`, sessionId: c.id, projectId: "my-slug", workdir: { source, localPath: DIR }, agent: "dev" };
      store.putConv({ id: open.convId, runKey, closed, conv: { convId: open.convId, workerId: "w1", holders: ["w1"], open, prompts: [], asks: [] } });
      c.records.forEach((record, seq) => {
        for (const p of splitRecord(record, seq)) store.putPart({ convId: open.convId, sessionId: c.id, rev: 1, final: true, ...p }, { workerId: "w1", seq: 1, records: "opencode-2.0", era: 0 });
      });
    });
    store.close();
  }
}

/** OpenCode holds `local`, the store holds `stored` (null: no store file). */
async function withFiles({ local = [], stored = null }, fn) {
  const fixture = await engineSeed(local);
  try {
    if (stored) writeStore(stored);
    else removeStore();
    return await withFixtureDb(fixture, fn);
  } finally {
    fixture.close();
    removeStore();
  }
}

const without = ({ observedAt, ...rest }) => rest;
const search = (ids) => searchMessages({ query: "needle", sessionIds: ids });
async function answers(id) {
  return {
    cmdF: await search([id]),
    sessions: without(await contextProjects({ projectId: "prj_a" })),
    hits: without(await contextSearch({ query: "needle", projectId: "prj_a" })),
    around: without(await contextAround({ sessionId: id, messageId: `msg_${id}b` })),
  };
}

test("the same conversation gives the same search hits and history answers from either file, and from both", async () => {
  const c = conversation("ses_one");
  const local = await withFiles({ local: [c] }, () => answers(c.id));
  assert.equal(local.cmdF.hits.length, 1);
  assert.equal(local.sessions.sessions.length, 1);
  assert.equal(local.hits.hits.length, 2);
  assert.equal(local.around.messages.length, 3);

  // the project filter is OpenCode's id; the store only knows the slug, so it is found through the folder
  assert.deepEqual(await withFiles({ stored: [{ conv: c }] }, () => answers(c.id)), local);
  assert.deepEqual(await withFiles({ local: [c], stored: [{ conv: c }] }, () => answers(c.id)), local);
});

test("a store conversation of this box's own engine (source local) is left out: it appears once", async () => {
  const c = conversation("ses_one");
  const local = await withFiles({ local: [c] }, () => answers(c.id));
  // the store's copy has one more matching message, so reading it would show
  const extra = { ...c, records: [...c.records, { id: "msg_extra", type: "user", time: { created: T + 400 }, text: "another needle" }] };
  assert.deepEqual(await withFiles({ local: [c], stored: [{ conv: extra, source: "local" }] }, () => answers(c.id)), local);
});

test("deleted and abandoned conversations of the store are hidden", async () => {
  const gone = conversation("ses_gone");
  const left = conversation("ses_left");
  await withFiles({ stored: [{ conv: gone, closed: true }, { conv: left, abandoned: true }] }, async () => {
    assert.deepEqual((await search([gone.id, left.id])).hits, []);
    assert.deepEqual((await contextProjects()).sessions, []);
    assert.deepEqual((await contextSearch({ query: "needle" })).hits, []);
    assert.equal((await contextAround({ sessionId: gone.id, messageId: "msg_ses_goneb" })).status, "reference_expired");
  });
});

// Eight conversations, alternating between the two files, each newer than the one before.
const many = Array.from({ length: 8 }, (_, i) => conversation(`ses_${i}`, { at: T + i * 1000 }));
const half = { local: many.filter((_, i) => i % 2 === 0), stored: many.filter((_, i) => i % 2 === 1).map((conv) => ({ conv })) };

async function walk(read, key) {
  const seen = [];
  let cursor;
  for (let page = 0; page < 40; page++) {
    const res = await read(cursor);
    seen.push(...res.items.map(key));
    cursor = res.nextCursor;
    if (!cursor) return seen;
  }
  throw new Error("the walk does not end");
}

test("paging over both files skips and repeats nothing", async () => {
  await withFiles(half, async () => {
    const sessions = await walk(async (cursor) => {
      const res = await contextProjects({ limit: 3, cursor });
      return { items: res.sessions, nextCursor: res.nextCursor };
    }, (s) => s.id);
    assert.deepEqual(sessions, many.map((c) => c.id).reverse());

    const hits = await walk(async (cursor) => {
      const res = await contextSearch({ query: "needle", limit: 3, cursor });
      return { items: res.hits, nextCursor: res.nextCursor };
    }, (h) => h.messageId);
    assert.deepEqual(hits, many.toReversed().flatMap((c) => [`msg_${c.id}b`, `msg_${c.id}a`]));
  });
});

test("a session both files have at different times is listed once across pages", async () => {
  const [older, newer] = [many[1], many[3]];
  await withFiles({ local: [newer, older], stored: [{ conv: { ...newer, updated: T } }] }, async () => {
    const sessions = await walk(async (cursor) => {
      const res = await contextProjects({ limit: 1, cursor });
      return { items: res.sessions, nextCursor: res.nextCursor };
    }, (s) => s.id);
    assert.deepEqual(sessions, [newer.id, older.id]);
  });
});

test("a side that fills its page holds back the other's older rows, so the next page skips nothing", async () => {
  // the three newest are all in the store; OpenCode's one is older than every one of them
  await withFiles({ local: [many[0]], stored: many.slice(1, 5).map((conv) => ({ conv })) }, async () => {
    const sql = "SELECT id, time_updated FROM session_v2 WHERE time_updated < ? ORDER BY time_updated DESC, id DESC LIMIT ?";
    let below = Number.MAX_SAFE_INTEGER;
    const seen = [];
    for (let page = 0; page < 5 && below; page++) {
      const res = await runDbTask("historySessions", { sql, params: [below], limit: 2 }, { store: true });
      seen.push(...res.rows.map((r) => r.id));
      below = res.after && res.rows.at(-1).time_updated;
    }
    assert.deepEqual(seen, ["ses_4", "ses_3", "ses_2", "ses_1", "ses_0"]);
  });
});

test("a side that ran out of time holds back the other's older rows and says where to go on", () => {
  const real = TASKS.windowedRows;
  const row = (id, t) => ({ part_id: id, time_created: t });
  const sides = { store: { rows: [row("s9", 9), row("s2", 2)], complete: true }, engine: { rows: [row("e8", 8)], complete: false, limited: false, resumeAt: 5 } };
  const handle = (name) => ({ name, prepare: () => ({ all: () => [] }), close() {} });
  TASKS.windowedRows = (db) => sides[db.name];
  try {
    const res = runOverFiles("windowedRows", { limit: 10 }, { engine: () => handle("engine"), store: () => handle("store") });
    assert.deepEqual(res.rows.map((r) => r.part_id), ["s9", "e8"]);
    assert.deepEqual(res.after, { t: 6, i: "" });
    assert.equal(res.complete, false);
  } finally {
    TASKS.windowedRows = real;
  }
});

test("one budget for both: OpenCode gets what the store left, and always enough to read something", () => {
  const real = TASKS.windowedRows;
  const given = [];
  const handle = () => ({ prepare: () => ({ all: () => [] }), close() {} });
  TASKS.windowedRows = (_db, args) => {
    given.push(args.budgetMs);
    const until = Date.now() + 30;
    while (Date.now() < until);
    return { rows: [], complete: true };
  };
  try {
    runOverFiles("windowedRows", { budgetMs: 5_000 }, { engine: handle, store: handle });
    runOverFiles("windowedRows", { budgetMs: 10 }, { engine: handle, store: handle });
  } finally {
    TASKS.windowedRows = real;
  }
  assert.equal(given[0], 2_500);
  assert.ok(given[1] <= 4_970, `the second side got ${given[1]} ms`);
  assert.equal(given[3], 1_000);
});

test("a store that uses up its share leaves OpenCode at least half, and its early stop is reported and paged on from", (t) => {
  const real = TASKS.windowedRows;
  const row = (id, at) => ({ part_id: id, time_created: at });
  let clock = 0;
  t.mock.method(Date, "now", () => clock);
  const given = {};
  const handle = (name) => () => ({ name, prepare: () => ({ all: () => [] }), close() {} });
  TASKS.windowedRows = (db, { budgetMs, from = 100 }) => {
    given[db.name] = budgetMs;
    if (db.name === "engine") return { rows: [row("e8", 8), row("e3", 3)].filter((r) => r.time_created <= from), complete: true };
    clock += budgetMs + 100; // a slow last window: past its own deadline
    if (from < 6) return { rows: [row("s2", 2)].filter((r) => r.time_created <= from), complete: true };
    return { rows: [row("s9", 9)], complete: false, limited: false, resumeAt: 5 };
  };
  const page = (from) => runOverFiles("windowedRows", { from, budgetMs: 30_000 }, { engine: handle("engine"), store: handle("store") });
  try {
    const first = page(undefined);
    assert.equal(given.engine, 15_000);
    assert.equal(given.store, 15_000);
    assert.equal(first.complete, false);
    const second = page(first.after.t - 1);
    assert.equal(second.complete, true);
    assert.deepEqual([...first.rows, ...second.rows].map((r) => r.part_id), ["s9", "e8", "e3", "s2"]);
  } finally {
    TASKS.windowedRows = real;
  }
});

test("both sides ran out of time: the newer stopping point wins, whichever side it is", () => {
  const real = TASKS.windowedRows;
  const stopped = (resumeAt) => ({ rows: [{ part_id: `r${resumeAt}`, time_created: resumeAt + 1 }], complete: false, limited: false, resumeAt });
  const handle = (name) => () => ({ name, prepare: () => ({ all: () => [] }), close() {} });
  try {
    for (const [store, engine] of [[5, 7], [7, 5]]) {
      const sides = { store: stopped(store), engine: stopped(engine) };
      TASKS.windowedRows = (db) => sides[db.name];
      const res = runOverFiles("windowedRows", { limit: 10 }, { engine: handle("engine"), store: handle("store") });
      assert.deepEqual(res.after, { t: 8, i: "" });
      assert.deepEqual(res.rows.map((r) => r.part_id), ["r7"]);
    }
  } finally {
    TASKS.windowedRows = real;
  }
});

test("an unreadable store: OpenCode still answers, and the answer says so", async () => {
  const c = conversation("ses_one");
  const fixture = await engineSeed([c]);
  try {
    removeStore();
    writeFileSync(STORE, "this is not a database, and long enough for SQLite to look at its header and refuse it");
    await withFixtureDb(fixture, async () => {
      const got = await answers(c.id);
      assert.equal(got.cmdF.hits.length, 1);
      assert.equal(got.cmdF.truncated, true);
      for (const res of [got.sessions, got.hits, got.around]) {
        assert.equal(res.status, "ok");
        assert.equal(res.truncated, true);
        assert.deepEqual(res.coverage.unreadable, ["coordinator"]);
      }
      assert.equal(got.sessions.sessions.length, 1);
      assert.equal(got.around.messages.length, 3);
      // the agents' search over chat windows says it too
      const verbs = {};
      registerBoxReadCoreTools((v) => (verbs[v.name] = v), { searchMessages, listProjects: async () => [{ windows: [{ opencodeSessionId: c.id }] }] });
      assert.equal((await verbs.search_messages.run({}, { query: "needle" })).data.truncated, true);
      assert.equal((await contextAround({ sessionId: "ses_other", messageId: "msg_x" })).status, "source_unavailable");
    });
  } finally {
    fixture.close();
    removeStore();
  }
});

test("an unreadable OpenCode database: the store still answers, and the answer says so", async () => {
  const c = conversation("ses_one");
  await withFiles({ stored: [{ conv: c }] }, async () => {
    const before = process.env.MANTA_OPENCODE_DB;
    process.env.MANTA_OPENCODE_DB = `${before}.missing`;
    try {
      const cmdF = await search([c.id]);
      assert.equal(cmdF.hits.length, 1);
      assert.equal(cmdF.truncated, true);
      const sessions = await contextProjects();
      const hits = await contextSearch({ query: "needle" });
      const around = await contextAround({ sessionId: c.id, messageId: `msg_${c.id}b` });
      for (const res of [sessions, hits, around]) assert.deepEqual(res.coverage.unreadable, ["opencode"]);
      assert.equal(sessions.sessions.length, 1);
      assert.equal(hits.hits.length, 2);
      assert.equal(around.messages.length, 3);
    } finally {
      process.env.MANTA_OPENCODE_DB = before;
    }
  });
});

test("none of the history readers queries on the main thread", async () => {
  const c = conversation("ses_one");
  const { DatabaseSync } = await import("node:sqlite");
  await withFiles({ local: [c], stored: [{ conv: c }] }, async () => {
    const real = DatabaseSync.prototype.prepare;
    const onMain = [];
    DatabaseSync.prototype.prepare = function prepare(sql) {
      onMain.push(sql);
      return real.call(this, sql);
    };
    try {
      const got = await answers(c.id);
      assert.equal(got.around.status, "ok");
      assert.equal(got.cmdF.hits.length, 1);
    } finally {
      DatabaseSync.prototype.prepare = real;
    }
    // only the handle's schema check (sqlite_master) is allowed here
    assert.deepEqual(onMain.filter((sql) => !/sqlite_master/.test(sql)), []);
  });
});

test("without a store file nothing changes and none is created", async () => {
  const c = conversation("ses_one");
  await withFiles({ local: [c] }, async () => {
    const got = await answers(c.id);
    assert.equal("truncated" in got.cmdF, false);
    for (const res of [got.sessions, got.hits, got.around]) assert.equal("unreadable" in res.coverage, false);
    assert.equal(existsSync(STORE), false);
  });
});

test("a store conversation's attached-files note is neither searched nor shown", async () => {
  const text = withAttachedFiles("please find the needle", [{ path: "/kept/a.zip", mime: "application/zip", bytes: 1 }]);
  const c = { id: "ses_note", updated: T, records: [{ id: "msg_note", type: "user", time: { created: T + 100 }, text }] };
  await withFiles({ stored: [{ conv: c }] }, async () => {
    assert.deepEqual((await search([c.id])).hits.map((h) => [h.pre, h.match, h.post]), [["please find the ", "needle", ""]]);
    assert.deepEqual((await searchMessages({ query: "saved on this computer", sessionIds: [c.id] })).hits, []);
  });
});
