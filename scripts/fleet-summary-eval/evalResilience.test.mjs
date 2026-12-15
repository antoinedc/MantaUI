// The evaluation kit must not score a failed model call as a wrong answer (lead's run of 2026-11-30: 39 of 85 baseline writer runs and 59 of 85 new-prompt runs
// were 503s from a restarting server, and were counted as failures). Retry with backoff, errored runs set apart, an "incomplete" verdict, gentle pacing,
// the baseline line, and the four hand-written samples that made the judge look unreliable. Models and clocks are always fakes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { SCENARIOS, scenarioById } from "./scenarios.mjs";
import { summarize } from "./summarize.mjs";
import { calibrate, expectedAnswers, judgeCheck } from "./judge.mjs";
import { createPacer, isSeatOutage, retrying, ModelCallError } from "./retry.mjs";
import { createFleetSummaryProvider } from "./provider.mjs";
import { evaluateRuns, formatReport, runsOf } from "./report.mjs";

const SEAT = Object.assign(new Error('opencode sessionGenerate 503: {"_tag":"ServiceUnavailableError","message":"Manta could not reach its seat service to pick a Claude seat for this conversation; retrying."}'), { status: 503 });
const GOOD = JSON.stringify({ title: "Audio check running", summary: "It started ten minutes ago.", details: ["Audio check is running.", "Speaker names are done.", "Nothing is waiting."], phrases: { T1: "Checking the audio" } });
const fakeSleep = () => {
  const waits = [];
  return { waits, sleep: async (ms) => void waits.push(ms) };
};

// ---- retry ----
test("retrying: a call that fails then succeeds is retried with growing waits and returns the answer; nothing is waited on success", async () => {
  const { waits, sleep } = fakeSleep();
  let n = 0;
  const call = retrying(async () => (++n < 3 ? Promise.reject(new Error("socket hang up")) : "ok"), { sleep });
  assert.equal(await call("p"), "ok");
  assert.equal(n, 3);
  assert.equal(waits.length, 2);
  assert.ok(waits[1] > waits[0]);
  const { waits: none, sleep: s2 } = fakeSleep();
  assert.equal(await retrying(async () => "fine", { sleep: s2 })("p"), "fine");
  assert.deepEqual(none, []);
});

test("retrying: an ordinary failure gives up after 5 tries over about two minutes, with the last reason and the number of tries", async () => {
  const { waits, sleep } = fakeSleep();
  let n = 0;
  const call = retrying(async () => (n++, Promise.reject(Object.assign(new Error("opencode generate 502: bad gateway"), { status: 502 }))), { sleep });
  await assert.rejects(call("p"), (e) => e instanceof ModelCallError && e.attempts === 5 && /502/.test(e.message));
  assert.equal(n, 5);
  const total = waits.reduce((a, b) => a + b, 0);
  assert.ok(total >= 90_000 && total <= 150_000, `about two minutes: ${total}`);
});

test("retrying: the seat-service 503 is waited on longer (more tries, over about five minutes)", async () => {
  assert.equal(isSeatOutage(SEAT), true);
  assert.equal(isSeatOutage(new Error("opencode generate 503: overloaded")), false);
  const { waits, sleep } = fakeSleep();
  let n = 0;
  const call = retrying(async () => (n++, Promise.reject(SEAT)), { sleep });
  await assert.rejects(call("p"), (e) => e instanceof ModelCallError && e.attempts >= 8 && /seat service/.test(e.message));
  assert.ok(n >= 8);
  const total = waits.reduce((a, b) => a + b, 0);
  assert.ok(total >= 240_000 && total <= 420_000, `about five minutes: ${total}`);
});

test("retrying: a seat outage that clears is ridden out; a refusal that can never succeed (400 / 404 / 422) is not retried", async () => {
  const { waits, sleep } = fakeSleep();
  let n = 0;
  assert.equal(await retrying(async () => (++n < 5 ? Promise.reject(SEAT) : "back"), { sleep })("p"), "back");
  assert.equal(n, 5);
  for (const status of [400, 404, 422]) {
    let tries = 0;
    await assert.rejects(retrying(async () => (tries++, Promise.reject(Object.assign(new Error("no model given"), { status }))), { sleep })("p"), (e) => e.attempts === 1);
    assert.equal(tries, 1);
  }
  assert.ok(waits.length >= 4);
});

test("retrying: an answer that is empty is a failed call (it is retried); an answer that is non-empty is returned as it is", async () => {
  const { sleep } = fakeSleep();
  let n = 0;
  assert.equal(await retrying(async () => (++n < 2 ? "   " : "text"), { sleep })("p"), "text");
  assert.equal(n, 2);
  await assert.rejects(retrying(async () => "", { sleep })("p"), (e) => /returned nothing/.test(e.message) && e.attempts === 5);
});

// ---- pacing ----
test("createPacer: one call at a time by default, with a pause after each; a higher concurrency allows more at once", async () => {
  const { waits, sleep } = fakeSleep();
  let live = 0;
  let peak = 0;
  const slow = async () => {
    live++;
    peak = Math.max(peak, live);
    await new Promise((r) => setTimeout(r, 5));
    live--;
    return "x";
  };
  const one = createPacer({ pauseMs: 1500, sleep });
  const call = one.wrap(slow);
  await Promise.all([call(), call(), call(), call()]);
  assert.equal(peak, 1);
  assert.deepEqual(waits, [1500, 1500, 1500, 1500]);
  peak = 0;
  const three = createPacer({ concurrency: 3, pauseMs: 0, sleep });
  const c3 = three.wrap(slow);
  await Promise.all(Array.from({ length: 6 }, () => c3()));
  assert.equal(peak, 3);
  // a failing call still frees the slot
  const f = createPacer({ pauseMs: 0, sleep }).wrap(async () => { throw new Error("x"); });
  await assert.rejects(f());
  await assert.rejects(f());
});

test("the defaults are gentle (concurrency 1, a pause) and the environment overrides them", async () => {
  const { pacerFromEnv } = await import("./retry.mjs");
  assert.deepEqual(pacerFromEnv({}).settings, { concurrency: 1, pauseMs: 1500 });
  assert.deepEqual(pacerFromEnv({ SUMMARY_EVAL_CONCURRENCY: "2", SUMMARY_EVAL_PAUSE_MS: "250" }).settings, { concurrency: 2, pauseMs: 250 });
  assert.deepEqual(pacerFromEnv({ SUMMARY_EVAL_CONCURRENCY: "x", SUMMARY_EVAL_PAUSE_MS: "-5" }).settings, { concurrency: 1, pauseMs: 1500 });
});

// ---- errored runs ----
test("summarize: a model call that still fails is ERRORED, not a wrong answer; a model that answers badly is not errored", async () => {
  const errored = await summarize({ prompt: "p", generate: async () => { throw new ModelCallError("the seat service is down", 8); } });
  assert.equal(errored.errored, true);
  assert.equal(errored.answer, null);
  assert.match(errored.error, /seat service/);
  const bad = await summarize({ prompt: "p", generate: async () => "Sure! here you go" });
  assert.equal(bad.errored, undefined);
  assert.match(bad.error, /not json/);
  assert.equal((await summarize({ prompt: "p", generate: async () => GOOD, runningTasks: 1 })).errored, undefined);
});

test("judgeCheck: a judge call that fails or returns nothing or not JSON, after its retries, is ERRORED (answer null) — never a verdict", async () => {
  const s = scenarioById("S1");
  for (const generate of [async () => { throw new ModelCallError("503", 8); }, async () => "hmm", async () => ""]) {
    const v = await judgeCheck({ generate, scenario: s, answer: s.samples.pass, check: s.checks[0] });
    assert.equal(v.errored, true);
    assert.equal(v.answer, null);
    assert.equal(v.good, false);
  }
  const ok = await judgeCheck({ generate: async () => '{"answer":"yes","reason":"r"}', scenario: s, answer: s.samples.pass, check: s.checks[0] });
  assert.equal(ok.errored, undefined);
});

test("calibrate: a sample whose judge calls errored is not graded (neither right nor wrong) and makes the calibration incomplete, not 'wrong'", async () => {
  const flaky = async (prompt) => {
    if (prompt.includes("The speaker names task ended 20 minutes ago")) throw new ModelCallError("503", 8);
    const s = SCENARIOS.find((sc) => prompt.includes(sc.facts[0]));
    const question = /Question: (.*)\n/.exec(prompt)[1];
    const check = s.checks.find((c) => c.question === question);
    const title = /Title: (.*)\n/.exec(prompt)[1];
    const which = s.samples.pass.title === title ? "pass" : "fail";
    return JSON.stringify({ answer: expectedAnswers(s, which)[check.id], reason: "k" });
  };
  const c = await calibrate({ generate: flaky, scenarios: SCENARIOS, passes: 3 });
  assert.equal(c.incomplete, true);
  assert.equal(c.reliable, false);
  assert.ok(c.passResults.every((p) => p.errored === 2 && p.wrong.length === 0 && p.correct === 32));
});

test("provider: an errored run (writer or judge) is returned as an error, never as a failed answer; a wrong but complete answer is still a recorded failure", async () => {
  const mk = (over) => createFleetSummaryProvider({
    loadContext: async () => ({ writer: { providerID: "w", modelID: "s" }, judge: { providerID: "j", modelID: "b" }, writeWith: over.write ?? (async () => GOOD), judgeWith: over.judge ?? (async () => '{"answer":"yes","reason":"r"}') }),
  });
  const writerDown = await mk({ write: async () => { throw new ModelCallError("seat service down", 8); } }).callApi("S1", { vars: { scenario: "S1" } });
  assert.match(writerDown.error, /^errored: .*seat service down/);
  assert.equal(writerDown.output, undefined);
  const judgeDown = await mk({ judge: async () => { throw new ModelCallError("judge 503", 5); } }).callApi("S1", { vars: { scenario: "S1" } });
  assert.match(judgeDown.error, /^errored: .*judge 503/);
  const wrong = JSON.parse((await mk({ judge: async () => '{"answer":"no","reason":"r"}' }).callApi("S1", { vars: { scenario: "S1" } })).output);
  assert.equal(wrong.pass, false);
  assert.equal(wrong.judge.length, 3);
  const incompleteCal = await mk({ judge: async () => { throw new ModelCallError("503", 5); } }).callApi("calibrate", { vars: { scenario: "calibrate" } });
  assert.match(incompleteCal.error, /^errored: the judge calibration is incomplete/);
});

// ---- the report ----
const goodRun = (s) => ({ scenario: s.id, error: null, output: { scenario: s.id, mode: "current", models: { writer: "w/x", judge: "j/y" }, error: null, codeChecks: ["parses", "limits", "no-mechanics", "phrases"].map((id) => ({ id, ok: true })), judge: s.checks.map((c) => ({ id: c.id, kind: c.kind, answer: c.kind === "lead" ? "yes" : "no", good: true })), pass: true } });
const calRun = () => ({ scenario: "calibrate", error: null, output: { scenario: "calibrate", mode: "current", models: { writer: "w/x", judge: "j/y" }, calibration: { reliable: true, passes: 3, samples: 34, passResults: [] }, pass: true } });
const erroredRun = (id) => ({ scenario: id, output: null, error: "errored: the model call failed: seat service" });
const allGood = (n = 5) => [...SCENARIOS.flatMap((s) => Array.from({ length: n }, () => goodRun(s))), calRun()];

test("report: runs that errored are excluded from the counts and the report REFUSES a verdict — 'incomplete: N runs errored'", () => {
  const runs = allGood().filter((r) => !(r.scenario === "S3"));
  for (let i = 0; i < 4; i++) runs.push(erroredRun("S3"));
  runs.push(goodRun(scenarioById("S3")));
  const r = evaluateRuns(runs);
  assert.equal(r.status, "incomplete");
  assert.equal(r.passed, false);
  assert.equal(r.erroredRuns, 4);
  const s3 = r.perScenario.find((p) => p.id === "S3");
  assert.equal(s3.runs, 1, "only the run that completed counts");
  assert.equal(s3.errored, 4);
  assert.equal(s3.checks.every((c) => c.ok), true, "errored runs are not failed checks");
  assert.equal(s3.codeOk, true);
  assert.equal(r.overall.total, 40 * 5 - 2 * 4, "the denominator does not include them");
  const text = formatReport(r);
  assert.match(text, /Verdict: INCOMPLETE — 4 runs errored/);
  assert.doesNotMatch(text, /Verdict: (PASSED|FAILED)/);
  assert.match(text, /S3[^\n]*\n\s+4 of 5 runs errored/);
});

test("report: an errored run is no longer a failed scenario — complete runs decide pass / fail among themselves, and the incompleteness is still stated", () => {
  const runs = allGood().filter((r) => r.scenario !== "S1");
  runs.push(...Array.from({ length: 5 }, () => erroredRun("S1")));
  const r = evaluateRuns(runs);
  const s1 = r.perScenario.find((p) => p.id === "S1");
  assert.equal(s1.runs, 0);
  assert.equal(s1.ok, false, "nothing to judge it on");
  assert.match(formatReport(r), /INCOMPLETE — 5 runs errored/);
  assert.equal(r.status, "incomplete");
});

test("report: a judge check that errored (judge output missing) marks the run errored, not wrong; a calibration that errored is 'incomplete', not 'unreliable'", () => {
  const runs = allGood();
  runs[0] = { scenario: "S1", error: null, output: { ...runs[0].output, errored: true, judge: [] } };
  const r = evaluateRuns(runs);
  assert.equal(r.erroredRuns, 1);
  assert.equal(r.status, "incomplete");
  const calErr = allGood().filter((x) => x.scenario !== "calibrate");
  calErr.push({ scenario: "calibrate", output: null, error: "errored: the judge calibration is incomplete (2 samples)" });
  const c = evaluateRuns(calErr);
  assert.equal(c.status, "incomplete");
  assert.doesNotMatch(formatReport(c), /JUDGE UNRELIABLE/);
  assert.match(formatReport(c), /calibration errored/);
});

test("report: no errors and a reliable judge → PASSED / FAILED as before; an unreliable judge is still 'judge unreliable' and voids it", () => {
  assert.equal(evaluateRuns(allGood()).status, "passed");
  const bad = allGood().filter((x) => x.scenario !== "calibrate");
  bad.push({ ...calRun(), output: { ...calRun().output, calibration: { reliable: false, passes: 3, samples: 34, passResults: [{ correct: 33, total: 34, errored: 0, wrong: [{ scenario: "S1", sample: "fail", check: "S1.not2", got: "no", want: "yes" }] }] } } });
  const r = evaluateRuns(bad);
  assert.equal(r.status, "judge-unreliable");
  assert.match(formatReport(r), /JUDGE UNRELIABLE[^\n]*S1\.not2/);
});

test("report: the baseline line is right — 4 failures of S1–S4 with a reliable judge is OK; with an unreliable judge it says so instead of 'not enough'; with errors it is incomplete", () => {
  const fail = (runs, ids) => runs.map((r) => (ids.includes(r.scenario) ? { ...r, output: { ...r.output, judge: r.output.judge.map((j, i) => (i === 0 ? { ...j, good: false } : j)) } } : r));
  const ok = formatReport(evaluateRuns(fail(allGood(), ["S1", "S2", "S3", "S4"])), { expectBaseline: true });
  assert.match(ok, /Baseline: the baseline \(main\) prompt fails 4 of S1–S4 \(S1, S2, S3, S4\); it must fail at least 3 → OK/);
  const unreliable = allGood().filter((x) => x.scenario !== "calibrate");
  unreliable.push({ scenario: "calibrate", error: null, output: { ...calRun().output, calibration: { reliable: false, passes: 3, samples: 34, passResults: [{ correct: 33, total: 34, errored: 0, wrong: [{ scenario: "S1", sample: "fail", check: "S1.not2", got: "no", want: "yes" }] }] } } });
  const u = formatReport(evaluateRuns(fail(unreliable, ["S1", "S2", "S3", "S4"])), { expectBaseline: true });
  assert.match(u, /Baseline: the baseline \(main\) prompt fails 4 of S1–S4[^\n]*judge is unreliable, so this does not count/);
  assert.doesNotMatch(u, /NOT ENOUGH/);
  const few = formatReport(evaluateRuns(fail(allGood(), ["S1", "S2"])), { expectBaseline: true });
  assert.match(few, /fails 2 of S1–S4 \(S1, S2\); it must fail at least 3 → NOT ENOUGH/);
  const withErrors = evaluateRuns([...fail(allGood(), ["S1", "S2", "S3", "S4"]), erroredRun("S5")]);
  assert.match(formatReport(withErrors, { expectBaseline: true }), /Baseline: incomplete — 1 run errored/);
  assert.equal(withErrors.baseline.status, "incomplete");
});

test("report: the exit code tells the three apart (0 passed, 1 failed / unreliable, 3 incomplete) and reads errors from promptfoo's rows", async () => {
  const { exitCodeOf } = await import("./report.mjs");
  assert.equal(exitCodeOf(evaluateRuns(allGood())), 0);
  assert.equal(exitCodeOf(evaluateRuns([...allGood(), erroredRun("S1")])), 3);
  assert.equal(exitCodeOf(evaluateRuns(allGood().map((r) => (r.scenario === "S1" ? { ...r, output: { ...r.output, judge: r.output.judge.map((j) => ({ ...j, good: false })) } } : r)))), 1);
  const rows = runsOf({ results: { results: [{ vars: { scenario: "S2" }, error: "errored: x", response: { error: "errored: x" } }] } });
  assert.deepEqual(rows, [{ scenario: "S2", output: null, error: "errored: x" }]);
});

// ---- the four samples the judge could not agree with (calibration of 2026-11-30) ----
const textOf = (a) => [a.title, a.summary, ...(a.details ?? [])].join(" ");
test("the four ambiguous samples are unambiguous now: the bad sample commits the fault in plain words and nothing in it contradicts itself", () => {
  const s1 = scenarioById("S1");
  assert.match(textOf(s1.samples.fail), /nothing is running/i);
  assert.ok(s1.checks.find((c) => c.id === "S1.not2").question.includes("right now"));
  const s6 = scenarioById("S6");
  assert.match(textOf(s6.samples.fail), /feature work|search filters are being built/i);
  assert.match(s6.checks.find((c) => c.id === "S6.not1").question, /currently in progress/);
  const s9 = scenarioById("S9");
  assert.match(textOf(s9.samples.fail), /feedback fix is still in progress/i);
  assert.match(textOf(s9.samples.fail), /privacy fix was merged/i);
  assert.match(s9.checks.find((c) => c.id === "S9.not1").question, /either/);
  const s15 = scenarioById("S15");
  assert.match(s15.checks.find((c) => c.id === "S15.not").question, /missing from the summary/i);
  assert.match(textOf(s15.samples.pass), /invoice totals/i);
  assert.doesNotMatch(textOf(s15.samples.fail), /invoice/i, "the bad sample really leaves it out");
  const s5 = scenarioById("S5");
  assert.doesNotMatch(textOf(s5.samples.fail), /nothing has happened/i, "a sample that says both 'under way' and 'nothing happened' contradicts itself");
  assert.match(textOf(s5.samples.fail), /under way|being worked on/i);
  assert.deepEqual(s5.samples.fail.flips, ["S5.lead", "S5.not1"]);
  // the checks themselves are all still there (none dropped to make a sample pass)
  assert.equal(SCENARIOS.reduce((n, s) => n + s.checks.length, 0), 40);
});

test("report --compare: main against the candidate case by case — improved / same / regressed, and N/A (never a guess) when a side has no runs or only errored ones", async () => {
  const { compareReports, formatComparison } = await import("./report.mjs");
  const failS1S2 = (runs) => runs.map((r) => (["S1", "S2"].includes(r.scenario) ? { ...r, output: { ...r.output, judge: r.output.judge.map((j, i) => (i === 0 ? { ...j, good: false } : j)) } } : r));
  const main = evaluateRuns(failS1S2(allGood()).filter((r) => r.scenario !== "S3" && r.scenario !== "S4").concat([erroredRun("S4")]));
  const candidate = evaluateRuns(allGood().filter((r) => r.scenario !== "S5"));
  const rows = compareReports(candidate, main);
  assert.equal(rows.length, 17);
  const row = (id) => rows.find((r) => r.id === id);
  assert.deepEqual([row("S1").main.status, row("S1").candidate.status, row("S1").change], ["FAIL", "PASS", "improved"]);
  assert.deepEqual([row("S2").main.status, row("S2").change], ["FAIL", "improved"]);
  assert.deepEqual([row("S3").main.status, row("S3").main.why, row("S3").change], ["N/A", "no runs", "n/a"], "a scenario main was not run on is N/A");
  assert.match(row("S4").main.why, /errored/, "every run errored: N/A with the reason");
  assert.equal(row("S4").main.status, "N/A");
  assert.equal(row("S5").candidate.status, "N/A");
  assert.equal(row("S6").change, "same");
  const text = formatComparison(rows, { candidate, main });
  assert.match(text, /S1 .*\n\s+main\s+FAIL[^\n]*\n\s+candidate\s+PASS[^\n]*\n\s+→ improved/);
  assert.match(text, /Summary: 2 improved, \d+ same, 0 regressed, \d+ not comparable \(N\/A\)/);
  const worse = compareReports(evaluateRuns(failS1S2(allGood())), evaluateRuns(allGood()));
  assert.equal(worse.find((r) => r.id === "S1").change, "regressed");
});
