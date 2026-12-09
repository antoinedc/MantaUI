import { test } from "node:test";
import assert from "node:assert/strict";
import { createBudget } from "./evalCore.mjs";
import { judgeRuns, parseJudge, runEval, runTasks, scoreRun } from "./harness.mjs";

test("parseJudge: a JSON verdict parses; prose or an out-of-range score is an error, never a silent zero", () => {
  assert.deepEqual(parseJudge('ok {"score": 7.5, "reason": "close"}'), { score: 7.5, reason: "close" });
  assert.throws(() => parseJudge("looks fine to me"), /did not answer with JSON/);
  assert.throws(() => parseJudge('{"score": 11}'), /0 to 10/);
  assert.throws(() => parseJudge('{"score": "high"}'), /0 to 10/);
});

test("scoreRun: failing hidden tests cap a coding score at 0.3 whatever the judge thinks; routing is its accuracy", () => {
  assert.deepEqual(scoreRun("coding", { testsPass: false }, { score: 10 }), { score: 0.3, passed: false });
  const ok = scoreRun("coding", { testsPass: true }, { score: 5 });
  assert.equal(ok.passed, true);
  assert.equal(ok.score.toFixed(2), "0.85");
  assert.deepEqual(scoreRun("routing", { accuracy: 0.9 }, null), { score: 0.9, passed: true });
  assert.equal(scoreRun("research", {}, { score: 6 }).passed, false);
  assert.throws(() => scoreRun("poetry", {}, {}), /unknown task kind/);
});

const tasks = [
  { id: "R1", kind: "routing" },
  { id: "C1", kind: "coding" },
];

function fakes({ usd = { baseline: 2, revised: 1 }, judgeSeen = [] } = {}) {
  return {
    estimate: (t) => (t.kind === "coding" ? 2 : 0.1),
    run: async (task, variant) => ({
      artifact: `artifact of ${task.id}`,
      usage: { usd: task.kind === "coding" ? usd[variant] : 0.05, wallMs: 1000, complete: true },
      objective: { accuracy: variant === "baseline" ? 1 : 0.5, testsPass: true },
    }),
    judge: async (item) => {
      judgeSeen.push(item);
      return { score: 8, reason: "fine" };
    },
  };
}

test("runEval: runs every task × variant × repeat, judges coding blind, never judges routing, and aggregates", async () => {
  const seen = [];
  const out = await runEval({ tasks, variants: ["baseline", "revised"], repeats: 2, budget: createBudget(100), ...fakes({ judgeSeen: seen }) });
  assert.equal(out.results.length, 8);
  assert.equal(seen.length, 4, "only the 4 coding runs reach the judge");
  for (const it of seen) {
    assert.deepEqual(Object.keys(it).sort(), ["artifact", "id", "taskId"]);
    assert.equal(it.taskId, "C1");
  }
  assert.equal(out.spent.toFixed(2), (2 * (2 + 1) + 4 * 0.05).toFixed(2));
  const routing = out.agg.rows.filter((r) => r.kind === "routing");
  assert.equal(routing.find((r) => r.variant === "baseline").score, 1);
  assert.equal(routing.find((r) => r.variant === "revised").score, 0.5);
  assert.match(out.table, /routing/);
  assert.equal(out.stoppedBy, null);
});

test("runEval: the spend cap stops the eval before the run that would pass it, and says so", async () => {
  const logs = [];
  const out = await runEval({ tasks, variants: ["baseline", "revised"], repeats: 2, budget: createBudget(2.2), log: (l) => logs.push(l), ...fakes() });
  // R1 base 0.05, R1 rev 0.05 → 0.10; C1 base estimates 2 → 2.10 <= 2.2 runs and costs 2 → 2.10 spent; C1 rev estimate 2 → 4.10 > 2.2: stop
  assert.match(out.stoppedBy, /spend cap reached/);
  assert.ok(out.spent <= 2.2);
  assert.equal(out.results.length, 3);
  assert.ok(logs.some((l) => l.startsWith("STOP:")));
});

test("runEval: a run that throws is a capped failure in the table, not a missing row and not a stopped eval", async () => {
  const f = fakes();
  const out = await runEval({
    tasks,
    variants: ["baseline", "revised"],
    repeats: 1,
    budget: createBudget(100),
    ...f,
    run: async (task, variant) => {
      if (task.id === "C1" && variant === "revised") throw new Error("opencode refused the session");
      return f.run(task, variant);
    },
  });
  const bad = out.results.find((r) => r.taskId === "C1" && r.variant === "revised");
  assert.equal(bad.complete, false);
  assert.equal(bad.score, 0);
  assert.match(bad.error, /refused/);
  assert.equal(out.results.length, 4);
});

test("runEval: a budget error that is not the cap is not swallowed", async () => {
  await assert.rejects(
    runEval({ tasks, variants: ["baseline"], repeats: 1, budget: { assertRoom() { throw new Error("boom"); }, add() {}, spent: 0, cap: 1 }, ...fakes() }),
    /boom/,
  );
});

test("transport failures get at most two retries and each attempt's spend is counted once", async () => {
  const calls = new Map();
  const out = await runEval({
    tasks: [tasks[0]], variants: ["baseline", "revised"], repeats: 1,
    budget: createBudget(10), estimate: () => 1, sleep: async () => {},
    run: async (_task, variant) => {
      const n = (calls.get(variant) ?? 0) + 1;
      calls.set(variant, n);
      if (variant === "revised" || n < 3) {
        throw Object.assign(new Error(n === 1 ? "read ECONNRESET" : "seat service unavailable"), {
          status: n === 1 ? undefined : 503, usd: n === 1 ? 0.1 : 0,
        });
      }
      return { usage: { usd: 0.2, complete: true, wallMs: 200 }, objective: { accuracy: 1 } };
    },
  });
  assert.deepEqual([...calls.values()], [3, 3]);
  assert.deepEqual(out.results.map((r) => [r.complete, r.retries]), [[true, 2], [false, 2]]);
  assert.equal(out.spent.toFixed(2), "0.40");
  assert.match(out.table, /retries base → rev/);
  assert.match(out.table, /\| routing \| 1\/1 \| 2 → 2 \|/);
});

test("the first three identical permanent failures stop the eval, even through OpenCode's 503 wrapper", async () => {
  const reason = "thinking.adaptive.block_binding: Extra inputs are not permitted";
  const wrapped = `opencode sessionGenerate 503: ${JSON.stringify({ _tag: "ServiceUnavailableError", message: reason })}`;
  const errors = [wrapped, wrapped, reason];
  let calls = 0;
  const out = await runEval({
    tasks, variants: ["baseline", "revised"], repeats: 3,
    budget: createBudget(100), ...fakes(), sleep: async () => {},
    run: async () => { throw new Error(errors[calls++] ?? reason); },
  });
  assert.equal(calls, 3);
  assert.deepEqual(out.results.map((r) => [r.complete, r.retries]), [[false, 0], [false, 0], [false, 0]]);
  assert.equal(out.stoppedBy, `first 3 runs failed with the same non-transient error: ${reason}`);
});

test("different startup errors, repeated transient errors, and a failure streak after startup do not abort", async () => {
  const f = fakes();
  for (const [prefix, remaining] of [
    [["invalid model", "unknown provider", "invalid model"], "invalid model"],
    [["HTTP 503", "HTTP 503", "HTTP 503"], "HTTP 503"],
    [[null], "invalid model"],
  ]) {
    let runs = 0;
    const out = await runEval({
      tasks, variants: ["baseline", "revised"], repeats: 2,
      budget: createBudget(100), ...f, sleep: async () => {},
      run: async (task, variant) => {
        const error = runs < prefix.length ? prefix[runs++] : remaining;
        if (error) throw new Error(error);
        return f.run(task, variant);
      },
    });
    assert.equal(out.results.length, 8);
    assert.equal(out.stoppedBy, null);
  }
});

const done = (taskId, kind, variant, run, artifact = `work of ${taskId}`) => ({
  taskId, kind, variant, run, artifact, retries: 0, usage: { usd: 1, wallMs: 10, complete: true }, objective: { testsPass: true },
});

test("split run: task records survive a JSON hand-off and score the same as a single-process run", async () => {
  const f = fakes();
  const split = await runTasks({ tasks, variants: ["baseline", "revised"], repeats: 2, budget: createBudget(100), now: () => 0, ...f });
  const runs = JSON.parse(JSON.stringify(split.raw));
  const later = await judgeRuns({ runs, tasks, variants: ["baseline", "revised"], judge: f.judge, sleep: async () => {} });
  const whole = await runEval({ tasks, variants: ["baseline", "revised"], repeats: 2, budget: createBudget(100), now: () => 0, ...fakes() });
  assert.deepEqual(later.results, whole.results);
  assert.equal(later.judgeFailures, 0);
});

test("the judge is asked again after a dropped connection or an unusable verdict, and spend of failed calls still counts", async () => {
  const replies = [
    () => { throw Object.assign(new Error("read ECONNRESET"), { usd: 0.01 }); },
    () => { throw new Error("the judge did not answer with JSON: sorry"); },
    () => ({ score: 9, reason: "good", usd: 0.02 }),
  ];
  let calls = 0;
  const budget = createBudget(10);
  const out = await judgeRuns({
    runs: [done("C1", "coding", "baseline", 1)], tasks: [tasks[1]], variants: ["baseline", "revised"], budget, sleep: async () => {},
    judge: async () => replies[calls++](),
  });
  assert.equal(calls, 3);
  assert.equal(out.judgeFailures, 0);
  assert.equal(out.results[0].judgeRetries, 2);
  assert.equal(out.results[0].complete, true);
  assert.equal(budget.spent.toFixed(2), "0.03");
});

test("a judge that keeps failing leaves the run incomplete and is counted, not scored as zero quietly", async () => {
  let calls = 0;
  const out = await judgeRuns({
    runs: [done("C1", "coding", "baseline", 1), done("C1", "coding", "revised", 1)], tasks: [tasks[1]], variants: ["baseline", "revised"], sleep: async () => {},
    judge: async () => { calls++; throw new Error("the judge's score is not a number from 0 to 10: \"high\""); },
  });
  assert.equal(calls, 6, "three attempts for each of the two runs");
  assert.equal(out.judgeFailures, 2);
  assert.deepEqual(out.results.map((r) => [r.complete, /score is not a number/.test(r.error)]), [[false, true], [false, true]]);
});

test("a judge refusal that is not a transport error or an unusable verdict is not retried", async () => {
  let calls = 0;
  const out = await judgeRuns({
    runs: [done("C1", "coding", "baseline", 1)], tasks: [tasks[1]], variants: ["baseline", "revised"], sleep: async () => {},
    judge: async () => { calls++; throw Object.assign(new Error("opencode generate 400: unknown model"), { status: 400 }); },
  });
  assert.equal(calls, 1);
  assert.equal(out.judgeFailures, 1);
});

test("a recall run passes only when its checks pass; the judge scores the other 30%", () => {
  assert.deepEqual(scoreRun("recall", { checksPass: true }, { score: 10 }), { score: 1, passed: true });
  assert.deepEqual(scoreRun("recall", { checksPass: false }, { score: 10 }), { score: 0.3, passed: false });
});
