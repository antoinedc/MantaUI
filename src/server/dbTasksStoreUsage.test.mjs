// Usage, knowledge capture and topics over both files: a task that ran on a machine (the coordinator's store) reads like a local one.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { aggregate, createLedgerRowCache, endpointSummary, ledgerSummary, _resetEndpointSummaryCache } from "./modelLedger.mjs";
import { getDb } from "./opencodeDb.mjs";
import { closeDbWorkers, runDbTask } from "./dbOffload.mjs";
import { TASKS } from "./dbTasks.mjs";
import { createUserMessageReader } from "./knowledge/corrections.mjs";
import { createSkillLoadReader } from "./knowledge/readers.mjs";
import { createTranscriptSearchIndex } from "./knowledge/transcriptSearchIndex.mjs";
import { DIR, STORE, T, engineSeed, removeStore, withFiles, writeStore } from "./fixtures/historyBothFixture.mjs";
import { withFixtureDb } from "./fixtures/opencodeV2DbFixture.mjs";

test.after(() => closeDbWorkers());

const step = (id, at, { input = 100, cost = 0.5 } = {}) => ({
  id,
  type: "assistant",
  agent: "dev",
  model: { providerID: "anthropic", id: "claude-x" },
  cost,
  tokens: { input, output: 20, reasoning: 0, cache: { read: 30, write: 5 } },
  time: { created: at, completed: at + 2000 },
  content: [
    { type: "text", text: "loading the needle skill" },
    { type: "tool", id: "c1", name: "skill", state: { status: "completed", input: { name: "deploy" }, content: [{ type: "text", text: "ok" }] } },
  ],
});

function task(id, { at = T, updated = at + 5000 } = {}) {
  return {
    id,
    updated,
    records: [
      { id: `msg_${id}a`, type: "user", time: { created: at + 100 }, text: "please ship the needle" },
      step(`msg_${id}b`, at + 200),
      { id: `msg_${id}c`, type: "user", time: { created: at + 3000 }, text: "no, not like that" },
    ],
  };
}

const mine = task("ses_mine");
const theirs = task("ses_task", { at: T + 10_000 });
const stored = (c) => [{ conv: c }];
const badStore = () => writeFileSync(STORE, "not a database ".repeat(100));

const newCache = () => createLedgerRowCache({ offload: true, ttlMs: 0 });
const ledger = async (cache) => (await cache.fetchRows(await getDb(), T - 1000)).sort((a, b) => a.startedMs - b.startedMs);

test("the ledger counts a task once, wherever it ran, and a second pass or a restart books nothing twice", async () => {
  const local = await withFiles({ local: [mine, theirs] }, () => ledger(newCache()));
  assert.equal(local.length, 2);
  assert.deepEqual(aggregate(local).totals, { turns: 2, cost: 1, input: 200, output: 40, cacheRead: 60, cacheWrite: 10 });

  await withFiles({ local: [mine], stored: stored(theirs) }, async () => {
    const cache = newCache();
    assert.deepEqual(await ledger(cache), local);
    assert.deepEqual(await ledger(cache), local);
    assert.deepEqual(await ledger(newCache()), local);
  });

  // held by both files (the box's own worker, marked `local`, or the same message): once
  assert.deepEqual(await withFiles({ local: [mine, theirs], stored: [{ conv: theirs, source: "local" }] }, () => ledger(newCache())), local);
  assert.deepEqual(await withFiles({ local: [mine, theirs], stored: stored(theirs) }, () => ledger(newCache())), local);
});

test("a store that appears later, then sends old messages late, then breaks: nothing is skipped or doubled", async () => {
  await withFiles({ local: [mine] }, async () => {
    const cache = newCache();
    const alone = await ledger(cache);
    writeStore(stored(theirs));
    assert.equal((await ledger(cache)).length, 2);
    // the machine was out of reach: a step created hours before the last pass arrives now
    writeStore(stored({ ...theirs, updated: theirs.updated + 3_600_000 * 5, records: [...theirs.records, step("msg_late", T + 50, { input: 7 })] }));
    const caught = await ledger(cache);
    assert.deepEqual(caught.map((r) => r.input), [7, 100, 100]);
    badStore();
    assert.deepEqual(await ledger(cache), caught); // what was read is kept
    assert.deepEqual(await ledger(newCache()), alone); // never read: this box's rows, unchanged
  });
});

test("the routing measurement includes tasks on machines, and keeps this box's figures when the store is broken", async () => {
  const measure = async () => {
    _resetEndpointSummaryCache();
    return (await endpointSummary({ sinceMs: T - 1000 })).endpoints["anthropic/claude-x"].mix;
  };
  const both = await withFiles({ local: [mine, theirs] }, measure);
  assert.equal(both.input, 200);
  assert.deepEqual(await withFiles({ local: [mine], stored: stored(theirs) }, measure), both);
  assert.deepEqual(await withFiles({ local: [mine, theirs], stored: stored(theirs) }, measure), both);
  await withFiles({ local: [mine] }, async () => {
    badStore();
    assert.equal((await measure()).input, 100);
  });
});

test("what was counted stays counted when its run is abandoned, and the server's follow-up round adds only its own", async () => {
  const measure = async () => {
    _resetEndpointSummaryCache();
    const rows = await ledger(newCache());
    return { totals: aggregate(rows).totals, mix: (await endpointSummary({ sinceMs: T - 1000 })).endpoints["anthropic/claude-x"]?.mix };
  };
  const counted = await withFiles({ local: [mine], stored: stored(theirs) }, measure);
  assert.equal(counted.totals.input, 200);
  const abandoned = [{ conv: theirs, abandoned: true }];
  assert.deepEqual(await withFiles({ local: [mine], stored: abandoned }, measure), counted);

  // the server goes on under the same session: the earlier step is in both files
  const followUp = { ...theirs, records: [...theirs.records, step("msg_follow", T + 20_000, { input: 7 })] };
  const after = await withFiles({ local: [mine, followUp], stored: abandoned }, measure);
  assert.equal(after.totals.turns, 3);
  assert.equal(after.totals.input, 207);
  assert.equal(after.mix.input, 207);
});

test("the spend card counts tasks on machines once, and keeps this box's figures when the store is broken", async () => {
  const totals = async () => (await ledgerSummary()).totals;
  const both = await withFiles({ local: [mine, theirs] }, totals);
  assert.equal(both.turns, 2);
  assert.deepEqual(await withFiles({ local: [mine], stored: stored(theirs) }, totals), both);
  assert.deepEqual(await withFiles({ local: [mine, theirs], stored: stored(theirs) }, totals), both);
  assert.deepEqual(await withFiles({ local: [mine], stored: [{ conv: theirs, abandoned: true }] }, totals), both);
  await withFiles({ local: [mine] }, async () => {
    badStore();
    assert.equal((await totals()).input, 100);
  });
});

test("the spend card cut short on either side counts both only from where that side got to", async () => {
  const conv = (id, ...times) => ({ id, updated: T, records: times.map((at) => step(`msg_${id}${at}`, T + at)) });
  const cut = async (local, machine) =>
    withFiles({ local: [local], stored: stored(machine) }, () => runDbTask("ledgerSummary", { budgetMs: 0, windowMessages: 1, storePath: STORE }));
  // this box's history is cut: the machine's older turn is left out
  const box = await cut(conv("ses_mine", 100, 40_000), conv("ses_task", 20_000));
  assert.deepEqual([box.complete, box.coveredFromMs, box.totals.turns], [false, T + 40_000, 1]);
  // the machines' history is cut: this box's older turn is left out
  const machine = await cut(conv("ses_mine", 200), conv("ses_task", 100, 30_000));
  assert.deepEqual([machine.complete, machine.coveredFromMs, machine.totals.turns], [false, T + 30_000, 1]);
  // this box holds nothing: the machines' cut still shows
  const empty = await withFiles({ stored: stored(conv("ses_task", 100, 30_000)) }, () =>
    runDbTask("ledgerSummary", { budgetMs: 0, windowMessages: 1, storePath: STORE }),
  );
  assert.deepEqual([empty.complete, empty.coveredFromMs, empty.totals.turns], [false, T + 30_000, 1]);
});

test("the spend card gives the machines' history half the budget at most", async (t) => {
  const records = [step("msg_old", T + 100), step("msg_new", T + 30_000)];
  await withFiles({ stored: stored({ id: "ses_task", updated: T, records }) }, async () => {
    const db = await getDb();
    let clock = 0;
    t.mock.method(Date, "now", () => (clock += 600)); // the second window starts past half of the budget, within all of it
    const r = TASKS.ledgerSummary(db, { budgetMs: 1000, windowMessages: 1, storePath: STORE });
    assert.deepEqual([r.complete, r.coveredFromMs, r.totals.turns], [false, T + 30_000, 1]);
  });
});

// The knowledge readers, as the engine builds them.
const state = (ids) => ({
  db: { prepare: () => ({ all: () => ids.map((s) => ({ id: `msg_${s}c`, sid: s, at: T })) }) },
});
const knowledge = async () => ({
  corrections: await createUserMessageReader({ state: state(["ses_mine", "ses_task"]), runDbTask })({ sinceMs: T }),
  skills: await createSkillLoadReader({ runDbTask, now: () => T + 60_000 })(["deploy"]),
});

test("knowledge reads a machine task's corrections and skill loads like a local one's", async () => {
  const local = await withFiles({ local: [mine, theirs] }, knowledge);
  assert.deepEqual(local.corrections.map((c) => [c.sessionID, c.afterAssistant]), [["ses_task", true], ["ses_mine", true]]);
  assert.deepEqual(local.skills, { deploy: T + 10_200 });
  assert.deepEqual(await withFiles({ local: [mine], stored: stored(theirs) }, knowledge), local);
  await withFiles({ local: [mine] }, async () => {
    const alone = await knowledge();
    badStore();
    assert.deepEqual(await knowledge(), alone);
  });
});

const topics = async () => {
  const run = async (name, args) => {
    const { unreadable, ...rest } = await runDbTask(name, args, { store: true });
    return rest;
  };
  const sessionId = "ses_task";
  return {
    units: (await run("topicUnitMessages", { sessionIds: ["ses_mine", sessionId] })).sessions,
    facts: (await run("topicSessionFacts", { ids: ["ses_mine", sessionId] })).sessions[sessionId].empty,
    texts: (await run("topicHistory", { op: "texts", sessionId, ids: [`msg_${sessionId}a`] })).texts,
    before: (await run("topicHistory", { op: "humansBefore", sessionId, at: T + 60_000 })).rows,
    first: (await run("topicHistory", { op: "firstAfter", sessionIds: ["ses_mine", sessionId], at: T + 5000 })).first,
    answer: (await run("topicHistory", { op: "lastAnswer", sessionId })).text,
    lines: (await run("topicHistory", { op: "lastExchanges", sessionId })).lines,
    after: (await run("topicHistory", { op: "assistantAfter", sessionId, messageId: `msg_${sessionId}a` })).id,
  };
};

test("topics read a machine task's messages and how it ended like a local one's", async () => {
  const local = await withFiles({ local: [mine, theirs] }, topics);
  assert.equal(local.answer, "loading the needle skill");
  assert.equal(local.facts, false);
  assert.deepEqual(await withFiles({ local: [mine], stored: stored(theirs) }, topics), local);
});

test("topics give no answer from the store alone: a local conversation would read as gone", async () => {
  const fixture = await engineSeed([mine]);
  try {
    writeStore(stored(theirs));
    await withFixtureDb(fixture, async () => {
      await getDb();
      writeFileSync(fixture.dbPath, "not a database ".repeat(100));
      await assert.rejects(runDbTask("topicSessionFacts", { ids: ["ses_mine"] }, { store: true }), /opencode\.db|database/);
    });
  } finally {
    fixture.close();
    removeStore();
  }
});

async function withIndex(fn) {
  const dir = mkdtempSync(join(tmpdir(), "manta-index-both-"));
  const open = () => createTranscriptSearchIndex({ path: join(dir, "i.sqlite"), provenanceFilter: async () => [] });
  try {
    return await fn(open);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const found = async (index) => (await index.search({ query: "needle", directory: DIR })).hits.map((h) => h.messageId ?? h.message_id).sort();
const synced = async (index) => {
  const r = await index.sync();
  assert.equal(r.status, "ok");
  return r;
};

test("the search index holds a machine task once, keeps its own place in the store, and survives a restart or a broken store", async () => {
  const local = await withFiles({ local: [mine, theirs] }, () =>
    withIndex(async (open) => {
      const index = open();
      await synced(index);
      return found(index).finally(() => index.close());
    }),
  );
  assert.equal(local.length, 4);

  await withFiles({ local: [mine] }, () =>
    withIndex(async (open) => {
      let index = open();
      await synced(index);
      assert.equal((await found(index)).length, 2);
      writeStore(stored(theirs)); // the store appears later
      await synced(index);
      assert.deepEqual(await found(index), local);
      index.close();
      index = open();
      assert.equal((await synced(index)).scanned.parts.indexed, 0);
      assert.deepEqual(await found(index), local);
      badStore();
      await synced(index);
      await synced(index);
      assert.deepEqual(await found(index), local); // nothing is taken for deleted
      index.close();
    }),
  );
});

test("one row at a time, the index still walks the whole store: its position is not OpenCode's", async () => {
  await withFiles({ local: [mine], stored: stored(theirs) }, () =>
    withIndex(async (open) => {
      const index = open();
      for (let i = 0; i < 12; i++) assert.equal((await index.sync({ limit: 1 })).status, "ok");
      assert.equal((await found(index)).length, 4);
      index.close();
    }),
  );
});
