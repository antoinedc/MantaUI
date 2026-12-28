// What `servers:time` and `servers:timeSteps` answer (spec 2026-12-28-sandbox-time-report.md, §5, §6).
import assert from "node:assert/strict";
import { test } from "node:test";
import { createSandboxTime } from "./api.mjs";

const SENTENCE = "Your box couldn’t read this just now. It tries again by itself.";
const task = (id, over = {}) => ({ id, title: `Task ${id}`, project: "atlas-0123456789", name: "atlas", provider: "acme", from: 100, ms: { tests: 10 }, rev: "1:1", running: false, now: undefined, ...over });

function api(answers, over = {}) {
  const calls = [];
  const logged = [];
  const time = createSandboxTime({
    runTask: async (name, args, opts) => {
      calls.push({ name, args, opts });
      const next = answers.shift();
      if (next instanceof Error) throw next;
      return typeof next === "function" ? next() : next;
    },
    projects: async () => [{ slug: "atlas-0123456789", displayName: "Atlas" }],
    file: "/x/sandbox-time.json",
    now: () => 5000,
    log: (l) => logged.push(l),
    ...over,
  });
  return { time, calls, logged };
}

test("projects come most time first, each with its 10 latest tasks, the running ones first", async () => {
  const many = Array.from({ length: 12 }, (_, i) => task(`a${i}`, { from: 100 + i }));
  const old = task("old-running", { from: 1, running: true, now: { kind: "builds", since: 4 } });
  const big = task("h1", { project: "harbor-0123456789", name: "harbor", provider: "other", ms: { model: 1000, git: 5 } });
  const { time, calls } = api([{ reading: false, older: false, tasks: [...many, old, big] }]);
  const got = await time.time();
  assert.deepEqual(calls[0].args, { file: "/x/sandbox-time.json", now: 5000, budgetMs: 8000, names: { "atlas-0123456789": "Atlas" } });
  assert.deepEqual(calls[0].opts, { store: "only" });
  assert.deepEqual([got.at, got.since, got.reading, got.tasks, got.providers, got.ms], [5000, 1, undefined, 14, ["acme", "other"], { tests: 130, model: 1000, git: 5 }]);
  assert.deepEqual(got.projects.map((p) => [p.name, p.running, p.ms]), [["harbor", 0, { model: 1000, git: 5 }], ["atlas", 1, { tests: 130 }]]);
  assert.deepEqual(got.projects[1].tasks.map((t) => t.id), ["old-running", "a11", "a10", "a9", "a8", "a7", "a6", "a5", "a4", "a3"]);
  assert.deepEqual(got.projects[1].tasks.slice(0, 2), [
    { id: "old-running", title: "Task old-running", provider: "acme", from: 1, ms: { tests: 10 }, rev: "1:1", running: true, now: { kind: "builds", since: 4 } },
    { id: "a11", title: "Task a11", provider: "acme", from: 111, ms: { tests: 10 }, rev: "1:1" },
  ]);
});

test("once a task is older than 30 days there is no since, and unread tasks are said", async () => {
  const { time } = api([{ reading: true, older: true, tasks: [task("a")] }]);
  const got = await time.time();
  assert.deepEqual([got.since, got.reading], [null, true]);
});

test("without a store the report is empty", async () => {
  const { time } = api([null]);
  assert.deepEqual(await time.time(), { at: 5000, since: null, tasks: 0, providers: [], ms: {}, projects: [] });
});

test("calls that arrive during a reading share its answer", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const { time, calls } = api([() => gate, null]);
  const [a, b] = [time.time(), time.time()];
  release(null);
  assert.equal(await a, await b);
  assert.equal(calls.length, 1);
  await time.time();
  assert.equal(calls.length, 2);
});

test("a failure answers one safe sentence, the cause goes to the log, and the next call reads again", async () => {
  const { time, logged } = api([new Error("no such table: conv at /home/x"), null, new Error("boom")]);
  assert.deepEqual(await time.time(), { ok: false, code: "failed", message: SENTENCE });
  assert.match(logged[0], /no such table/);
  assert.equal((await time.time()).tasks, 0);
  assert.deepEqual(await time.timeSteps({ id: "j1" }), { ok: false, code: "failed", message: SENTENCE });
});

test("steps are one task's, read in the user lane within 5 s; an unknown id is not found", async () => {
  const steps = { from: 1, to: 2, steps: [] };
  const { time, calls } = api([steps, null]);
  assert.equal(await time.timeSteps({ id: "j1" }), steps);
  assert.deepEqual([calls[0].name, calls[0].args, calls[0].opts], ["sandboxTimeSteps", { id: "j1", now: 5000 }, { store: "only", lane: "user", timeoutMs: 5000 }]);
  assert.deepEqual(await time.timeSteps({ id: "nope" }), { ok: false, code: "not_found", message: SENTENCE });
  assert.equal((await time.timeSteps()).code, "not_found");
  assert.equal(calls.length, 2);
});
