// Pure logic of the unhobbling eval (docs/audits/unhobbling-2026-12.md): a spend guard, cost read off opencode messages,
// blind-judge item preparation, aggregation with a noise floor, and the spend estimate. No I/O, no model calls.

/** Thrown before a run that would take the spend past the cap. Nothing is run on the far side of it. */
export class BudgetExceeded extends Error {
  constructor(spent, estimate, cap) {
    super(`spend cap reached: ${spent.toFixed(2)} spent + ${estimate.toFixed(2)} estimated for the next run > cap ${cap.toFixed(2)} USD`);
    this.name = "BudgetExceeded";
    this.spent = spent;
    this.cap = cap;
  }
}

/** Running total against a hard cap in USD. `assertRoom(estimate)` is called BEFORE each run, `add(actual)` after. */
export function createBudget(capUsd) {
  if (!Number.isFinite(capUsd) || capUsd <= 0) throw new Error("the spend cap must be a positive number of USD");
  let spent = 0;
  return {
    get spent() {
      return spent;
    },
    cap: capUsd,
    assertRoom(estimate = 0) {
      if (spent + estimate > capUsd) throw new BudgetExceeded(spent, estimate, capUsd);
    },
    add(actual) {
      if (!Number.isFinite(actual) || actual < 0) throw new Error(`a run's cost must be a non-negative number, got ${actual}`);
      spent += actual;
    },
  };
}

/**
 * Cost, tokens and wall time of one session, read from opencode's own message records (`{info:{role, cost, tokens, time}}`).
 * `complete` is false when the last assistant message never finished: the run is then "capped", not a result.
 */
export function readUsage(messages) {
  const out = { usd: 0, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, steps: 0, wallMs: 0, complete: false };
  let first = Infinity;
  let last = 0;
  let lastAssistant = null;
  for (const m of Array.isArray(messages) ? messages : []) {
    const i = m?.info;
    if (!i) continue;
    if (Number.isFinite(i.time?.created)) first = Math.min(first, i.time.created);
    if (i.role !== "assistant") continue;
    lastAssistant = i;
    out.steps += 1;
    out.usd += Number(i.cost) || 0;
    out.input += Number(i.tokens?.input) || 0;
    out.output += Number(i.tokens?.output) || 0;
    out.reasoning += Number(i.tokens?.reasoning) || 0;
    out.cacheRead += Number(i.tokens?.cache?.read) || 0;
    out.cacheWrite += Number(i.tokens?.cache?.write) || 0;
    if (Number.isFinite(i.time?.completed)) last = Math.max(last, i.time.completed);
  }
  out.complete = !!lastAssistant && Number.isFinite(lastAssistant.time?.completed);
  out.wallMs = Number.isFinite(first) && last > first ? last - first : 0;
  return out;
}

/** Deterministic PRNG (mulberry32) so a blinding order can be reproduced from its seed. */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffle(items, seed) {
  const a = [...items];
  const r = rng(seed);
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * Blind the judge's input. `runs`: `{taskId, variant, run, artifact}`. Returns `{items, key}`: `items` carry an opaque id,
 * the task id and the artifact ONLY (no variant, no run number, no cost), in shuffled order; `key` maps id → the run and is
 * never shown to the judge. The artifact text is also checked for the variant names so a leaked label is caught.
 */
export function blindForJudge(runs, { seed = 1, variants = ["baseline", "revised"] } = {}) {
  const key = new Map();
  const items = [];
  const order = shuffle(runs, seed);
  order.forEach((r, n) => {
    const id = `j${String(n + 1).padStart(3, "0")}`;
    let text = String(r.artifact ?? "");
    for (const v of variants) {
      const label = new RegExp(`\\b${v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "gi");
      if (label.test(text)) {
        r = { ...r, leak: v };
        text = text.replace(label, "[redacted]");
      }
    }
    key.set(id, { taskId: r.taskId, variant: r.variant, run: r.run, leak: r.leak });
    items.push({ id, taskId: r.taskId, artifact: text });
  });
  return { items, key };
}

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);

/**
 * `results`: `{taskId, kind, variant, run, usd, wallMs, score (0..1), passed (bool), complete (bool)}`.
 * Per kind and variant: runs, mean cost, mean wall time, mean score, pass rate and COST PER COMPLETED TASK (total cost / passes:
 * a cheaper variant that fails more is not cheaper). `noise` is the mean absolute gap between the two baseline runs of the
 * same task: a change smaller than that is reported as within noise (prompt-audit.md Step 7).
 */
export function aggregate(results) {
  const byKind = {};
  for (const r of results) ((byKind[r.kind] ??= {})[r.variant] ??= []).push(r);
  const baselineByTask = new Map();
  for (const r of results) if (r.variant === "baseline") (baselineByTask.get(r.taskId) ?? baselineByTask.set(r.taskId, []).get(r.taskId)).push(r);
  const gaps = (field) => {
    const g = [];
    for (const rs of baselineByTask.values()) if (rs.length >= 2) g.push(Math.abs(rs[0][field] - rs[1][field]));
    return mean(g);
  };
  const noise = { usd: gaps("usd"), score: gaps("score") };
  const rows = [];
  for (const [kind, variants] of Object.entries(byKind)) {
    for (const [variant, rs] of Object.entries(variants)) {
      const passes = rs.filter((r) => r.passed).length;
      const total = rs.reduce((a, r) => a + r.usd, 0);
      rows.push({
        kind,
        variant,
        runs: rs.length,
        retries: rs.reduce((a, r) => a + (r.retries ?? 0), 0),
        capped: rs.filter((r) => !r.complete).length,
        usd: mean(rs.map((r) => r.usd)),
        wallS: mean(rs.map((r) => r.wallMs)) / 1000,
        score: mean(rs.map((r) => r.score)),
        passRate: passes / rs.length,
        usdPerPass: passes > 0 ? total / passes : Infinity,
      });
    }
  }
  return { rows, noise };
}

const pct = (a, b) => (Number.isFinite(a) && Number.isFinite(b) && b !== 0 ? `${a - b >= 0 ? "+" : ""}${(((a - b) / b) * 100).toFixed(0)}%` : "n/a");

/** The results table as Markdown, one line per kind with baseline, revised and the change, flagged when inside the noise. */
export function renderTable({ rows, noise }) {
  const kinds = [...new Set(rows.map((r) => r.kind))];
  const lines = [
    "| kind | runs/variant | retries base → rev | cost/run base → rev | wall s base → rev | score base → rev | pass base → rev | $/pass base → rev | verdict |",
    "|---|---|---|---|---|---|---|---|---|",
  ];
  for (const kind of kinds) {
    const b = rows.find((r) => r.kind === kind && r.variant === "baseline");
    const v = rows.find((r) => r.kind === kind && r.variant !== "baseline");
    if (!b || !v) continue;
    const dUsd = v.usd - b.usd;
    const dScore = v.score - b.score;
    const inNoise = Number.isFinite(noise.usd) && Math.abs(dUsd) <= noise.usd && Number.isFinite(noise.score) && Math.abs(dScore) <= noise.score;
    const verdict = b.capped || v.capped ? "capped runs: not a measurement" : inNoise ? "within noise" : dScore < -0.05 ? "quality regressed" : dUsd < 0 ? "cheaper" : "costlier";
    const f = (x, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : "inf");
    lines.push(
      `| ${kind} | ${b.runs}/${v.runs} | ${b.retries} → ${v.retries} | $${f(b.usd)} → $${f(v.usd)} (${pct(v.usd, b.usd)}) | ${f(b.wallS, 0)} → ${f(v.wallS, 0)} (${pct(v.wallS, b.wallS)}) | ${f(b.score)} → ${f(v.score)} | ${f(b.passRate)} → ${f(v.passRate)} | $${f(b.usdPerPass)} → $${f(v.usdPerPass)} | ${verdict} |`,
    );
  }
  lines.push("", `Noise floor (mean gap between the two baseline runs of one task): $${Number.isFinite(noise.usd) ? noise.usd.toFixed(2) : "n/a"} per run, score ${Number.isFinite(noise.score) ? noise.score.toFixed(2) : "n/a"}.`);
  return lines.join("\n");
}

/**
 * Spend estimate in USD before anything runs. `plan`: `{kind, runs}[]` (runs = tasks × variants × repeats); `perRun`:
 * `{kind: {low, mid, high}}`. The judge is one call per run.
 */
export function estimateSpend(plan, perRun, judgePerCall) {
  const sum = { low: 0, mid: 0, high: 0 };
  for (const { kind, runs } of plan) {
    const p = perRun[kind];
    if (!p) throw new Error(`no per-run cost assumption for kind "${kind}"`);
    for (const k of ["low", "mid", "high"]) sum[k] += runs * (p[k] + judgePerCall[k]);
  }
  return sum;
}
