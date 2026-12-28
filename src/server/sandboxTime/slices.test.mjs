// The time rules (spec 2026-12-28-sandbox-time-report.md, §3): which record wins each moment, gaps, open records and the steps.
import assert from "node:assert/strict";
import { test } from "node:test";
import { slicesOf, splitOf, stepsOf } from "./slices.mjs";

const S = 1000;
const model = (from, to) => ({ type: "assistant", created: from * S, streamed: to === null ? undefined : to * S });
const shell = (command, from, to, over = {}) => ({ type: "tool", name: "shell", command, ran: from * S, completed: to === null ? undefined : to * S, ...over });
const shellDone = (shellID, at) => ({ type: "synthetic", shellID, created: at * S });
const run = (records, over = {}) => slicesOf(records, { now: 10_000 * S, live: false, ...over });
const brief = (slices) => slices.map((s) => [s.from / S, s.to / S, s.kind]);
const split = (records, over) => Object.fromEntries(Object.entries(splitOf(run(records, over).slices)).map(([k, v]) => [k, v / S]));

test("the model wins over a command running at the same time", () => {
  assert.deepEqual(brief(run([shell("npm test", 0, 100), model(20, 40)]).slices), [[0, 20, "tests"], [20, 40, "model"], [40, 100, "tests"]]);
});

test("a reply ends when it was streamed, else when it completed; a tool that isn't a shell is files", () => {
  assert.deepEqual(split([{ type: "assistant", created: 0, streamed: 5 * S, completed: 90 * S }, { type: "assistant", created: 10 * S, completed: 12 * S }, { type: "tool", name: "read", created: 20 * S, completed: 21 * S }]), {
    model: 7, between: 13, files: 1,
  });
});

test("a background command runs until its end is told, under whatever runs in the foreground", () => {
  const records = [shell("npm test", 0, 1, { shellID: "sh_1" }), shell("git status", 30, 40), shellDone("sh_1", 100)];
  assert.deepEqual(brief(run(records).slices), [[0, 30, "tests"], [30, 40, "git"], [40, 100, "tests"]]);
});

test("waiting loses to the background command it waits for", () => {
  const records = [shell("npm test", 0, 1, { shellID: "sh_1" }), shell("sleep 60", 10, 70), shellDone("sh_1", 50)];
  assert.deepEqual(brief(run(records).slices), [[0, 50, "tests"], [50, 70, "waiting"]]);
});

test("up to 2 minutes with nothing recorded is between; longer is a pause that isn't counted", () => {
  assert.deepEqual(brief(run([model(0, 10), model(130, 140), model(261, 270)]).slices), [[0, 10, "model"], [10, 130, "between"], [130, 140, "model"], [140, 261, "pause"], [261, 270, "model"]]);
  assert.deepEqual(split([model(0, 10), model(261, 270)]), { model: 19 });
});

test("an open command counts to now in a running task, and is what runs now", () => {
  const got = run([model(0, 10), shell("npm run build", 10, null)], { live: true, now: 100 * S });
  assert.deepEqual(brief(got.slices), [[0, 10, "model"], [10, 100, "builds"]]);
  assert.deepEqual(got.now, { kind: "builds", since: 10 * S });
  assert.equal(got.slices.at(-1).now, true);
});

test("a command that was never closed in a finished task is left out, as is a background one without an end", () => {
  assert.deepEqual(brief(run([model(0, 10), shell("npm run build", 10, null), shell("npm test", 20, 21, { shellID: "sh_x" })]).slices), [[0, 10, "model"]]);
});

test("a background command of a running task counts to now", () => {
  const got = run([shell("npm test", 0, 1, { shellID: "sh_1" })], { live: true, now: 60 * S });
  assert.deepEqual(brief(got.slices), [[0, 60, "tests"]]);
  assert.deepEqual(got.now, { kind: "tests", since: 0 });
});

test("read as of an earlier moment, later records don't count and an unfinished one ends there", () => {
  // (the last one is still open, and started after that moment)
  const got = run([model(0, 10), shell("npm test", 10, 500), model(600, 700), shell("npm run build", 800, null)], { until: 100 * S, now: 100 * S, live: true });
  assert.deepEqual(brief(got.slices), [[0, 10, "model"], [10, 100, "tests"]]);
});

const steps = (records, over) => stepsOf(run(records, over).slices).map((s) => ({ ...s, from: s.from / S, to: s.to / S, ...(s.inside ? { inside: Object.fromEntries(Object.entries(s.inside).map(([k, v]) => [k, v / S])) } : {}) }));

test("a command of 60 s or more has its own row; shorter ones fold into Model working, which names those adding up to 20 s", () => {
  const records = [shell("npm test", 0, 60), model(60, 70), shell("git status", 70, 95), shell("npm run lint", 95, 110), shell("npm test", 110, 169), model(169, 179)];
  assert.deepEqual(steps(records), [
    { from: 0, to: 60, kind: "tests", runs: 1 },
    { from: 60, to: 179, kind: "model", runs: 1, inside: { git: 25, tests: 59 } },
  ]);
});

test("in a long task the limit is 2% of the counted time", () => {
  // 5000 s counted: the limit is 100 s
  const records = [model(0, 4801), shell("npm run build", 4801, 4900), shell("npm test", 4900, 5000)];
  assert.deepEqual(steps(records).map((s) => [s.kind, s.from, s.to]), [["model", 0, 4900], ["tests", 4900, 5000]]);
});

test("the same kind again after less than 60 s of folded time is one row with its runs", () => {
  const records = [shell("npm test", 0, 100), model(100, 159), shell("npm test", 159, 260), model(260, 320), shell("npm test", 320, 400)];
  assert.deepEqual(steps(records).map((s) => [s.kind, s.from, s.to, s.runs]), [["tests", 0, 260, 2], ["model", 260, 320, 1], ["tests", 320, 400, 1]]);
});

test("the same kind straight after is the same row too", () => {
  assert.deepEqual(steps([shell("npm test", 0, 100), shell("npm test", 100, 200)]).map((s) => [s.kind, s.from, s.to, s.runs]), [["tests", 0, 200, 2]]);
});

test("a folded row under 30 s is left out, and a pause is a row of its own", () => {
  const records = [shell("npm test", 0, 100), model(100, 129), shell("npm run build", 129, 200), model(400, 440)];
  assert.deepEqual(steps(records).map((s) => [s.kind, s.from, s.to]), [["tests", 0, 100], ["builds", 129, 200], ["pause", 200, 400], ["model", 400, 440]]);
});

test("what runs now has its own row, however short, and is last", () => {
  const records = [model(0, 100), shell("git push", 100, null)];
  assert.deepEqual(steps(records, { live: true, now: 105 * S }), [
    { from: 0, to: 100, kind: "model", runs: 1 },
    { from: 100, to: 105, kind: "git", runs: 1, now: true },
  ]);
  const thinking = steps([shell("npm test", 0, 100), model(100, null)], { live: true, now: 101 * S });
  assert.deepEqual(thinking.at(-1), { from: 100, to: 101, kind: "model", runs: 1, now: true });
});
