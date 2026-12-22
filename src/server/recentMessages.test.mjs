// The context and cache meters read a conversation's newest page first (#270). The three readers (`opencode:context`, `opencode:cache`, the
// handoff's measurement) run here over the real `listMessages` and a paged fake of OpenCode's timeline, newest first.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { listMessages, _resetSessionDirectoryCache, _setOcTransport } from "./opencode.mjs";
import { json, makeWithV2 } from "./fixtures/opencodeV2Router.mjs";
import { stubRpcDeps } from "./fixtures/rpcStubDeps.mjs";
import { buildHandlers, dispatch } from "./rpc.mjs";
import { createProductionHandoff } from "./handoff/wiring.mjs";
import { runDbTask, _setOffloadMode } from "./dbOffload.mjs";
import { createFixtureDb, sqliteAvailable, withFixtureDb } from "./fixtures/opencodeV2DbFixture.mjs";
import { FULL_BODY } from "./handoff/testWorld.mjs";

const withV2 = makeWithV2({ setTransport: _setOcTransport, resetSessionDirectoryCache: _resetSessionDirectoryCache });
const MIN = 60_000;

/** An assistant step at `created`; `billed` false = one with no token usage (a step still running, or one that failed). */
const step = (i, created, billed = true) => ({
  id: `msg_${String(i).padStart(5, "0")}`, type: "assistant", agent: "build", model: { id: "m", providerID: "p" }, content: [],
  time: { created, ...(billed ? { completed: created + 1_000 } : {}) },
  ...(billed ? { tokens: { input: i + 1, output: 1, reasoning: 0, cache: { read: 6_000, write: 0 } } } : {}),
});

/** `count` steps one second apart; `over(i, at)` may move or unbill one. */
function conversation(count, over = () => ({})) {
  const records = [];
  let at = 0;
  for (let i = 0; i < count; i++) {
    const { gap = 1_000, billed = true } = over(i);
    at += gap;
    records.push(step(i, at, billed));
  }
  return records;
}

/**
 * The three readers over `records`; `pages()` = the timeline pages read since it was last asked.
 * @param {object[]} records oldest first
 */
async function readers(records, { stored = {}, session = { id: "ses_a" }, runDbTask } = {}, fn) {
  const newestFirst = [...records].reverse();
  let seen = 0;
  await withV2({
    "GET /api/session/ses_a": { data: { id: "ses_a", location: { directory: "/w" } } },
    "GET /api/session/ses_a/message": ({ query }) => {
      seen++;
      const from = Number(query.cursor ?? 0);
      const to = from + Number(query.limit);
      return json({ data: newestFirst.slice(from, to), cursor: { next: to < newestFirst.length ? String(to) : null } });
    },
  }, async () => {
    const oc = { listMessages, readSession: async () => ({ state: "found", session }) };
    const handlers = buildHandlers(stubRpcDeps({
      local: { configGet: async () => ({ projects: [], ...stored }) },
      oc,
      streamInterp: { getState: () => ({ running: false }) },
      contextLimitFor: () => 200_000,
      runDbTask,
    }));
    const pages = () => { const n = seen; seen = 0; return n; };
    await fn({
      oc,
      pages,
      context: () => dispatch(handlers, "opencode:context", ["ses_a"]),
      cache: () => dispatch(handlers, "opencode:cache", ["ses_a"]),
    });
  });
}

/** What the handoff records as the session's context size. */
async function handoffTokens(oc) {
  let saved = null;
  // The card's text is written from the whole conversation in the background: its reads are over once it is saved ready or failed.
  const written = Promise.withResolvers();
  const engine = createProductionHandoff({
    oc: {
      listMessages: oc.listMessages,
      readSession: async () => ({ state: "missing" }),
      generateInSession: async () => FULL_BODY,
      listInbox: async () => [],
      listActiveSessionIds: async () => [],
    },
    tmux: { findWindowBySessionId: async () => null, findWindowByName: async () => null },
    configGet: async () => ({ handoffMode: "suggest" }),
    publish: () => {},
    delegate: () => ({ isRunningJobSession: async () => false, runningJobOwner: async () => null, reconcileV2: async () => {} }),
    contextLimitFor: () => 200_000,
    constraints: { snapshot: async () => ({ sessions: {} }) },
    extractConstraints: async () => {},
    loadState: () => null,
    saveState: async (s) => {
      saved = structuredClone(s);
      if (Object.values(saved.records).some((r) => ["ready", "failed"].includes(r.state))) written.resolve();
    },
  });
  const rec = await engine.create({ sessionId: "ses_a", trigger: "button" });
  const limit = setTimeout(() => written.reject(new Error(`the handoff is still ${engine.get(rec.id).state} after 10 s`)), 10_000);
  await written.promise.finally(() => clearTimeout(limit));
  return saved.records[rec.id].contextTokens;
}

test("on a conversation of 3,000 records the meters read one page, and show the last answer", async () => {
  await readers(conversation(3_000), {}, async ({ pages, context, cache }) => {
    assert.equal((await context()).totalInput, 3_000 + 6_000);
    assert.equal(pages(), 1);
    const c = await cache();
    assert.equal(c.lastCompleted, 3_000_000 + 1_000);
    assert.equal(c.staleTokens, 6_000);
    assert.equal(pages(), 1);
  });
});

test("the handoff measures a long conversation from its newest page", async () => {
  await readers(conversation(3_000), {}, async ({ oc }) => {
    const reads = [];
    await handoffTokens({ listMessages: (sid, opts) => (reads.push(opts ?? {}), oc.listMessages(sid, opts)) });
    assert.deepEqual(reads[0], { limit: 50, slim: true }); // the measurement is the handoff's first read
  });
});

test("an explicit choice never reads past the newest page, for background work too", async () => {
  await readers(conversation(3_000), { stored: { cacheTtl: "5m" }, session: { id: "ses_a", parentID: "ses_p" } }, async ({ pages, cache }) => {
    assert.equal((await cache()).staleAt, 3_000_000 + 1_000 + 5 * MIN);
    assert.equal(pages(), 1);
  });
});

test("with no billed answer among the newest 50, the meters give what the whole conversation gives", async () => {
  const records = conversation(3_000, (i) => ({ billed: i < 2_900 }));
  await readers(records, {}, async ({ pages, context, cache, oc }) => {
    assert.equal((await context()).totalInput, 2_900 + 6_000);
    assert.ok(pages() > 1);
    const c = await cache();
    assert.equal(c.lastCompleted, 2_900_000 + 1_000);
    assert.equal(c.staleTokens, 6_000);
    assert.equal(await handoffTokens(oc), 2_900 + 6_000);
  });
});

test("a paused background task whose pause is older than the newest 50 still reads 1 hour", async () => {
  const records = conversation(3_000, (i) => ({ gap: i === 10 ? 11 * MIN : 1_000 }));
  const last = records.at(-1).time.completed;
  await readers(records, { session: { id: "ses_a", parentID: "ses_p" } }, async ({ cache }) => {
    assert.equal((await cache()).staleAt, last + 60 * MIN);
  });
});

test("a background task that paused among the newest 50 needs one page", async () => {
  const records = conversation(3_000, (i) => ({ gap: i === 2_990 ? 11 * MIN : 1_000 }));
  await readers(records, { session: { id: "ses_a", parentID: "ses_p" } }, async ({ pages, cache }) => {
    assert.equal((await cache()).staleAt, records.at(-1).time.completed + 60 * MIN);
    assert.equal(pages(), 1);
  });
});

/** `records` as the box's own history store, read by the real task (inline: no worker in a test). */
async function withHistory(records, fn) {
  const fx = await createFixtureDb({
    sessions: [{ id: "ses_a" }],
    messages: records.map((r) => ({ id: r.id, sessionId: "ses_a", timeCreated: r.time.created, data: { role: "assistant" } })),
  });
  _setOffloadMode("inline");
  try {
    await withFixtureDb(fx, fn);
  } finally {
    _setOffloadMode("worker");
    fx.close();
  }
}

const BACKGROUND = { id: "ses_a", parentID: "ses_p" };
const skipDb = !(await sqliteAvailable());

test("a long background task that never paused reads one page, and reads 5 minutes (#300)", { skip: skipDb }, async () => {
  const records = conversation(3_000);
  await withHistory(records, async () => {
    await readers(records, { session: BACKGROUND, runDbTask }, async ({ pages, cache }) => {
      assert.equal((await cache()).staleAt, records.at(-1).time.completed + 5 * MIN);
      assert.equal(pages(), 1);
    });
  });
});

test("a pause older than the newest page is found in the box's history: one page, 1 hour (#300)", { skip: skipDb }, async () => {
  const records = conversation(3_000, (i) => ({ gap: i === 10 ? 11 * MIN : 1_000 }));
  await withHistory(records, async () => {
    await readers(records, { session: BACKGROUND, runDbTask }, async ({ pages, cache }) => {
      assert.equal((await cache()).staleAt, records.at(-1).time.completed + 60 * MIN);
      assert.equal(pages(), 1);
    });
  });
});

test("when the history store can't be read, the transcript still answers, and the failure is logged", async (t) => {
  const records = conversation(3_000, (i) => ({ gap: i === 10 ? 11 * MIN : 1_000 }));
  const warn = t.mock.method(console, "warn", () => {});
  const failing = async () => { throw new Error("db task sessionPaused exceeded 2000 ms"); };
  await readers(records, { session: BACKGROUND, runDbTask: failing }, async ({ pages, cache }) => {
    assert.equal((await cache()).staleAt, records.at(-1).time.completed + 60 * MIN);
    assert.ok(pages() > 1);
  });
  assert.match(warn.mock.calls.map((c) => c.arguments.join(" ")).join("\n"), /exceeded 2000 ms/);
});

test("the server gives the meters its history reader", () => {
  const wiring = readFileSync(new URL("./index.mjs", import.meta.url), "utf8").split("rpcHandlers = buildHandlers({")[1];
  assert.match(wiring, /^  runDbTask: knowledgeRunDbTask,$/m);
});
