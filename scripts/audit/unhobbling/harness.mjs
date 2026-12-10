// The eval loop, with every model-touching step injected so it can be tested with fakes (harness.test.mjs) and run for real
// by eval.mjs. Order of events: plan → (for each task × variant × repeat: budget check → run → add actual cost) → blind judge
// → score → aggregate. A run that throws is recorded as a failed, capped run; a spend cap stops the whole eval, loudly.

import { BudgetExceeded, aggregate, blindForJudge, renderTable } from "./evalCore.mjs";
import { setTimeout as delay } from "node:timers/promises";

const statuses = new Set([408, 429, 502, 503, 504, 529]);
const network = /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|socket hang up)\b/i;
const STARTUP_FAILURE_LIMIT = 3;

function failureMessage(error) {
  const message = String(error?.message ?? error);
  const wrapped = /^opencode \w+ \d+: (\{[\s\S]*\})$/.exec(message);
  if (!wrapped) return message;
  try {
    const body = JSON.parse(wrapped[1]);
    return typeof body?.message === "string" && body.message ? body.message : message;
  } catch {
    return message; // not an OpenCode JSON error envelope
  }
}

function isTransportError(error) {
  // OpenCode's sessionGenerate can report upstream validation refusals as 503.
  if (/\bExtra inputs are not permitted\b/i.test(failureMessage(error))) return false;
  return Boolean(error && (statuses.has(Number(error.status ?? error.statusCode)) ||
    network.test(`${error.code} ${error.message}`) ||
    /\b(?:opencode \w+|HTTP) (?:408|429|502|503|504|529)\b/i.test(error.message) ||
    (error.cause && error.cause !== error && isTransportError(error.cause))));
}

async function attemptRun({ run, estimate, budget, sleep, log, label }) {
  let usd = 0;
  let retries = 0;
  let attemptError;
  for (;;) {
    budget.assertRoom(estimate);
    try {
      const r = await run();
      budget.add(r.usage.usd);
      return { ...r, usage: { ...r.usage, usd: usd + r.usage.usd }, retries };
    } catch (e) {
      if (e instanceof BudgetExceeded) throw e;
      const cost = e?.usd ?? 0;
      budget.add(cost);
      usd += cost;
      attemptError = String(e?.message ?? e);
      log(`attempt ${retries + 1} failed ${label}: ${attemptError}`);
      const transient = isTransportError(e);
      if (retries === 2 || !transient) return { usage: { usd, complete: false }, retries, error: attemptError, permanentFailure: transient ? null : failureMessage(e) };
      await sleep(1000 * (retries + 1));
      // Check admission before counting a retry; an unaffordable attempt never ran.
      try {
        budget.assertRoom(estimate);
      } catch (stop) {
        if (!(stop instanceof BudgetExceeded)) throw stop;
        return { usage: { usd, complete: false }, retries, error: attemptError, stoppedBy: stop.message };
      }
      retries++;
    }
  }
}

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
  if (kind === "recall") return { score: (objective.checksPass ? 0.7 : 0) + 0.3 * (judge.score / 10), passed: objective.checksPass === true };
  if (kind === "research") return { score: judge.score / 10, passed: judge.score >= 7 };
  throw new Error(`unknown task kind "${kind}"`);
}

/**
 * The task half of the eval: every task × variant × repeat, each run budget-checked first. Returns serialisable run records
 * (`{taskId, kind, variant, run, artifact, usage, objective, retries, error?, permanentFailure?}`) so the judge can run elsewhere.
 * @param {{
 *   tasks: {id: string, kind: "routing"|"coding"|"research"}[],
 *   variants: string[], repeats: number,
 *   budget: ReturnType<import("./evalCore.mjs").createBudget>,
 *   estimate: (task) => number,
 *   run: (task, variant, run) => Promise<{artifact: string, usage: {usd: number, wallMs: number, complete: boolean}, objective: object}>,
 *   log?: (line: string) => void,
 * }} o
 */
export async function runTasks({ tasks, variants, repeats, budget, estimate, run, log = () => {}, sleep = delay, now = Date.now }) {
  const raw = [];
  let stoppedBy = null;
  outer: for (let rep = 1; rep <= repeats; rep++) {
    for (const task of tasks) {
      for (const variant of variants) {
        const label = `${task.id}/${variant}/${rep}`;
        const started = now();
        try {
          const r = await attemptRun({ run: () => run(task, variant, rep), estimate: estimate(task), budget, sleep, log, label });
          raw.push({ taskId: task.id, kind: task.kind, variant, run: rep, ...r, usage: { ...r.usage, wallMs: now() - started } });
          log(`${label}: $${r.usage.usd.toFixed(3)}, ${r.retries} retries (total $${budget.spent.toFixed(2)} of $${budget.cap})`);
          if (r.stoppedBy) {
            stoppedBy = r.stoppedBy;
            log(`STOP: ${stoppedBy}`);
            break outer;
          }
          if (raw.length === STARTUP_FAILURE_LIMIT && r.permanentFailure && raw.every((x) => x.permanentFailure === r.permanentFailure)) {
            stoppedBy = `first ${STARTUP_FAILURE_LIMIT} runs failed with the same non-transient error: ${r.permanentFailure}`;
            log(`STOP: ${stoppedBy}`);
            break outer;
          }
        } catch (e) {
          if (!(e instanceof BudgetExceeded)) throw e;
          stoppedBy = e.message;
          log(`STOP: ${e.message}`);
          break outer;
        }
      }
    }
  }
  return { raw, stoppedBy };
}

const JUDGE_ATTEMPTS = 3;

/** One judge call with up to three attempts: a dropped connection or an unusable (non-JSON, out-of-range) verdict is asked again. */
export async function judgeWithRetries({ judge, item, task, sleep, log }) {
  let usd = 0;
  for (let attempt = 1; ; attempt++) {
    try {
      const v = await judge(item, task);
      return { ...v, usd: usd + (v.usd ?? 0), retries: attempt - 1 };
    } catch (e) {
      usd += e?.usd ?? 0;
      const retryable = isTransportError(e) || /^the judge/.test(String(e?.message));
      if (!retryable || attempt === JUDGE_ATTEMPTS) throw Object.assign(e, { usd, retries: attempt - 1 });
      log(`judge attempt ${attempt} failed ${item.id}: ${e.message}`);
      await sleep(1000 * attempt);
    }
  }
}

/**
 * The judge half: blind the finished coding and research runs (opaque ids, variant words masked, shuffled), score them with ONE
 * judge, then aggregate. `runs` are the records `runTasks` returns. A run the judge could not score stays in the table as
 * incomplete, and `judgeFailures` counts them so the caller can decide the judge is unfit.
 */
export async function judgeRuns({ runs, tasks, variants, seed = 1, judge, budget, log = () => {}, sleep = delay }) {
  const judged = runs.filter((x) => x.usage.complete && x.kind !== "routing" && !x.error);
  const { items, key } = blindForJudge(judged.map((x) => ({ taskId: x.taskId, variant: x.variant, run: x.run, artifact: x.artifact })), { seed, variants });
  const verdicts = new Map();
  const missingJudgments = new Map();
  for (const item of items) {
    const k = key.get(item.id);
    const ref = `${k.taskId}/${k.variant}/${k.run}`;
    try {
      const v = await judgeWithRetries({ judge, item, task: tasks.find((t) => t.id === item.taskId), sleep, log });
      budget?.add(v.usd ?? 0);
      verdicts.set(ref, v);
    } catch (e) {
      budget?.add(e.usd ?? 0);
      missingJudgments.set(ref, e.message);
      log(`judge failed ${item.id}: ${e.message}`);
    }
  }
  const results = runs.map((x) => {
    const ref = `${x.taskId}/${x.variant}/${x.run}`;
    const error = x.error ?? missingJudgments.get(ref);
    const complete = x.usage.complete && !error;
    const v = verdicts.get(ref);
    const { score, passed } = complete ? scoreRun(x.kind, x.objective, v) : { score: 0, passed: false };
    return { taskId: x.taskId, kind: x.kind, variant: x.variant, run: x.run, usd: x.usage.usd, wallMs: x.usage.wallMs, score, passed, complete, retries: x.retries, judge: v?.reason, judgeRetries: v?.retries, error };
  });
  const agg = aggregate(results);
  return { results, agg, table: renderTable(agg), judged: items.length, judgeFailures: missingJudgments.size, leaks: [...key.values()].filter((k) => k.leak) };
}

/** Both halves in one process: tasks, then the blind judge. */
export async function runEval({ tasks, variants, repeats, seed = 1, budget, estimate, run, judge, log = () => {}, sleep = delay, now = Date.now }) {
  const { raw, stoppedBy } = await runTasks({ tasks, variants, repeats, budget, estimate, run, log, sleep, now });
  const out = await judgeRuns({ runs: raw, tasks, variants, seed, judge, budget, log, sleep });
  return { ...out, spent: budget.spent, stoppedBy };
}
