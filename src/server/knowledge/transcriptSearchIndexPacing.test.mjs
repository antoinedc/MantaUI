// The paced re-read of history (`sync({history: false})`): new rows on every pass, replies still being written read again
// by id, over OpenCode's database and over the coordinator's store (tasks that ran on a machine).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTranscriptSearchIndex, TRANSCRIPT_SEARCH_INDEX_LIMITS } from "./transcriptSearchIndex.mjs";
import { createSqliteStore } from "../../coordinator/store/sqliteStore.mjs";
import { splitRecord } from "../../shared/workerProtocol/index.mjs";
import { STORE, removeStore } from "../fixtures/historyBothFixture.mjs";
import { createFixtureDb, sqliteAvailable, withFixtureDb } from "../fixtures/opencodeV2DbFixture.mjs";

const hasSqlite = await sqliteAvailable();
const NOW = 1_700_000_000_000;
const HOUR = 60 * 60_000;

const record = (id, at, text, done = true) => ({
  id, type: "assistant", agent: "build", model: {}, time: done ? { created: at, completed: at + 1 } : { created: at }, content: [{ type: "text", text }],
});

/** OpenCode's database: conversation s1, written the way the engine writes it. */
async function localSource(fixture) {
  const { DatabaseSync } = await import("node:sqlite");
  let seq = 0;
  const run = (sql, ...args) => {
    const db = new DatabaseSync(fixture.dbPath);
    try {
      db.prepare(sql).run(...args);
    } finally {
      db.close();
    }
  };
  const data = ({ id: _i, type: _t, ...rest }) => JSON.stringify(rest);
  return {
    add: (id, at, text, done, session = "s1") =>
      run("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, 'assistant', ?, ?, ?, ?)", id, session, seq++, at, at, data(record(id, at, text, done))),
    // no new date: only the content changes
    rewrite: (id, at, text, done) => run("UPDATE session_message SET data = ? WHERE id = ?", data(record(id, at, text, done)), id),
    remove: (id) => run("DELETE FROM session_message WHERE id = ?", id),
  };
}

/** The coordinator's store: a conversation that ran on a machine. `clock` is this box's, stamped on what is written. */
async function storeSource() {
  const { DatabaseSync } = await import("node:sqlite");
  removeStore();
  let clock = NOW;
  const revs = new Map();
  const write = (fn) => {
    const store = createSqliteStore(STORE, { now: () => ++clock });
    try {
      store.tx(() => fn(store));
    } finally {
      store.close();
    }
  };
  write((store) => {
    store.putRun({ key: "job:1", run: { status: "running" }, params: { session: { id: "s1", title: "machine" } } });
    const open = { convId: "conv-1", sessionId: "s1", projectId: "my-slug", workdir: { source: "bundle", localPath: "/repo-a" }, agent: "dev" };
    store.putConv({ id: "conv-1", runKey: "job:1", conv: { convId: "conv-1", workerId: "w1", holders: ["w1"], open, prompts: [], asks: [] } });
  });
  let seq = 0;
  const put = (id, at, text, done, messageSeq) =>
    write((store) => {
      const rev = (revs.get(id)?.rev ?? 0) + 1;
      revs.set(id, { rev, seq: messageSeq });
      for (const p of splitRecord(record(id, at, text, done), messageSeq)) {
        store.putPart({ convId: "conv-1", sessionId: "s1", rev, final: true, ...p }, { workerId: "w1", seq: 1, records: "opencode-2.0", era: 0 });
      }
    });
  return {
    add: (id, at, text, done) => put(id, at, text, done, seq++),
    rewrite: (id, at, text, done) => put(id, at, text, done, revs.get(id).seq),
    remove: (id) => {
      const db = new DatabaseSync(STORE);
      try {
        db.prepare("DELETE FROM message WHERE message_id = ?").run(id);
        db.prepare("DELETE FROM part WHERE message_id = ?").run(id);
      } finally {
        db.close();
      }
    },
  };
}

async function withSource(kind, fn) {
  const dir = mkdtempSync(join(tmpdir(), "manta-index-pace-"));
  const fixture = await createFixtureDb({ sessions: [{ id: "s1", directory: "/repo-a", projectId: "prj", timeCreated: NOW - 100 * HOUR, timeUpdated: NOW - 100 * HOUR }] });
  let at = NOW;
  const index = createTranscriptSearchIndex({ path: join(dir, "i.sqlite"), provenanceFilter: async () => [], now: () => at });
  try {
    await withFixtureDb(fixture, async () => {
      const source = kind === "local" ? await localSource(fixture) : await storeSource();
      const sync = async (opts) => {
        const r = await index.sync(opts);
        assert.equal(r.status, "ok");
        return r;
      };
      await fn({
        source,
        sync,
        newOnly: () => sync({ history: false }),
        found: async (q) => (await index.search({ query: q })).hits.length,
        later: (ms) => (at += ms),
        unfinished: async () => {
          const { DatabaseSync } = await import("node:sqlite");
          const db = new DatabaseSync(join(dir, "i.sqlite"), { readOnly: true });
          try {
            const row = db.prepare("SELECT value FROM index_meta WHERE key = ?").get(kind === "local" ? "unfinished" : "unfinished_store");
            return JSON.parse(row.value).map(([id]) => id);
          } finally {
            db.close();
          }
        },
      });
    });
  } finally {
    index.close();
    fixture.close();
    removeStore();
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const kind of ["local", "store"]) {
  const options = { skip: !hasSqlite };

  test(`${kind}: a new completed message is indexed by the next pass, without history`, options, () =>
    withSource(kind, async ({ source, sync, newOnly, found }) => {
      source.add("msg_a", NOW - 1000, "firstword");
      await sync();
      source.add("msg_b", NOW - 500, "secondword");
      await newOnly();
      assert.equal(await found("secondword"), 1);
    }));

  test(`${kind}: a reply indexed half-written has its final text after the pass that follows its completion, without history`, options, () =>
    withSource(kind, async ({ source, sync, newOnly, found, unfinished }) => {
      source.add("msg_a", NOW - 1000, "firstword");
      await sync();
      source.add("msg_b", NOW - 500, "halfword", false);
      await newOnly();
      assert.equal(await found("halfword"), 1);
      await newOnly();
      assert.deepEqual(await unfinished(), ["msg_b"]);
      source.rewrite("msg_b", NOW - 500, "finalword", true);
      const r = await newOnly();
      assert.equal(await found("finalword"), 1);
      assert.equal(await found("halfword"), 0);
      assert.equal(r.sweep.cycle.part.t, Number.MAX_SAFE_INTEGER, "the walk through history did not move");
      assert.deepEqual(await unfinished(), []);
    }));

  test(`${kind}: an old message edited without a new date is corrected within one cycle; a deleted one disappears`, options, () =>
    withSource(kind, async ({ source, sync, newOnly, found }) => {
      for (let i = 1; i <= 6; i++) source.add(`msg_${i}`, NOW - 50 * HOUR + i, `oldword${i}x`);
      for (let i = 0; i < 4; i++) await sync({ limit: 2 });
      source.rewrite("msg_2", NOW - 50 * HOUR + 2, "editedword", true);
      source.remove("msg_5");
      await newOnly();
      assert.equal(await found("oldword5x"), 0, "deletions are checked on every pass");
      assert.equal(await found("editedword"), 0, "an old edit waits for the history read");
      // one cycle of 5 rows, 2 a pass
      for (let i = 0; i < 4; i++) await sync({ limit: 2 });
      assert.equal(await found("editedword"), 1);
      assert.equal(await found("oldword2x"), 0);
    }));
}

test("a reply saved after a newer message but dated from its request's start is found by the next pass, and gets its final text", { skip: !hasSqlite }, () =>
  withSource("local", async ({ source, sync, newOnly, found, unfinished }) => {
    source.add("msg_first", NOW - 60_000, "firstword");
    await sync();
    source.add("msg_other", NOW - 1000, "otherword", true, "s2");
    await newOnly();
    assert.equal(await found("otherword"), 1);
    source.add("msg_slow", NOW - 9000, "halfword", false);
    await newOnly();
    assert.equal(await found("halfword"), 1);
    assert.deepEqual(await unfinished(), ["msg_slow"]);
    source.rewrite("msg_slow", NOW - 9000, "finalword", true);
    const r = await newOnly();
    assert.equal(await found("finalword"), 1);
    assert.equal(await found("halfword"), 0);
    assert.equal(r.sweep.cycle.part.t, Number.MAX_SAFE_INTEGER, "the walk through history did not move");
  }));

test("a reply that never completes is read again for 24 h, then left to the history read", { skip: !hasSqlite }, () =>
  withSource("local", async ({ source, sync, newOnly, later, unfinished }) => {
    source.add("msg_a", NOW - 1000, "stuck", false);
    await sync();
    later(23 * HOUR);
    await newOnly();
    assert.deepEqual(await unfinished(), ["msg_a"]);
    later(2 * HOUR);
    await newOnly();
    assert.deepEqual(await unfinished(), []);
  }));

test("at most 500 unfinished replies are listed; the oldest are dropped", { skip: !hasSqlite }, () =>
  withSource("local", async ({ source, sync, newOnly, unfinished }) => {
    const n = TRANSCRIPT_SEARCH_INDEX_LIMITS.unfinishedMax + 1;
    for (let i = 0; i < n; i++) source.add(`msg_${i}`, NOW - HOUR + i, `open${i}x`, false);
    await sync({ limit: 500 });
    await sync({ limit: 500 });
    await newOnly();
    const ids = await unfinished();
    assert.equal(ids.length, 500);
    assert.ok(!ids.includes("msg_0"));
  }));

test("a machine's message that arrives late, older than the newest already read, is indexed by the next pass", { skip: !hasSqlite }, () =>
  withSource("store", async ({ source, sync, newOnly, found }) => {
    source.add("msg_new", NOW - 1000, "newerword");
    await sync();
    source.add("msg_late", NOW - 60_000, "lateword");
    await newOnly();
    assert.equal(await found("lateword"), 1);
  }));
