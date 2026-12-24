// wiring.test.mjs — the planner as the box builds it: real readers, stand-ins for everything it must not write. Plus the one RPC channel.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, readdirSync, rmSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFixtureDb } from "../fixtures/opencodeV2DbFixture.mjs";
import { createRequestStore } from "../requests/store.mjs";
import { TASKS } from "../dbTasks.mjs";
import { attachArchive } from "../historyArchiveFile.mjs";
import { buildHandlers, handleRpcRequest } from "../rpc.mjs";
import { stubRpcDeps } from "../fixtures/rpcStubDeps.mjs";
import { createTopicsEngine } from "./wiring.mjs";
import { createTopicStore } from "./store.mjs";
import { PLANNER_VERSION } from "./unitPlan.mjs";
import { READ_BUDGET_MS } from "./migration.mjs";
import { chatChainOf } from "../chatChain.mjs";

const forbidden = (name) => () => {
  throw new Error(`the sorting plan must never call ${name}`);
};

/** `sortingRetired`: `true`/`false` pass the option; "unset" passes nothing, so the engine's own default decides (what the box runs). The sorting's own tests build it with the sorting ON, as `false`. */
async function box({ now, onDbTask, windowStatus = () => ({}), postSynthetic, sortingRetired = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "topics-wiring-"));
  const fx = await createFixtureDb({
    sessions: [{ id: "ses_a", directory: "/w/envie", title: "Envie chat", timeCreated: 1, timeUpdated: 2 }],
    messages: [{ id: "m1", sessionId: "ses_a", timeCreated: 1000, data: { role: "user" } }, { id: "m2", sessionId: "ses_a", timeCreated: 2000, data: { role: "user" } }],
    parts: [{ id: "p1", messageId: "m1", sessionId: "ses_a", timeCreated: 1000, data: { type: "text", text: "fix the thing" } }, { id: "p2", messageId: "m2", sessionId: "ses_a", timeCreated: 2000, data: { type: "text", text: "and the other" } }],
  });
  const db = new DatabaseSync(fx.dbPath);
  attachArchive(db, fx.dbPath); // the views every history handle has
  const requestPath = join(dir, "requests.sqlite");
  const rs = createRequestStore({ path: requestPath });
  rs.available();
  rs.close();
  const calls = { lookup: [] };
  const registry = { lookup: async (d) => (calls.lookup.push(d), { slug: "envie" }), identify: forbidden("registry.identify"), register: forbidden("registry.register"), save: forbidden("registry.save") };
  const engine = createTopicsEngine({
    projects: () => [{ tmuxSession: "envie", windows: [{ opencodeSessionId: "ses_a", name: "Envie chat" }] }],
    loadJobs: async () => [],
    runSessionIds: async () => [],
    loadScheduleJobs: async () => [],
    registry,
    promptOrigins: { getRecord: () => null, userSessions: () => ({ sessions: new Set(), since: null }) },
    commandOf: () => null,
    handoff: { chainOf: (s) => [s], successorOf: () => null },
    agentHomes: async () => ({ roots: [join(dir, "agents")], leads: ["manta"] }),
    windowStatus,
    ...(postSynthetic ? { postSynthetic } : {}),
    runDbTask: async (task, args, opts) => (onDbTask?.(task, args, opts), TASKS[task](db, args)),
    summaryModel: { resolveCheapWriter: forbidden("the writer (nothing here needs the model)") },
    oc: { generateTextStrict: forbidden("oc.generateTextStrict") },
    backgroundBudget: { check: forbidden("backgroundBudget.check"), record: forbidden("backgroundBudget.record") },
    options: { store: createTopicStore({ path: join(dir, "topics", "state.sqlite") }), requestStorePath: requestPath, reportFile: join(dir, "topics", "migration-report.md"), delayMs: 0, log: () => {}, ...(sortingRetired === "unset" ? {} : { sortingRetired }), ...(now ? { now } : {}) },
  });
  return { dir, engine, requestPath, calls, done: () => { engine.stop(); engine.store.close(); db.close(); fx.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("once the migration is applied the planner starts no new run, however much time passes: no daily re-plan, no model call", async () => {
  const clock = { now: Date.now() };
  const b = await box({ now: () => clock.now });
  try {
    await b.engine.sweep(); // the first plan (carried to the end by one or more sweeps)
    for (let i = 0; i < 20 && !b.engine.store.latestRun({ finishedOnly: true }); i++) await b.engine.sweep();
    assert.ok(b.engine.store.latestRun({ finishedOnly: true }), "the first run finished");
    await b.engine.live.applyLatest();
    assert.ok(b.engine.store.appliedRun());
    const runs = () => b.engine.store.rowCounts().topic_migration;
    const before = runs();
    b.engine.start();
    for (const days of [2, 9]) {
      clock.now += days * 24 * 3600_000;
      await b.engine.sweep();
      await b.engine.sweep();
    }
    assert.equal(runs(), before, "no new run");
    assert.equal(b.engine.store.appliedRun().mode, "apply");
  } finally {
    b.done();
  }
});

test("topics are retired: the box as it runs plans nothing and applies no plan, so the history sort makes no topic", async () => {
  const b = await box({ sortingRetired: true });
  try {
    b.engine.start();
    for (let i = 0; i < 5; i++) await b.engine.sweep();
    assert.equal(b.engine.store.latestRun(), null, "no plan run was ever started");
    // a finished plan that is already there (made by hand here) is not written into the topic tables either
    await b.engine.planner.runToCompletion();
    assert.ok(b.engine.store.latestRun({ finishedOnly: true }), "there is a finished plan with topics in it");
    const topics = () => b.engine.store.rowCounts().topic;
    const before = topics();
    assert.deepEqual(await b.engine.live.applyLatest(), { applied: 0, failed: 0, runId: null });
    await b.engine.sweep();
    assert.equal(b.engine.store.appliedRun(), null, "nothing was applied");
    assert.equal(topics(), before, "no topic row was written");
  } finally {
    b.done();
  }
});

test("the production default is retired: an engine built WITHOUT the sortingRetired option plans nothing and applies no plan", async () => {
  const b = await box({ sortingRetired: "unset" });
  try {
    b.engine.start();
    for (let i = 0; i < 5; i++) await b.engine.sweep();
    assert.equal(b.engine.store.latestRun(), null, "no plan run was started");
    await b.engine.planner.runToCompletion(); // a finished plan made by hand
    const before = b.engine.store.rowCounts().topic;
    assert.deepEqual(await b.engine.live.applyLatest(), { applied: 0, failed: 0, runId: null });
    await b.engine.sweep();
    assert.equal(b.engine.store.appliedRun(), null, "the saved plan was not applied");
    assert.equal(b.engine.store.rowCounts().topic, before, "no topic row was written");
  } finally {
    b.done();
  }
});

test("with the sorting on (the sorting's own tests) the same finished plan IS applied: the retirement is the only difference", async () => {
  const b = await box({ sortingRetired: false });
  try {
    await b.engine.planner.runToCompletion();
    const before = b.engine.store.rowCounts().topic;
    await b.engine.live.applyLatest();
    assert.ok(b.engine.store.appliedRun(), "applied");
    assert.ok(b.engine.store.rowCounts().topic > before, "and it made topics");
  } finally {
    b.done();
  }
});

test("a plan run writes only the topic store and its report: the request store is byte-for-byte as it was, at version 4, and the registry is only ever asked", async () => {
  const b = await box();
  try {
    const before = readFileSync(b.requestPath);
    const mtime = statSync(b.requestPath).mtimeMs;
    const r = await b.engine.planner.runToCompletion();
    assert.equal(r.finished, true);
    assert.ok(before.equals(readFileSync(b.requestPath)));
    assert.equal(statSync(b.requestPath).mtimeMs, mtime);
    const raw = new DatabaseSync(b.requestPath, { readOnly: true });
    assert.equal(raw.prepare("PRAGMA user_version").get().user_version, 4);
    raw.close();
    assert.deepEqual(b.calls.lookup, ["/w/envie"]);
    assert.equal(existsSync(join(b.dir, "topics", "state.sqlite")), true);
    assert.match(readFileSync(join(b.dir, "topics", "migration-report.md"), "utf8"), /^# Sorting report/);
    assert.equal(statSync(join(b.dir, "topics", "migration-report.md")).mode & 0o777, 0o600);
    // (a read-only connection to a write-ahead-log database may create that file's own -shm / -wal companions when no writer has it open: they are not data)
    assert.deepEqual(readdirSync(b.dir).filter((f) => !/^requests\.sqlite-(shm|wal)$/.test(f)).sort(), ["requests.sqlite", "topics"], "nothing else was created in the box's folder");
    // nothing was applied
    assert.deepEqual(b.engine.store.rowCounts().topic, 0);
    assert.equal(b.engine.store.latestRun().mode, "plan");
  } finally {
    b.done();
  }
});

test("migration() answers the newest finished run with its report, a named run, or nothing yet", async () => {
  const b = await box();
  try {
    assert.deepEqual(b.engine.migration({}), { run: null, report: null });
    await b.engine.planner.runToCompletion();
    const latest = b.engine.migration({});
    assert.equal(latest.run.mode, "plan");
    assert.equal(latest.report.plan.totals.units, 1);
    assert.equal(b.engine.migration({ runId: latest.run.runId }).run.runId, latest.run.runId);
    assert.deepEqual(b.engine.migration({ runId: "run_nope" }), { run: null, report: null });
  } finally {
    b.done();
  }
});

async function rpc(handlers, channel, body = "{}") {
  const req = new EventEmitter();
  req.headers = {};
  let status;
  const response = new Promise((resolve) => {
    handleRpcRequest(handlers, channel, req, { writeHead: (s) => { status = s; }, end: (data) => resolve({ status, body: JSON.parse(String(data)) }) });
  });
  req.emit("data", body);
  req.emit("end");
  return response;
}

test("topics:migration over /rpc: the report, a named run, none yet, an unwired box, and an unreadable store as a safe sentence", async () => {
  const b = await box();
  try {
    const h = buildHandlers(stubRpcDeps({ oc: {}, topics: b.engine }));
    assert.deepEqual((await rpc(h, "topics:migration")).body.result, { run: null, report: null });
    await b.engine.planner.runToCompletion();
    const latest = await rpc(h, "topics:migration", JSON.stringify({ args: [{}] }));
    assert.equal(latest.status, 200);
    const runId = latest.body.result.run.runId;
    assert.equal(latest.body.result.report.plan.plannerVersion, PLANNER_VERSION);
    assert.equal((await rpc(h, "topics:migration", JSON.stringify({ args: [{ runId }] }))).body.result.run.runId, runId);
    assert.deepEqual((await rpc(h, "topics:migration", JSON.stringify({ args: [{ runId: "run_nope" }] }))).body.result, { run: null, report: null });

    const off = await rpc(buildHandlers(stubRpcDeps({ oc: {} })), "topics:migration");
    assert.equal(off.status, 503);

    const broken = buildHandlers(stubRpcDeps({ oc: {}, topics: { migration: () => { throw new Error("EACCES /home/private/topics/state.sqlite"); } } }));
    const r = await rpc(broken, "topics:migration");
    assert.equal(r.status, 500);
    assert.deepEqual(r.body, { error: "Couldn't read the sorting report" });
    assert.ok(!JSON.stringify(r.body).includes("private"));
  } finally {
    b.done();
  }
});

test("on a box whose applied run is an older planner's: the sweep makes the copy first, starts the re-sort run, applies it, and then the planner is over; nothing else changes", async () => {
  const clock = { now: Date.now() };
  const b = await box({ now: () => clock.now });
  try {
    // the first sorting, as an older release made it
    await b.engine.planner.runToCompletion();
    await b.engine.live.applyLatest();
    b.engine.store.write(({ run }) => run("UPDATE topic_migration SET version = 1"));
    assert.equal(b.engine.store.appliedRun().version, 1);
    const copyOf = () => readdirSync(join(b.dir, "topics")).filter((f) => f.startsWith("state.sqlite.pre-resort-v"));
    assert.deepEqual(copyOf(), [], "no copy yet");
    clock.now += 60_000;
    b.engine.start();
    for (let i = 0; i < 10 && b.engine.store.appliedRun().version < PLANNER_VERSION; i++) await b.engine.sweep();
    assert.equal(b.engine.store.appliedRun().version, PLANNER_VERSION, "the re-sort run is the applied one");
    assert.equal(copyOf().length, 1, "the copy was made");
    assert.match(copyOf()[0], /^state\.sqlite\.pre-resort-v2-\d{4}-\d\d-\d\d$/);
    const run = b.engine.store.appliedRun();
    assert.equal(b.engine.store.resortOf(run.runId).fromRunId !== run.runId, true);
    assert.match(b.engine.store.resortOf(run.runId).backup, /pre-resort-v2/);
    // once applied and nothing waits, the planner starts nothing more, however much time passes
    const runs = b.engine.store.rowCounts().topic_migration;
    for (const days of [2, 9]) {
      clock.now += days * 24 * 3600_000;
      await b.engine.sweep();
    }
    assert.equal(b.engine.store.rowCounts().topic_migration, runs);
    assert.equal(copyOf().length, 1);
  } finally {
    b.done();
  }
});

test("the planner reads a conversation's messages with a generous budget (a chat of 55 handoffs and 3,000 messages needs 15 s cold), and the worker is allowed longer than the read", async () => {
  const seen = [];
  const b = await box({ onDbTask: (task, args, opts) => task === "topicUnitMessages" && seen.push([args.budgetMs, opts.timeoutMs]) });
  try {
    await b.engine.planner.runToCompletion();
    assert.ok(seen.length > 0);
    for (const [budget, timeout] of seen) assert.deepEqual([budget >= 30_000, timeout > budget], [true, true]);
    assert.deepEqual(seen[0], [READ_BUDGET_MS, READ_BUDGET_MS + 15_000]);
  } finally {
    b.done();
  }
});

// The window status is shared for a couple of seconds (summaries); what acts on it reads it fresh.
async function topicBox(status, posts) {
  const b = await box({ windowStatus: () => status.value, postSynthetic: async (sid, body) => void posts.push({ sid, body }) });
  const live = b.engine.live.live;
  live.createThread({ project: "envie", key: "ses_a", liveSessionId: "ses_a", createdBy: "migration" });
  live.createTopic({ id: "t_a", project: "envie", threadKey: "ses_a", title: "Fix the thing", createdBy: "manta", at: Date.now() - 3_600_000 });
  live.setRow({ sessionId: "ses_a", messageId: "m1", topicId: "t_a", reason: "manta", at: Date.now() - 3_600_000 });
  const thread = live.threads().find((t) => t.key === "ses_a");
  await b.engine.live.core.summaries(thread); // a summary read: the status is now cached as idle
  return b;
}

test("an outcome card is held when a turn started inside the status cache window: the post reads the status fresh", async () => {
  const status = { value: {} };
  const posts = [];
  const b = await topicBox(status, posts);
  try {
    status.value = { ses_a: { running: true } }; // the turn started after the cached read
    const live = b.engine.live.live; // a closed topic whose card waits for the sweep (not Manta's own Done from inside the turn, which skips the hold)
    live.setDone({ id: "t_a", at: Date.now(), kind: "done" });
    live.beginPost({ topicId: "t_a", kind: "outcome", messageId: "msg_card", at: Date.now() });
    await b.engine.live.pumpPosts();
    assert.equal(posts.length, 0, "held while the turn runs");
    assert.equal(b.engine.live.live.post("t_a", "outcome").state, "pending");
  } finally {
    b.done();
  }
});

test("Done is refused for a question that appeared inside the status cache window: the refusal reads the status fresh", async () => {
  const status = { value: {} };
  const b = await topicBox(status, []);
  try {
    status.value = { ses_a: { attention: "question" } };
    assert.deepEqual(await b.engine.live.lead.done({ sessionId: "ses_a", topicId: "t_a", conclusion: "Fixed.", kind: "done" }), { ok: false, error: "A question is waiting on you in this topic" });
    assert.equal(b.engine.live.live.topic("t_a").doneAt, null);
  } finally {
    b.done();
  }
});

test("the chat chain the box wires reads the real topics engine's lineage: a /clear predecessor outside the handoff chain is in the chain", async () => {
  const b = await box();
  try {
    b.engine.live.live.createThread({ project: "envie", key: "ses_a", liveSessionId: "ses_a", createdBy: "migration" });
    b.engine.live.onConversationReplaced("ses_a", "ses_cleared"); // a /clear: ses_cleared is not in any handoff chain of ses_a
    const handoff = { chainOf: (sid) => [sid] };
    assert.deepEqual([...chatChainOf("ses_cleared", { handoff, topics: b.engine })].sort(), ["ses_a", "ses_cleared"], "the lineage is read from engine.live, not skipped");
    assert.deepEqual(chatChainOf("ses_stranger", { handoff, topics: b.engine }), ["ses_stranger"]);
  } finally {
    b.done();
  }
});

test("the history reads ask for both files, so tasks that ran on machines are read too", async () => {
  const asked = [];
  const b = await box({ onDbTask: (task, _args, opts) => asked.push([task, opts?.store === true]) });
  try {
    await b.engine.sweep();
    assert.deepEqual(asked.filter(([task, both]) => !both && task.startsWith("topic")), []);
    assert.deepEqual([...new Set(asked.map(([task]) => task))].filter((t) => t.startsWith("topic")).sort(), ["topicSessionFacts", "topicUnitMessages"]);
  } finally {
    b.done();
  }
});
