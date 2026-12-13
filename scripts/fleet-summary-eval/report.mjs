#!/usr/bin/env node
// The verdict of an evaluation run (docs/superpowers/specs/2026-11-30-project-summary-relevance.md §9). promptfoo runs the scenarios and records every run;
// its own pass / fail is per run and stricter than the thresholds, so the verdict is computed here from the recorded runs:
//   - the judge must be reliable: it graded all hand-written samples right in every one of ≥ 3 calibration passes — otherwise "judge unreliable" and the run fails;
//   - every code check (parses, limits, no mechanics, a phrase per running task) passes in every run;
//   - per scenario, each "must lead" check passes in ≥ 80% of the runs (4 of 5) and each "must not" check in all of them;
//   - overall, ≥ 90% of all judge checks pass.
// A run whose MODEL CALL failed (after its retries) is ERRORED: it is not a wrong answer. It is left out of every count, and with any errored run — or an
// errored calibration — the report refuses a verdict ("INCOMPLETE — N runs errored", exit 3). A model that answers badly (not JSON, a file name in the
// title) is a failed run, as before.
//
//   node scripts/fleet-summary-eval/report.mjs <results.json> [--expect-baseline]
//   node scripts/fleet-summary-eval/report.mjs <candidate results.json> --compare <main results.json>   (case by case, main vs candidate; an unavailable result is N/A, never a guess)
//
// `--expect-baseline` is for a run with SUMMARY_EVAL_PROMPT=main (current main's prompt, read from git): it passes when that prompt fails at least 3 of S1–S4 (the proof that the
// evaluation sees the bug), and needs a reliable judge and no errored runs (otherwise the line says which, never "not enough"). Exit code 0 = passed, 1 = failed / judge unreliable, 2 = unreadable input, 3 = incomplete (errored runs).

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
const plural = (n, one) => `${n} ${n === 1 ? one : `${one}s`}`;
/** A run that produced no verdict material: its model call failed after the retries (the provider returned an error, so there is no output) or says so itself. */
const isErrored = (r) => !r.output || r.output.errored === true || (r.output.answer == null && /^the model call failed/.test(String(r.output.error ?? ""))); // the last clause reads files written before errored runs existed

/**
 * @param {Array<{scenario: string, output: object|null, error?: string|null}>} runs
 * @param {{scenarios?: object[]}} [opts]
 * @returns the per-scenario numbers (over the runs that COMPLETED only), `erroredRuns`, and `status`: "passed" | "failed" | "judge-unreliable" | "incomplete".
 *   Errored runs are never counted as wrong answers; with any of them (or no calibration at all) the report refuses a verdict (status "incomplete").
 */
export function evaluateRuns(runs, { scenarios = SCENARIOS } = {}) {
  const calibrationRuns = runs.filter((r) => r.scenario === "calibrate");
  const calErrored = calibrationRuns.filter((r) => isErrored(r) || !r.output.calibration || r.output.calibration.incomplete === true || (r.output.calibration.passResults ?? []).some((p) => (p.errored ?? 0) > 0 || (p.wrong ?? []).some((w) => w.got === null)));
  const cal = calibrationRuns.filter((r) => !isErrored(r) && r.output.calibration).map((r) => r.output.calibration);
  const passesRun = cal.reduce((n, c) => Math.max(n, c.passes ?? 0), 0);
  const calibration = {
    runs: calibrationRuns.length,
    passes: passesRun,
    errored: calErrored.length,
    // reliable only when the calibration really ran, graded every sample right in ≥ 3 passes, and nothing in it errored
    reliable: cal.length > 0 && calErrored.length === 0 && cal.every((c) => c.reliable === true && !c.incomplete && (c.passes ?? 0) >= MIN_CALIBRATION_PASSES),
    // an answer of `null` is a judge call that gave nothing (older files record it as "wrong"): it is an error, not a wrong grade
    wrong: cal.flatMap((c) => (c.passResults ?? []).flatMap((p) => p.wrong ?? [])).filter((w) => w.got !== null).slice(0, 12),
    ungraded: cal.reduce((n, c) => n + (c.passResults ?? []).reduce((m, p) => m + (p.errored ?? 0) + (p.wrong ?? []).filter((w) => w.got === null).length, 0), 0),
    errors: calErrored.map((r) => String(r.output?.calibration ? "some judge calls returned nothing" : (r.output?.error ?? r.error ?? "no answer"))).filter((v, i, a) => a.indexOf(v) === i).slice(0, 2),
  };
  let judgeTotal = 0;
  let judgeGood = 0;
  let erroredRuns = 0;
  const perScenario = scenarios.map((s) => {
    const all = runs.filter((r) => r.scenario === s.id);
    const mine = all.filter((r) => !isErrored(r));
    const errored = all.length - mine.length;
    erroredRuns += errored;
    const n = mine.length;
    const codeIds = ["parses", "limits", "no-mechanics", "phrases"];
    const code = codeIds.map((id) => ({ id, failures: mine.filter((r) => !(r.output.codeChecks ?? []).find((c) => c.id === id)?.ok).length }));
    const checks = s.checks.map((c) => {
      const passed = mine.filter((r) => (r.output.judge ?? []).find((j) => j.id === c.id)?.good === true).length;
      judgeTotal += n;
      judgeGood += passed;
      const need = c.kind === "lead" ? Math.ceil(LEAD_SHARE * n) : n;
      return { id: c.id, kind: c.kind, passed, runs: n, need, ok: n > 0 && passed >= need };
    });
    const codeOk = n > 0 && code.every((c) => c.failures === 0);
    const errors = mine.filter((r) => r.output.error).map((r) => r.output.error);
    const erroredWhy = all.filter(isErrored).map((r) => String(r.output?.error ?? r.error ?? "no answer"))[0] ?? null;
    return { id: s.id, name: s.name, runs: n, errored, erroredWhy, total: all.length, code, checks, codeOk, errors: errors.slice(0, 3), ok: codeOk && checks.every((c) => c.ok) };
  });
  const overall = { good: judgeGood, total: judgeTotal, share: judgeTotal === 0 ? 0 : judgeGood / judgeTotal };
  const failedIds = perScenario.filter((p) => !p.ok).map((p) => p.id);
  const baselineFailures = ["S1", "S2", "S3", "S4"].filter((id) => failedIds.includes(id));
  const incompleteWhy = [erroredRuns > 0 ? `${plural(erroredRuns, "run")} errored` : "", calibration.errored > 0 ? `the judge calibration errored (${calibration.errors.join(" | ")})` : "", calibration.runs === 0 ? "no calibration run was recorded" : ""].filter(Boolean);
  const incomplete = incompleteWhy.length > 0;
  const status = incomplete ? "incomplete" : !calibration.reliable ? "judge-unreliable" : failedIds.length === 0 && overall.share >= OVERALL_SHARE ? "passed" : "failed";
  const baselineStatus = incomplete ? "incomplete" : !calibration.reliable ? "judge-unreliable" : baselineFailures.length >= 3 ? "ok" : "not-enough";
  return {
    calibration,
    perScenario,
    overall,
    erroredRuns,
    incompleteWhy,
    modes: [...new Set(runs.map((r) => r.output?.mode).filter(Boolean))],
    models: runs.find((r) => r.output?.models)?.output.models ?? null,
    status,
    passed: status === "passed",
    baseline: { failures: baselineFailures, status: baselineStatus, passed: baselineStatus === "ok" },
  };
}

export function formatReport(r, { expectBaseline = false } = {}) {
  const lines = [];
  lines.push(`Fleet project-summary evaluation (${r.modes.join(", ") || "no runs"})${r.models ? ` — writer ${r.models.writer}, judge ${r.models.judge}` : ""}`);
  const c = r.calibration;
  if (c.reliable) lines.push(`Judge: reliable (${c.passes} calibration passes, every sample graded right)`);
  else if (c.runs === 0) lines.push("Judge: no calibration run was recorded — this result does not count");
  else if (c.errored > 0) lines.push(`Judge: the calibration errored (${c.errors.join(" | ")}) — it could not be asked, so the judge is neither trusted nor condemned; this result does not count`);
  else lines.push(`JUDGE UNRELIABLE: ${c.passes} pass(es); wrong answers: ${JSON.stringify(c.wrong)} — this result does not count`);
  for (const p of r.perScenario) {
    const bad = [
      ...(p.errored > 0 ? [`${p.errored} of ${p.total} runs errored (${p.erroredWhy}) — left out of the counts`] : []),
      ...p.code.filter((x) => x.failures > 0).map((x) => `code:${x.id} failed in ${x.failures}/${p.runs} runs`),
      ...p.checks.filter((x) => !x.ok && p.runs > 0).map((x) => `${x.id} (${x.kind}) ${x.passed}/${x.runs}, needs ${x.need}`),
    ];
    const label = p.errored > 0 ? "INCOMPLETE" : p.ok ? "PASS" : "FAIL";
    lines.push(`${label} ${p.id} ${p.name}${p.total === 0 ? " — NO RUNS" : ""}${bad.length ? `\n     ${bad.join("\n     ")}` : ""}${p.errors.length ? `\n     errors: ${p.errors.join(" | ")}` : ""}`);
  }
  lines.push(`Judge checks passed: ${r.overall.good}/${r.overall.total} (${percent(r.overall.good, r.overall.total)}%, needs ${OVERALL_SHARE * 100}%) — over the runs that completed`);
  if (expectBaseline) {
    const b = r.baseline;
    const base = `the baseline (main) prompt fails ${b.failures.length} of S1–S4 (${b.failures.join(", ") || "none"})`;
    if (b.status === "incomplete") lines.push(`Baseline: incomplete — ${r.incompleteWhy.join("; ")}; no baseline verdict`);
    else if (b.status === "judge-unreliable") lines.push(`Baseline: ${base}; but the judge is unreliable, so this does not count`);
    else lines.push(`Baseline: ${base}; it must fail at least 3 → ${b.status === "ok" ? "OK" : "NOT ENOUGH"}`);
  } else if (r.status === "incomplete") lines.push(`Verdict: INCOMPLETE — ${r.incompleteWhy.join("; ")}. No verdict is given: errored runs are not wrong answers. Run it again (after the box is healthy).`);
  else if (r.status === "judge-unreliable") lines.push("Verdict: JUDGE UNRELIABLE — the result does not count");
  else lines.push(`Verdict: ${r.passed ? "PASSED" : "FAILED"}`);
  return lines.join("\n");
}

const cellOf = (p) => {
  if (!p || p.total === 0) return { status: "N/A", why: "no runs" };
  if (p.runs === 0) return { status: "N/A", why: `${p.errored} of ${p.total} runs errored` };
  const checks = p.checks.map((c) => `${c.id.split(".")[1]} ${c.passed}/${c.runs}`).join(" · ");
  return { status: p.ok ? "PASS" : "FAIL", why: `${checks}${p.codeOk ? "" : " · code checks failed"}${p.errored > 0 ? ` · ${p.errored} errored run(s) left out` : ""}` };
};

/**
 * Main against the candidate, scenario by scenario (both from `evaluateRuns`). A cell is PASS / FAIL over the runs that completed, or N/A (no runs, or
 * every run errored) — never a guess. `change` says what moved: improved (FAIL → PASS), regressed (PASS → FAIL), same, or n/a when either side is N/A.
 */
export function compareReports(candidate, main, { scenarios = SCENARIOS } = {}) {
  const by = (r) => new Map(r.perScenario.map((p) => [p.id, p]));
  const c = by(candidate);
  const m = by(main);
  return scenarios.map((s) => {
    const mainCell = cellOf(m.get(s.id));
    const candCell = cellOf(c.get(s.id));
    const change = mainCell.status === "N/A" || candCell.status === "N/A" ? "n/a" : mainCell.status === candCell.status ? "same" : candCell.status === "PASS" ? "improved" : "regressed";
    return { id: s.id, name: s.name, main: mainCell, candidate: candCell, change };
  });
}

export function formatComparison(rows, { candidate, main }) {
  const lines = [`Main vs candidate, case by case (${main.models ? `main writer ${main.models.writer}` : "main: no models recorded"}; ${candidate.models ? `candidate writer ${candidate.models.writer}` : "candidate: no models recorded"})`];
  for (const r of rows) {
    lines.push(`${r.id} ${r.name}\n     main      ${r.main.status}${r.main.why ? ` — ${r.main.why}` : ""}\n     candidate ${r.candidate.status}${r.candidate.why ? ` — ${r.candidate.why}` : ""}\n     → ${r.change}`);
  }
  const n = (k) => rows.filter((r) => r.change === k).length;
  lines.push(`Summary: ${n("improved")} improved, ${n("same")} same, ${n("regressed")} regressed, ${n("n/a")} not comparable (N/A)`);
  return lines.join("\n");
}

/** 0 passed (or the baseline is proven), 1 failed / judge unreliable / baseline not enough, 3 incomplete (errored runs: no verdict). */
export function exitCodeOf(report, { expectBaseline = false } = {}) {
  if (report.status === "incomplete") return 3;
  return (expectBaseline ? report.baseline.passed : report.passed) ? 0 : 1;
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
  const at = process.argv.indexOf("--compare");
  if (at !== -1) {
    let mainReport;
    try {
      mainReport = evaluateRuns(runsOf(JSON.parse(readFileSync(process.argv[at + 1] ?? "", "utf-8"))));
    } catch (e) {
      console.error(`couldn't read the main results (${process.argv[at + 1] ?? "no file given"}): ${e?.message ?? e}`);
      process.exit(2);
    }
    console.log(`\n${formatComparison(compareReports(report, mainReport), { candidate: report, main: mainReport })}`);
  }
  process.exit(exitCodeOf(report, { expectBaseline }));
}
