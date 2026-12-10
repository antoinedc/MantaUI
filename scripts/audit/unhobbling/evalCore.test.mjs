import { test } from "node:test";
import assert from "node:assert/strict";
import { BudgetExceeded, aggregate, blindForJudge, createBudget, estimateSpend, readUsage, renderTable, shuffle } from "./evalCore.mjs";

test("the budget refuses a run that would pass the cap, before it starts", () => {
  const b = createBudget(10);
  b.add(6);
  b.assertRoom(3.9); // 9.9 <= 10
  b.assertRoom(4); // exactly the cap is allowed
  assert.throws(() => b.assertRoom(4.1), BudgetExceeded); // 10.1 > 10
  b.add(4);
  assert.equal(b.spent, 10);
  assert.throws(() => b.assertRoom(0.01), /spend cap reached/);
});

test("the budget rejects a nonsense cap or cost instead of silently never stopping", () => {
  assert.throws(() => createBudget(0), /positive/);
  assert.throws(() => createBudget(NaN), /positive/);
  const b = createBudget(1);
  assert.throws(() => b.add(-1), /non-negative/);
  assert.throws(() => b.add(NaN), /non-negative/);
});

test("readUsage sums every assistant message and says whether the last one finished", () => {
  const msg = (role, created, completed, cost, tokens) => ({ info: { role, cost, tokens, time: { created, completed } } });
  const done = readUsage([
    msg("user", 1000, undefined, 0, undefined),
    msg("assistant", 1100, 3100, 0.5, { input: 100, output: 20, reasoning: 5, cache: { read: 1000, write: 200 } }),
    msg("assistant", 3200, 6000, 0.25, { input: 50, output: 10, reasoning: 0, cache: { read: 1200, write: 0 } }),
  ]);
  assert.equal(done.usd, 0.75);
  assert.equal(done.input, 150);
  assert.equal(done.output, 30);
  assert.equal(done.cacheRead, 2200);
  assert.equal(done.steps, 2);
  assert.equal(done.wallMs, 5000); // 1000 → 6000
  assert.equal(done.complete, true);
  const cut = readUsage([msg("user", 0, undefined, 0), msg("assistant", 10, undefined, 0.1, { input: 1, output: 1 })]);
  assert.equal(cut.complete, false);
  assert.equal(readUsage([]).complete, false);
});

test("blindForJudge shows the judge only an opaque id, the task and the artifact, and keeps the key apart", () => {
  const runs = [
    { taskId: "C1", variant: "baseline", run: 1, artifact: "diff A", usd: 9 },
    { taskId: "C1", variant: "revised", run: 1, artifact: "diff B", usd: 1 },
    { taskId: "C2", variant: "baseline", run: 2, artifact: "diff C", usd: 5 },
  ];
  const { items, key } = blindForJudge(runs, { seed: 7 });
  assert.equal(items.length, 3);
  for (const it of items) assert.deepEqual(Object.keys(it).sort(), ["artifact", "id", "taskId"]);
  assert.equal(JSON.stringify(items).includes("baseline"), false);
  assert.equal(JSON.stringify(items).includes("revised"), false);
  assert.equal(JSON.stringify(items).includes("usd"), false);
  assert.deepEqual([...key.values()].map((k) => `${k.taskId}/${k.variant}/${k.run}`).sort(), ["C1/baseline/1", "C1/revised/1", "C2/baseline/2"]);
  // same seed, same order; another seed can differ
  assert.deepEqual(blindForJudge(runs, { seed: 7 }).items.map((i) => i.artifact), items.map((i) => i.artifact));
});

test("blindForJudge removes explicit variant labels but records the redaction privately", () => {
  const { items, key } = blindForJudge([{ taskId: "C1", variant: "revised", run: 1, artifact: "in eval/C1-Revised-1: tests passed" }], { seed: 1 });
  assert.equal(items[0].artifact, "in eval/C1-[redacted]-1: tests passed");
  assert.equal([...key.values()][0].leak, "revised");
});

test("shuffle keeps every item exactly once", () => {
  assert.deepEqual([...shuffle([1, 2, 3, 4, 5, 6], 3)].sort(), [1, 2, 3, 4, 5, 6]);
});

const r = (kind, taskId, variant, run, usd, score, passed = score >= 0.5, complete = true) => ({ kind, taskId, variant, run, usd, wallMs: 60000, score, passed, complete });

test("aggregate: cost per PASSED task, so a cheaper variant that fails more is not called cheaper", () => {
  const { rows } = aggregate([
    r("code", "C1", "baseline", 1, 2, 1),
    r("code", "C1", "baseline", 2, 2, 1),
    r("code", "C1", "revised", 1, 1, 1),
    r("code", "C1", "revised", 2, 1, 0), // fails
  ]);
  const base = rows.find((x) => x.variant === "baseline");
  const rev = rows.find((x) => x.variant === "revised");
  assert.equal(base.usd, 2);
  assert.equal(base.usdPerPass, 2); // 4 / 2 passes
  assert.equal(rev.usd, 1);
  assert.equal(rev.usdPerPass, 2); // 2 / 1 pass: not cheaper per completed task
  assert.equal(rev.passRate, 0.5);
});

test("aggregate: the noise floor is the mean gap between the two baseline runs of a task", () => {
  const { noise } = aggregate([
    r("code", "C1", "baseline", 1, 2, 1),
    r("code", "C1", "baseline", 2, 4, 0.5), // gap $2, score 0.5
    r("code", "C2", "baseline", 1, 1, 1),
    r("code", "C2", "baseline", 2, 1, 1), // gap 0
  ]);
  assert.equal(noise.usd, 1);
  assert.equal(noise.score, 0.25);
});

test("renderTable calls a change inside the noise floor 'within noise' and a capped run 'not a measurement'", () => {
  const within = renderTable(
    aggregate([
      r("code", "C1", "baseline", 1, 2, 1),
      r("code", "C1", "baseline", 2, 3, 1),
      r("code", "C1", "revised", 1, 2.4, 1),
      r("code", "C1", "revised", 2, 2.6, 1),
    ]),
  );
  assert.match(within, /within noise/);
  const capped = renderTable(
    aggregate([
      r("code", "C1", "baseline", 1, 2, 1),
      r("code", "C1", "baseline", 2, 2, 1),
      r("code", "C1", "revised", 1, 0.1, 0, false, false),
      r("code", "C1", "revised", 2, 0.1, 0, false, false),
    ]),
  );
  assert.match(capped, /capped runs: not a measurement/);
});

test("renderTable reports a quality regression even when cost fell", () => {
  const t = renderTable(
    aggregate([
      r("routing", "R1", "baseline", 1, 0.02, 1),
      r("routing", "R1", "baseline", 2, 0.02, 1),
      r("routing", "R1", "revised", 1, 0.01, 0.6),
      r("routing", "R1", "revised", 2, 0.01, 0.6),
    ]),
  );
  assert.match(t, /quality regressed/);
});

test("estimateSpend adds the judge call to every run and refuses a kind with no assumption", () => {
  const e = estimateSpend([{ kind: "code", runs: 4 }, { kind: "routing", runs: 10 }], { code: { low: 1, mid: 2, high: 3 }, routing: { low: 0.01, mid: 0.02, high: 0.03 } }, { low: 0.1, mid: 0.2, high: 0.3 });
  assert.equal(e.low.toFixed(2), (4 * 1.1 + 10 * 0.11).toFixed(2));
  assert.equal(e.high.toFixed(2), (4 * 3.3 + 10 * 0.33).toFixed(2));
  assert.throws(() => estimateSpend([{ kind: "x", runs: 1 }], {}, { low: 0, mid: 0, high: 0 }), /no per-run cost assumption/);
});

test("renderTable compares the baseline with whichever other variant ran, not only one named revised", () => {
  const r = (variant, usd) => ({ kind: "coding", taskId: "C1", variant, run: 1, usd, wallMs: 1000, score: 1, passed: true, complete: true });
  const table = renderTable(aggregate([r("baseline", 1), r("split", 0.5)]));
  assert.match(table, /\| coding \| 1\/1 \|/);
  assert.match(table, /-50%/);
});
