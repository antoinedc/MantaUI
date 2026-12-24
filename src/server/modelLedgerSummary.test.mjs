// `ledger:summary` (the Settings spend card) reads the whole history: it must do
// so in the database worker under a time budget, never on the main thread.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";
import { ledgerSummary } from "./modelLedger.mjs";
import { _setWorkerFactory, _shutdownOffload } from "./dbOffload.mjs";
import { _resetDbHandle } from "./opencodeDb.mjs";
import { createFixtureDb, withFixtureDb, sqliteAvailable } from "./fixtures/opencodeV2DbFixture.mjs";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const turn = (id, sessionId, at, cost) => ({
  id,
  sessionId,
  timeCreated: at,
  data: { providerID: "anthropic", modelID: "m", cost, tokens: { input: 1, output: 2, cache: { read: 3, write: 4 } }, time: { created: at, completed: at + 1000 } },
});

/** A fixture with an old turn (10 days) in a main session and a recent one in its subagent. */
async function withHistory(t, fn) {
  if (!(await sqliteAvailable())) return t.skip("node:sqlite unavailable");
  const now = Date.now();
  const fixture = await createFixtureDb({
    sessions: [
      { id: "main", directory: "/w" },
      { id: "child", parentId: "main", agent: "explore", directory: "/w" },
    ],
    messages: [turn("old", "main", now - 10 * DAY, 4), turn("new", "child", now - HOUR, 1)],
  });
  const asked = [];
  _setWorkerFactory(() => {
    const real = new Worker(new URL("./dbWorker.mjs", import.meta.url));
    return {
      on: (...a) => real.on(...a),
      unref: () => real.unref(),
      ref: () => real.ref(),
      terminate: () => real.terminate(),
      postMessage: (m) => {
        asked.push(m.task);
        real.postMessage(m);
      },
    };
  });
  try {
    await withFixtureDb(fixture, () => fn({ now, asked }));
  } finally {
    await _shutdownOffload();
    _setWorkerFactory(null);
    fixture.close();
  }
}

test("ledgerSummary is computed by the database worker, over the whole history", async (t) => {
  await withHistory(t, async ({ asked }) => {
    const r = await ledgerSummary();
    assert.deepEqual(asked, ["ledgerSummary"]);
    assert.equal(r.supported, true);
    assert.equal(r.complete, true);
    assert.deepEqual(r.totals, { turns: 2, cost: 5, input: 2, output: 4, cacheRead: 6, cacheWrite: 8 });
    assert.deepEqual(
      r.byAgent.map((a) => [a.agent, a.isChild, a.cost]),
      [["build", false, 4], ["explore", true, 1]],
    );
    assert.deepEqual(r.byProject, [{ directory: "/w", turns: 2, cost: 5 }]);
  });
});

test("ledgerSummary honours sinceMs", async (t) => {
  await withHistory(t, async ({ now }) => {
    const r = await ledgerSummary({ sinceMs: now - DAY });
    assert.equal(r.totals.turns, 1);
    assert.equal(r.totals.cost, 1);
  });
});

test("ledgerSummary out of time: the newest turns only, marked incomplete with how far back it got", async (t) => {
  await withHistory(t, async ({ now }) => {
    const r = await ledgerSummary({}, { budgetMs: 0, windowMessages: 1 });
    assert.equal(r.complete, false);
    assert.equal(r.totals.turns, 1);
    assert.equal(r.totals.cost, 1);
    assert.equal(r.coveredFromMs, now - HOUR);
  });
});

test("ledgerSummary: a failed read rejects with a message for the user, never 'unsupported'", async (t) => {
  await withHistory(t, async () => {
    _setWorkerFactory(() => {
      const handlers = {};
      return {
        on: (ev, f) => (handlers[ev] = f),
        unref() {},
        ref() {},
        terminate: async () => {},
        postMessage: (m) => setImmediate(() => handlers.message({ id: m.id, ok: false, error: { message: "disk I/O error at /home/u/opencode.db" } })),
      };
    });
    await assert.rejects(ledgerSummary(), { message: "Your spend history couldn't be read. Try again." });
  });
});

test("ledgerSummary without a database is unsupported", async () => {
  const prev = process.env.MANTA_OPENCODE_DB;
  process.env.MANTA_OPENCODE_DB = "/nonexistent/opencode.db";
  _resetDbHandle();
  try {
    assert.deepEqual(await ledgerSummary(), { supported: false });
  } finally {
    if (prev === undefined) delete process.env.MANTA_OPENCODE_DB;
    else process.env.MANTA_OPENCODE_DB = prev;
    _resetDbHandle();
  }
});
