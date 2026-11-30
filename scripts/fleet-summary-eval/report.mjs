#!/usr/bin/env node
// The verdict of an evaluation run (docs/superpowers/specs/2026-11-30-project-summary-relevance.md §9). promptfoo runs the scenarios and records every run;
// its own pass / fail is per run and stricter than the thresholds, so the verdict is computed here from the recorded runs:
//   - the judge must be reliable: it graded all hand-written samples right in every one of ≥ 3 calibration passes — otherwise "judge unreliable" and the run fails;
//   - every code check (parses, limits, no mechanics, a phrase per running task) passes in every run;
//   - per scenario, each "must lead" check passes in ≥ 80% of the runs (4 of 5) and each "must not" check in all of them;
//   - overall, ≥ 90% of all judge checks pass.
// A run that produced nothing (the model call failed, the answer was not usable) counts as failing every check of its scenario.
//
//   node scripts/fleet-summary-eval/report.mjs <results.json> [--expect-baseline]
//
// `--expect-baseline` is for a run with SUMMARY_EVAL_PROMPT=legacy: it passes when the OLD prompt fails at least 3 of S1–S4 (the proof that the
// evaluation sees the bug), and still needs a reliable judge. Exit code 0 = passed, 1 = failed, 2 = unreadable input.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { SCENARIOS } from "./scenarios.mjs";

export const LEAD_SHARE = 0.8;
export const OVERALL_SHARE = 0.9;
export const MIN_CALIBRATION_PASSES = 3;

/** The recorded runs of a promptfoo `-o` JSON file: `{scenario, output|null, error}` each (the output is the provider's JSON, parsed). */
export function runsOf(data) {
  const rows = Array.isArray(data?.results?.results) ? data.results.results : Array.isArray(data?.results) ? data.results : [];
  return rows.map((r) => {
    const scenario = String(r?.vars?.scenario ?? r?.testCase?.vars?.scenario ?? "");
    let output = r?.response?.output ?? null;
    if (typeof output === "string") {
      try {
        output = JSON.parse(output);
      } catch {
        output = null;
      }
    }
    return { scenario, output: output && typeof output === "object" ? output : null, error: r?.error ?? r?.response?.error ?? null };
  });
}

const percent = (n, d) => (d === 0 ? 0 : Math.round((100 * n) / d));

/**
 * @param {Array<{scenario: string, output: object|null, error?: string|null}>} runs
 * @param {{scenarios?: object[]}} [opts]
 */
export function evaluateRuns(runs, { scenarios = SCENARIOS } = {}) {
  const calibrationRuns = runs.filter((r) => r.scenario === "calibrate");
  const cal = calibrationRuns.map((r) => r.output?.calibration).filter(Boolean);
  const passesRun = cal.reduce((n, c) => Math.max(n, c.passes ?? 0), 0);
  const calibration = {
    runs: calibrationRuns.length,
    passes: passesRun,
    reliable: cal.length > 0 && cal.length === calibrationRuns.length && cal.every((c) => c.reliable === true && (c.passes ?? 0) >= MIN_CALIBRATION_PASSES),
    wrong: cal.flatMap((c) => (c.passResults ?? []).flatMap((p) => p.wrong ?? [])).slice(0, 12),
    errors: calibrationRuns.filter((r) => !r.output?.calibration).map((r) => String(r.error ?? "no answer")).slice(0, 2),
  };
  let judgeTotal = 0;
  let judgeGood = 0;
  const perScenario = scenarios.map((s) => {
    const mine = runs.filter((r) => r.scenario === s.id);
    const n = mine.length;
    const codeIds = ["parses", "limits", "no-mechanics", "phrases"];
    const code = codeIds.map((id) => ({ id, failures: mine.filter((r) => !r.output || !(r.output.codeChecks ?? []).find((c) => c.id === id)?.ok).length }));
    const checks = s.checks.map((c) => {
      const passed = mine.filter((r) => (r.output?.judge ?? []).find((j) => j.id === c.id)?.good === true).length;
      judgeTotal += n;
      judgeGood += passed;
      const need = c.kind === "lead" ? Math.ceil(LEAD_SHARE * n) : n;
      return { id: c.id, kind: c.kind, passed, runs: n, need, ok: n > 0 && passed >= need };
    });
    const codeOk = n > 0 && code.every((c) => c.failures === 0);
    const errors = mine.filter((r) => !r.output || r.output.error).map((r) => r.error ?? r.output?.error ?? "no answer");
    return { id: s.id, name: s.name, runs: n, code, checks, codeOk, errors: errors.slice(0, 3), ok: codeOk && checks.every((c) => c.ok) };
  });
  const overall = { good: judgeGood, total: judgeTotal, share: judgeTotal === 0 ? 0 : judgeGood / judgeTotal };
  const failedIds = perScenario.filter((p) => !p.ok).map((p) => p.id);
  const baselineFailures = ["S1", "S2", "S3", "S4"].filter((id) => failedIds.includes(id));
  return {
    calibration,
    perScenario,
    overall,
    modes: [...new Set(runs.map((r) => r.output?.mode).filter(Boolean))],
    models: runs.find((r) => r.output?.models)?.output.models ?? null,
    passed: calibration.reliable && failedIds.length === 0 && overall.share >= OVERALL_SHARE,
    baseline: { failures: baselineFailures, passed: calibration.reliable && baselineFailures.length >= 3 },
  };
}

export function formatReport(r, { expectBaseline = false } = {}) {
  const lines = [];
  lines.push(`Fleet project-summary evaluation (${r.modes.join(", ") || "no runs"})${r.models ? ` — writer ${r.models.writer}, judge ${r.models.judge}` : ""}`);
  lines.push(r.calibration.reliable ? `Judge: reliable (${r.calibration.passes} calibration passes, every sample graded right)` : `JUDGE UNRELIABLE: ${r.calibration.runs === 0 ? "no calibration run was recorded" : r.calibration.errors.length > 0 ? `the calibration did not run (${r.calibration.errors.join(" | ")})` : `${r.calibration.passes} pass(es); wrong answers: ${JSON.stringify(r.calibration.wrong)}`} — this result does not count`);
  for (const p of r.perScenario) {
    const bad = [...p.code.filter((c) => c.failures > 0).map((c) => `code:${c.id} failed in ${c.failures}/${p.runs} runs`), ...p.checks.filter((c) => !c.ok).map((c) => `${c.id} (${c.kind}) ${c.passed}/${c.runs}, needs ${c.need}`)];
    lines.push(`${p.ok ? "PASS" : "FAIL"} ${p.id} ${p.name}${p.runs === 0 ? " — NO RUNS" : ""}${bad.length ? `\n     ${bad.join("\n     ")}` : ""}${p.errors.length ? `\n     errors: ${p.errors.join(" | ")}` : ""}`);
  }
  lines.push(`Judge checks passed: ${r.overall.good}/${r.overall.total} (${percent(r.overall.good, r.overall.total)}%, needs ${OVERALL_SHARE * 100}%)`);
  if (expectBaseline) lines.push(`Baseline: the old prompt fails ${r.baseline.failures.length} of S1–S4 (${r.baseline.failures.join(", ") || "none"}); it must fail at least 3 → ${r.baseline.passed ? "OK" : "NOT ENOUGH"}`);
  else lines.push(`Verdict: ${r.passed ? "PASSED" : "FAILED"}`);
  return lines.join("\n");
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const file = process.argv[2];
  if (!file || file.startsWith("--")) {
    console.error("usage: node scripts/fleet-summary-eval/report.mjs <results.json> [--expect-baseline]");
    process.exit(2);
  }
  let data;
  try {
    data = JSON.parse(readFileSync(file, "utf-8"));
  } catch (e) {
    console.error(`couldn't read ${file}: ${e?.message ?? e}`);
    process.exit(2);
  }
  const expectBaseline = process.argv.includes("--expect-baseline");
  const report = evaluateRuns(runsOf(data));
  console.log(formatReport(report, { expectBaseline }));
  process.exit((expectBaseline ? report.baseline.passed : report.passed) ? 0 : 1);
}
