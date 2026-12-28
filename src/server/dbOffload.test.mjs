// The two lanes of the db worker pool: a read a person waits on (`lane: "user"`) never waits behind background history scans, and its time
// limit counts from the ask. Design: docs/reviews/2026-12-22-fix-design-db-read-lane.md.
// Real queue, real worker threads, a synthetic V2 database, except where a worker has to be wedged on purpose (a fake one).

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { Worker } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import { runDbTask, closeDbWorkers, _setWorkerFactory, _setOffloadMode, _stats } from "./dbOffload.mjs";
import { _resetDbHandle } from "./opencodeDb.mjs";
import { WINDOW_TOKEN } from "./dbTasks.mjs";
import { buildHandlers } from "./rpc.mjs";
import { createSqliteStore } from "../coordinator/store/sqliteStore.mjs";
import { statePath } from "../shared/paths.mjs";

const IDS = Array.from({ length: 60 }, (_, i) => `ses_${i}`);

async function withDb(fn) {
  const dir = mkdtempSync(join(tmpdir(), "db-lane-"));
  const path = join(dir, "opencode.db");
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, agent TEXT, title TEXT, metadata TEXT, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT);
    CREATE INDEX t ON session_message (time_created);
    CREATE INDEX st ON session_message (session_id, time_created);`);
  for (const id of IDS) db.prepare("INSERT INTO session_v2 VALUES (?,NULL,'/p',NULL,'t',NULL,1,1)").run(id);
  for (let i = 0; i < 20; i++) db.prepare("INSERT INTO session_message VALUES (?,?,'assistant',?,?,?,'{}')").run(`m${i}`, "ses_0", i, i + 1, i + 1);
  db.close();
  const prev = process.env.MANTA_OPENCODE_DB;
  process.env.MANTA_OPENCODE_DB = path;
  _resetDbHandle();
  _setOffloadMode("worker");
  try {
    return await fn();
  } finally {
    await closeDbWorkers();
    _setWorkerFactory(null);
    if (prev === undefined) delete process.env.MANTA_OPENCODE_DB;
    else process.env.MANTA_OPENCODE_DB = prev;
    _resetDbHandle();
    rmSync(dir, { recursive: true, force: true });
  }
}

// ONE native call of a few seconds (20^6 rows), like a scan window over cold pages.
const SLOW_FROM = "session_message a, session_message b, session_message c, session_message d, session_message e, session_message f";
const backgroundScan = () =>
  runDbTask("windowedRows", { sql: `SELECT count(*) AS n FROM ${SLOW_FROM} WHERE 1=1 ${WINDOW_TOKEN}`, col: "a.time_created", limit: 5, windowMessages: 100000 }, { timeoutMs: 120_000 });
const userScan = () =>
  runDbTask("windowedRows", { sql: `SELECT count(*) AS n FROM ${SLOW_FROM} WHERE 1=1 ${WINDOW_TOKEN}`, col: "a.time_created", limit: 5, windowMessages: 100000 }, { timeoutMs: 120_000, lane: "user" });

const timed = async (p) => {
  const t = performance.now();
  const r = await p.then(
    () => "ok",
    (e) => e.code,
  );
  return { r, ms: Math.round(performance.now() - t) };
};
const userRead = (timeoutMs = 5_000) => timed(runDbTask("sessionsById", { ids: IDS }, { timeoutMs, lane: "user" }));

// A worker that answers only when the test says so, and never announces its end when terminated (a wedged native call).
function fakeWorkers() {
  const made = [];
  _setWorkerFactory(() => {
    const w = new EventEmitter();
    w.jobs = [];
    w.terminated = false;
    w.postMessage = (m) => w.jobs.push(m);
    w.answer = () => w.emit("message", { id: w.jobs.at(-1).id, ok: true, result: {} });
    w.terminate = async () => {
      w.terminated = true;
    };
    w.ref = w.unref = () => {};
    made.push(w);
    return w;
  });
  return made;
}

test("P1: a person's short read does not wait for the background scans", async () =>
  withDb(async () => {
    const scans = [backgroundScan(), backgroundScan()];
    let scanEnded = false;
    void Promise.race(scans).then(() => (scanEnded = true));
    const reads = await Promise.all(Array.from({ length: 13 }, () => userRead(60_000)));
    assert.equal(scanEnded, false, "every read answered while both scans still ran");
    assert.ok(reads.every((x) => x.r === "ok" && x.ms < 1_000), JSON.stringify(reads));
    await Promise.all(scans);
  }));

test("P2: a person's read's time limit counts the time it waits in the queue", async () =>
  withDb(async () => {
    const scans = [userScan(), userScan()];
    const a = await userRead(300);
    assert.equal(a.r, "timeout");
    assert.ok(a.ms >= 250 && a.ms < 1_000, `released at about the limit, took ${a.ms} ms`);
    await Promise.all(scans);
  }));

test("a background job's limit still starts when it gets a worker", async () =>
  withDb(async () => {
    const made = fakeWorkers();
    const held = [1, 2].map(() => runDbTask("sessionsById", { ids: [] }, { timeoutMs: 60_000 }));
    const queued = runDbTask("sessionsById", { ids: [] }, { timeoutMs: 100 });
    queued.catch(() => {});
    await new Promise((r) => setTimeout(r, 250));
    made[0].answer();
    await held[0];
    made[0].answer();
    assert.deepEqual(await queued, {}, "waiting longer than its limit in the queue did not expire it");
    made[1].answer();
    await held[1];
  }));

test("with three background workers abandoned, a person's read still answers", async () =>
  withDb(async () => {
    const made = fakeWorkers();
    for (let i = 0; i < 3; i++) {
      await assert.rejects(runDbTask("sessionsById", { ids: [] }, { timeoutMs: 20 }), (e) => e.code === "timeout");
    }
    await assert.rejects(runDbTask("sessionsById", { ids: [] }, { timeoutMs: 20 }), (e) => e.code === "busy");
    const read = runDbTask("sessionsById", { ids: [] }, { timeoutMs: 5_000, lane: "user" });
    await new Promise((r) => setTimeout(r, 20));
    made.at(-1).answer();
    assert.deepEqual(await read, {});
    made.forEach((w) => w.emit("exit", 1)); // the wedged calls return: the abandoned count goes back to zero
  }));

test("a person's read that expires in the queue stops no worker, and the next read answers", async () =>
  withDb(async () => {
    const made = fakeWorkers();
    const read = (timeoutMs) => runDbTask("sessionsById", { ids: [] }, { timeoutMs, lane: "user" });
    const held = [read(60_000), read(60_000)];
    await assert.rejects(read(50), (e) => e.code === "timeout");
    assert.equal(made.length, 2);
    assert.ok(made.every((w) => !w.terminated), "both workers are alive");
    assert.equal(_stats().queued, 0, "the expired job left the queue");
    made.forEach((w) => w.answer());
    await Promise.all(held);
    const next = read(5_000);
    await new Promise((r) => setTimeout(r, 20));
    made.find((w) => w.jobs.length === 2).answer();
    assert.deepEqual(await next, {});
    assert.equal(made.length, 2, "answered by a worker that was already there");
  }));

test("a queued read whose deadline passed while the main thread was busy is not started when a worker frees", async () =>
  withDb(async () => {
    const made = fakeWorkers();
    const read = (timeoutMs) => runDbTask("sessionsById", { ids: [] }, { timeoutMs, lane: "user" });
    const held = [read(60_000), read(60_000)];
    const late = read(100).catch((e) => e.code);
    while (_stats().queued < 1) await new Promise((r) => setTimeout(r, 5));
    for (const until = Date.now() + 150; Date.now() < until; ); // the timer can't run
    made[0].answer(); // the worker frees before the timer gets its turn
    assert.equal(await late, "timeout");
    assert.equal(made[0].jobs.length, 1, "the expired read was never sent to a worker");
    assert.ok(made.every((w) => !w.terminated));
    made[1].answer();
    await Promise.all(held);
  }));

test("two long knowledge scans and no endpoint scan: the conversation list still answers at once", async () =>
  withDb(async () => {
    const knowledgeScan = () =>
      runDbTask(
        "sessionSearch",
        { scope: ["ses_0"], sql: `SELECT p.id AS part_id, p.time_created AS time_created FROM session_message p, session_message a, session_message b, session_message c, session_message d WHERE p.session_id = ? AND p.data || a.data || b.data || c.data || d.data = ? ${WINDOW_TOKEN}`, pattern: "no match", budgetMs: 60_000 },
        { timeoutMs: 70_000 },
      );
    const scans = [knowledgeScan(), knowledgeScan()];
    let scanEnded = false;
    void Promise.race(scans).then(() => (scanEnded = true));
    const list = await timed(runDbTask("sessionsInDirectories", { dirs: ["/p"], topLevelOnly: true }, { timeoutMs: 5_000, lane: "user" }));
    assert.equal(scanEnded, false, "the list answered while both scans still ran");
    assert.equal(list.r, "ok");
    assert.ok(list.ms < 1_000, `took ${list.ms} ms`);
    await Promise.all(scans);
  }));

test("closeDbWorkers leaves no worker and no waiting job in either lane", async () =>
  withDb(async () => {
    const made = fakeWorkers();
    const jobs = ["background", "background", "background", "user", "user", "user"].map((lane) =>
      runDbTask("sessionsById", { ids: [] }, { timeoutMs: 60_000, lane }).catch((e) => e.code),
    );
    for (let i = 0; i < 400 && _stats().workers + _stats().queued < jobs.length; i++) await new Promise((r) => setTimeout(r, 5)); // every job asked
    assert.equal(made.length, 4, "two workers per lane");
    const closing = closeDbWorkers();
    made.forEach((w) => w.emit("exit", 1)); // a real worker announces its end, which releases the job it was running
    await closing;
    assert.ok(made.every((w) => w.terminated));
    assert.deepEqual(_stats(), { workers: 0, queued: 0, abandoned: 0 });
    assert.deepEqual((await Promise.all(jobs)).sort(), ["closed", "closed", "worker_failed", "worker_failed", "worker_failed", "worker_failed"]);
  }));

test("an unknown lane is refused", async () =>
  withDb(async () => {
    await assert.rejects(runDbTask("sessionsById", { ids: [] }, { lane: "usr" }), (e) => e.code === "task_failed");
  }));

// The app's conversation search over one window, on fake workers.
function appSearch() {
  const made = fakeWorkers();
  const syncState = { everSucceeded: () => true, snapshot: () => ({ projects: [{ tmuxSession: "p", windows: [{ index: 0, name: "w", opencodeSessionId: "ses_0" }] }] }) };
  const search = buildHandlers({ syncState })["opencode:search-messages"];
  // Answers every job a worker holds until all the searches have been answered.
  const finish = async (searches) => {
    let ended = false;
    const all = Promise.all(searches).then(() => (ended = true));
    for (let i = 0; i < 400 && !ended; i++) {
      for (const w of made) if (w.jobs.length) w.emit("message", { id: w.jobs.at(-1).id, ok: true, result: { rows: [], complete: true } });
      await new Promise((r) => setTimeout(r, 5));
    }
    await all;
  };
  return { made, search, jobs: () => made.flatMap((w) => w.jobs), finish };
}

test("a person's read answers while several app searches are still running and queued", async () =>
  withDb(async () => {
    const { made, search, jobs } = appSearch();
    let ended = 0;
    const searches = Array.from({ length: 5 }, () => search({ query: "needle", scope: "all" }).finally(() => ended++));
    for (let i = 0; i < 400 && jobs().length + _stats().queued < searches.length; i++) await new Promise((r) => setTimeout(r, 5)); // every search asked
    assert.equal(jobs().length, 2, "two searches running");
    assert.equal(_stats().queued, 3, "three queued");

    const read = userRead(1_000);
    for (let i = 0; i < 400 && !jobs().some((j) => j.task === "sessionsById"); i++) await new Promise((r) => setTimeout(r, 5));
    made.find((w) => w.jobs.at(-1)?.task === "sessionsById")?.answer();
    assert.equal((await read).r, "ok");
    assert.equal(ended, 0, "no search had finished");

    await closeDbWorkers();
    made.forEach((w) => w.emit("exit", 1)); // releases the searches that were running
    await Promise.all(searches);
  }));

test("a newer search from a screen drops that screen's queued searches, and no one else's", async () =>
  withDb(async () => {
    const { search, jobs, finish } = appSearch();
    const answers = new Map();
    const ask = async (query, screenId, screenSeq) => {
      const before = jobs().length + _stats().queued;
      const done = search({ query, scope: "all", screenId, screenSeq }).then((r) => answers.set(query, r));
      // wait until it is running, queued, or has replaced a queued one
      for (let i = 0; i < 40 && jobs().length + _stats().queued === before; i++) await new Promise((r) => setTimeout(r, 5));
      return done;
    };
    const all = [];
    for (const [query, screen, seq] of [["a1", "A", 1], ["a2", "A", 2], ["a3", "A", 3], ["b1", "B", 1], ["old1"], ["old2"], ["a4", "A", 4]]) {
      all.push(ask(query, screen, seq));
      await new Promise((r) => setTimeout(r, 40));
    }
    // a1, a2 are running; a3 was still queued when a4 arrived.
    assert.deepEqual([...answers.keys()], ["a3"]);
    assert.deepEqual(answers.get("a3"), { supported: true, hits: [], groups: [], degraded: true });
    assert.equal(_stats().queued, 4, "b1, old1, old2, a4 still waiting");

    // Every remaining search gets to run.
    await finish(all);
    assert.deepEqual(jobs().map((j) => j.args.pattern).sort(), ["%a1%", "%a2%", "%a4%", "%b1%", "%old1%", "%old2%"], "a3 never reached a worker");
  }));

test("an older search that arrives after a newer one does not drop it", async () =>
  withDb(async () => {
    const { search, jobs, finish } = appSearch();
    const ask = (query, screenSeq) => search({ query, scope: "all", screenId: "A", screenSeq });
    const asked = async (n) => {
      for (let i = 0; i < 400 && jobs().length + _stats().queued < n; i++) await new Promise((r) => setTimeout(r, 5));
    };
    const busy = [search({ query: "x1", scope: "all" }), search({ query: "x2", scope: "all" })];
    await asked(2); // both search workers are taken
    let newestAnswer;
    const newest = ask("newest", 2).then((r) => (newestAnswer = r));
    await asked(3);
    const older = ask("older", 1); // typed before "newest", delayed on the way
    await asked(4);
    assert.equal(newestAnswer, undefined, "the newest search was not dropped");

    await finish([...busy, newest, older]);
    assert.ok(jobs().some((j) => j.args.pattern === "%newest%"), "the newest search reached a worker");
    assert.equal(newestAnswer.degraded, undefined);
  }));

// The wiring lives in index.mjs and rpc.mjs, which can't be imported without booting the server.
test("the reads a person waits on are wired to the user lane", () => {
  const source = (file) => readFileSync(new URL(file, import.meta.url), "utf8");
  const line = (text, start) => text.split("\n").find((l) => l.trim().startsWith(start)) ?? "";
  for (const key of ["readSessionRecords:", "readSessionsInDirectories:", "sessionEmptiness: async"]) {
    assert.match(line(source("./index.mjs"), key), /lane: "user"/, key);
  }
  assert.match(line(source("./topics/wiring.mjs"), "const history ="), /lane: "user"/);
  const search = line(source("./rpc.mjs"), "searchMessages(input");
  assert.match(search, /searchMessages\(/);
  assert.doesNotMatch(search, /lane/, "text search takes seconds: never the user lane");
});

// (`store: "only"`: the sandbox time report's reads; they never touch OpenCode's database, and run in the worker on a read-only handle)
test("a store-only read runs in the worker, without OpenCode's database, on a read-only handle", async () => {
  const store = statePath("coordinator.sqlite");
  const prev = process.env.MANTA_OPENCODE_DB;
  process.env.MANTA_OPENCODE_DB = join(tmpdir(), "no-such-opencode.db");
  _resetDbHandle();
  _setOffloadMode("worker");
  const posted = [];
  try {
    assert.equal(await runDbTask("sandboxTimeSteps", { id: "j", now: 1 }, { store: "only" }), null, "no store file: nothing");
    createSqliteStore(store).close();
    _setWorkerFactory(() => {
      const worker = new Worker(new URL("./dbWorker.mjs", import.meta.url));
      const post = worker.postMessage.bind(worker);
      worker.postMessage = (m) => (posted.push(m), post(m));
      return worker;
    });
    assert.deepEqual(await runDbTask("sandboxTime", { file: null, now: 1 }, { store: "only" }), { reading: false, older: false, tasks: [] });
    assert.deepEqual(posted.map((m) => [m.path, m.storeOnly, m.storePath]), [[null, true, store]]);
    await assert.rejects(runDbTask("allRows", { sql: "DELETE FROM main.conv", params: [] }, { store: "only" }), /readonly/);
  } finally {
    await closeDbWorkers();
    _setWorkerFactory(null);
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${store}${suffix}`, { force: true });
    if (prev === undefined) delete process.env.MANTA_OPENCODE_DB;
    else process.env.MANTA_OPENCODE_DB = prev;
    _resetDbHandle();
  }
});
