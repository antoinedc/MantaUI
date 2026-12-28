// The store's side of the sandbox time report (spec 2026-12-28-sandbox-time-report.md, §1, §4, §8), read in the real database worker.
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, test } from "node:test";
import { closeDbWorkers, runDbTask } from "../dbOffload.mjs";
import { sandboxTimeStore } from "../fixtures/sandboxTimeStore.mjs";
import { statePath } from "../../shared/paths.mjs";

const file = statePath("sandbox-time.json");
const DAY = 24 * 60 * 60 * 1000;
const NOW = 100 * DAY;
const S = 1000;
let world;

const wipe = () => {
  for (const f of [file, ...["", "-wal", "-shm"].map((s) => statePath(`coordinator.sqlite${s}`))]) rmSync(f, { force: true });
};
beforeEach(() => {
  wipe();
  world = sandboxTimeStore();
});
afterEach(async () => {
  world.close();
  await closeDbWorkers();
  wipe();
});

const read = (args = {}) => runDbTask("sandboxTime", { file, now: NOW, ...args }, { store: "only" });
const steps = (id) => runDbTask("sandboxTimeSteps", { id, now: NOW }, { store: "only", lane: "user" });
/** A task that ran `seconds` of tests, started `age` before now. */
const tests = (job, seconds, { age = DAY, ...over } = {}) => {
  const from = NOW - age;
  return world.conv(job, { created: from, parts: [{ shell: "npm test", at: [from, from + seconds * S] }], ...over });
};
const byId = (answer) => Object.fromEntries(answer.tasks.map((t) => [t.id, t]));
const total = (answer) => answer.tasks.reduce((n, t) => n + Object.values(t.ms).reduce((a, b) => a + b, 0), 0);

test("a sandbox of any provider counts, under its kind without -task; this box and the user's servers don't", async () => {
  tests("j-acme", 10);
  tests("j-local", 10, { kind: "local" });
  tests("j-byo", 10, { kind: "byo" });
  const got = await read();
  assert.deepEqual(got.tasks.map((t) => [t.id, t.provider, t.ms]), [["j-acme", "acme", { tests: 10 * S }]]);
});

test("two attempts of a job, an abandoned one included, are one task with the newest title and project", async () => {
  tests("j1", 10, { age: 2 * DAY, title: "old title" });
  world.store.tx(() => world.store.putRun({ ...world.store.getRun("j1:1"), abandoned: true }));
  tests("j1", 30, { attempt: 2, title: "new title", project: "harbor-0123456789" });
  tests("j1", 5, { attempt: 2, id: "j1-child", parent: "j1-2", title: "look around", age: DAY / 2 });
  const [task, ...more] = (await read()).tasks;
  assert.deepEqual(more, []);
  assert.deepEqual([task.title, task.project, task.name, task.from], ["new title", "harbor-0123456789", "harbor", NOW - 2 * DAY]);
  assert.equal(task.ms.tests, 45 * S);
});

test("a second reading leaves finished tasks alone, and reads again only the one that changed", async () => {
  tests("j1", 10, { age: 2 * DAY });
  tests("j2", 20);
  await read();
  assert.equal(statSync(file).mode & 0o777, 0o600);
  // records added without the conversation being touched aren't seen: nothing of a finished task is read again
  const more = [{ shell: "npm test", at: [NOW - DAY / 2, NOW - DAY / 2 + 100 * S] }];
  world.add("j1-1", more);
  world.add("j2-1", more);
  assert.deepEqual((await read()).tasks.map((t) => [t.id, t.ms.tests]), [["j2", 20 * S], ["j1", 10 * S]]);
  // another conversation is what moves j2's signature
  tests("j2", 1, { attempt: 2, age: DAY / 3 });
  const after = byId(await read());
  assert.equal(after.j1.ms.tests, 10 * S);
  assert.equal(after.j2.ms.tests, 121 * S);
});

test("a file of another version, or a damaged one, is built again", async () => {
  tests("j1", 10);
  await read();
  const kept = JSON.parse(readFileSync(file, "utf8"));
  kept.tasks.j1.ms = { tests: 999 };
  for (const [text, expected] of [[JSON.stringify(kept), 999], [JSON.stringify({ ...kept, v: kept.v + 1 }), 10 * S], ["{ not json", 10 * S]]) {
    writeFileSync(file, text);
    assert.equal((await read()).tasks[0].ms.tests, expected);
  }
});

test("with too little time for all the answer says so, and asking again ends at the same totals", async () => {
  for (let i = 0; i < 4; i++) tests(`j${i}`, 10 + i, { age: (i + 1) * DAY });
  tests("j-running", 5, { age: DAY / 2, live: true });
  const whole = await read({ file: null });
  assert.equal(whole.reading, false);
  let got = await read({ budgetMs: 0 });
  assert.equal(got.reading, true);
  assert.ok(total(got) < total(whole));
  for (let i = 0; i < 10 && got.reading; i++) got = await read({ budgetMs: 0 });
  assert.equal(got.reading, false);
  assert.equal(total(got), total(whole));
});

test("a deleted task leaves the report, and one older than 30 days isn't counted", async () => {
  tests("j1", 10);
  tests("j2", 20);
  const before = await read();
  assert.deepEqual([before.tasks.length, before.older], [2, false]);
  world.store.tx(() => world.store.putConv({ ...world.store.getConv("j1-1"), closed: true }));
  assert.deepEqual((await read()).tasks.map((t) => t.id), ["j2"]);
  tests("j-old", 30, { age: 31 * DAY });
  const got = await read();
  assert.deepEqual([got.tasks.map((t) => t.id), got.older], [["j2"], true]);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, "utf8")).tasks), ["j2"]);
});

test("a removed project keeps its last known name", async () => {
  tests("j1", 10, { project: "atlas-0123456789" });
  assert.equal((await read({ names: { "atlas-0123456789": "Atlas Web" } })).tasks[0].name, "Atlas Web");
  assert.equal((await read({ names: {} })).tasks[0].name, "Atlas Web");
});

test("a running task says what runs now and since when, and so do its steps", async () => {
  world.conv("j1", { created: NOW - 100 * S, live: true, parts: [{ reply: [NOW - 100 * S, NOW - 50 * S] }, { shell: "npm run build", at: [NOW - 50 * S, null] }] });
  const [task] = (await read()).tasks;
  assert.deepEqual([task.running, task.now, task.ms], [true, { kind: "builds", since: NOW - 50 * S }, { model: 50 * S, builds: 50 * S }]);
  assert.deepEqual(await steps("j1"), {
    from: NOW - 100 * S,
    to: NOW,
    steps: [
      { from: NOW - 100 * S, to: NOW - 50 * S, kind: "model", runs: 1 },
      { from: NOW - 50 * S, to: NOW, kind: "builds", runs: 1, now: true },
    ],
  });
  assert.equal(await steps("j-none"), null);
});

test("no command, output or error text gets into the answers or the file", async () => {
  world.conv("j1", { created: NOW - DAY, parts: [{ shell: "npm test -- MARKER_COMMAND", at: [NOW - DAY, NOW - DAY + 90 * S], output: "MARKER_OUTPUT", error: "MARKER_ERROR" }] });
  const seen = JSON.stringify([await read(), await steps("j1")]) + readFileSync(file, "utf8");
  assert.match(seen, /tests/);
  assert.doesNotMatch(seen, /MARKER/);
});

test("without a store there is nothing to read and none is made", async () => {
  world.close();
  wipe();
  assert.equal(await read(), null);
  assert.equal(existsSync(statePath("coordinator.sqlite")), false);
  world = sandboxTimeStore(statePath("unused.sqlite"));
});

test("read as of an earlier moment, an unfinished command counts only in a task that was still running then", async () => {
  const at = NOW - DAY;
  const parts = [{ reply: [at, at + 10 * S] }, { shell: "npm test", at: [at + 10 * S, null] }];
  world.conv("j-over", { created: at, updated: at + 20 * S, parts });
  world.conv("j-then", { created: at, updated: NOW, parts });
  const got = byId(await read({ file: null, keepMs: null, until: at + 100 * S, now: at + 100 * S }));
  assert.deepEqual([got["j-over"].ms, got["j-then"].ms], [{ model: 10 * S }, { model: 10 * S, tests: 90 * S }]);
});
