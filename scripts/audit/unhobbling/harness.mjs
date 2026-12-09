// The eval loop, with every model-touching step injected so it can be tested with fakes (harness.test.mjs) and run for real
// by eval.mjs. Order of events: plan → (for each task × variant × repeat: budget check → run → add actual cost) → blind judge
// → score → aggregate. A run that throws is recorded as a failed, capped run; a spend cap stops the whole eval, loudly.

import { BudgetExceeded, aggregate, blindForJudge, renderTable } from "./evalCore.mjs";

/** Parse the judge's reply: `{"score": 0..10, "reason": "..."}`. Anything else is an error, never a silent zero. */
export function parseJudge(text) {
  const m = /\{[\s\S]*\}/.exec(String(text ?? ""));
  if (!m) throw new Error(`the judge did not answer with JSON: ${String(text ?? "").slice(0, 120)}`);
  const d = JSON.parse(m[0]);
  const score = Number(d.score);
  if (!Number.isFinite(score) || score < 0 || score > 10) throw new Error(`the judge's score is not a number from 0 to 10: ${JSON.stringify(d.score)}`);
  return { score, reason: String(d.reason ?? "") };
}

/** How a finished run turns into a 0..1 score: objective checks first, the blind judge for what a check can't see. */
export function scoreRun(kind, objective, judge) {
  if (kind === "routing") return { score: objective.accuracy, passed: objective.accuracy >= 0.8 };
  if (kind === "coding") return { score: (objective.testsPass ? 0.7 : 0) + 0.3 * (judge.score / 10), passed: objective.testsPass === true };
  if (kind === "research") return { score: judge.score / 10, passed: judge.score >= 7 };
  throw new Error(`unknown task kind "${kind}"`);
}

/**
 * @param {{
 *   tasks: {id: string, kind: "routing"|"coding"|"research"}[],
 *   variants: string[], repeats: number, seed?: number,
 *   budget: ReturnType<import("./evalCore.mjs").createBudget>,
 *   estimate: (task) => number,
 *   run: (task, variant, run) => Promise<{artifact: string, usage: {usd: number, wallMs: number, complete: boolean}, objective: object}>,
 *   judge: (item: {id: string, taskId: string, artifact: string}, task: object) => Promise<{score: number, reason: string}>,
 *   log?: (line: string) => void,
 * }} o
 */
export async function runEval({ tasks, variants, repeats, seed = 1, budget, estimate, run, judge, log = () => {} }) {
  const raw = [];
  let stoppedBy = null;
  outer: for (let rep = 1; rep <= repeats; rep++) {
    for (const task of tasks) {
      for (const variant of variants) {
        try {
          budget.assertRoom(estimate(task));
        } catch (e) {
          if (!(e instanceof BudgetExceeded)) throw e;
          stoppedBy = e.message;
          log(`STOP: ${e.message}`);
          break outer;
        }
        let r;
        try {
          r = await run(task, variant, rep);
        } catch (e) {
          log(`run failed ${task.id}/${variant}/${rep}: ${e?.message ?? e}`);
          raw.push({ task, variant, run: rep, artifact: "", usage: { usd: 0, wallMs: 0, complete: false }, objective: { accuracy: 0, testsPass: false }, error: String(e?.message ?? e) });
          continue;
        }
        budget.add(r.usage.usd);
        raw.push({ task, variant, run: rep, ...r });
        log(`${task.id} ${variant} run ${rep}: $${r.usage.usd.toFixed(3)} (total $${budget.spent.toFixed(2)} of $${budget.cap})`);
      }
    }
  }
  // the judge sees the artifacts of the runs that finished, shuffled, with no variant, run number or cost
  const judged = raw.filter((x) => x.usage.complete && x.task.kind !== "routing" && !x.error);
  const { items, key } = blindForJudge(judged.map((x) => ({ taskId: x.task.id, variant: x.variant, run: x.run, artifact: x.artifact })), { seed, variants });
  const verdicts = new Map();
  for (const item of items) {
    const k = key.get(item.id);
    verdicts.set(`${k.taskId}/${k.variant}/${k.run}`, await judge(item, tasks.find((t) => t.id === item.taskId)));
  }
  const results = raw.map((x) => {
    const v = verdicts.get(`${x.task.id}/${x.variant}/${x.run}`) ?? { score: 0, reason: "not judged: the run did not finish" };
    const { score, passed } = x.usage.complete && !x.error ? scoreRun(x.task.kind, x.objective, v) : { score: 0, passed: false };
    return { taskId: x.task.id, kind: x.task.kind, variant: x.variant, run: x.run, usd: x.usage.usd, wallMs: x.usage.wallMs, score, passed, complete: x.usage.complete && !x.error, judge: v.reason, error: x.error };
  });
  const agg = aggregate(results);
  return { results, agg, table: renderTable(agg), spent: budget.spent, stoppedBy, leaks: [...key.values()].filter((k) => k.leak) };
}
