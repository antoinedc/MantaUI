// The evaluation kit's parts that need no model (docs/superpowers/specs/2026-11-30-project-summary-relevance.md §9, FR-009): scenarios, the prompt builder,
// the summary step, the judge and its calibration, model choice, and the report's thresholds. The model is always a fake.
import { test } from "node:test";
import assert from "node:assert/strict";
import { SCENARIOS, scenarioById, NOW, MIN, HOUR, DAY } from "./scenarios.mjs";
import { baselineInput, buildScenarioPrompt, scenarioInput } from "./build.mjs";
import { BASELINE_FILE, BASELINE_REF, gitShow, loadBaseline, pointImportsAt } from "./baseline.mjs";
import { summarize } from "./summarize.mjs";
import { buildJudgePrompt, calibrate, expectedAnswers, isGood, judgeCheck, parseVerdict } from "./judge.mjs";
import { parseModelRef, resolveModels, strengthOf } from "./models.mjs";
import { evaluateRuns, formatReport, runsOf } from "./report.mjs";

// ---- scenarios ----
test("17 scenarios S1…S17, each with facts, unique prefixed checks, and a hand-written good and bad sample that flips real checks", () => {
  assert.deepEqual(SCENARIOS.map((s) => s.id), Array.from({ length: 17 }, (_, i) => `S${i + 1}`));
  const ids = new Set();
  for (const s of SCENARIOS) {
    assert.ok(s.facts.length >= 2, `${s.id} facts`);
    assert.ok(s.checks.length >= 2 && s.checks.some((c) => c.kind === "lead") && s.checks.some((c) => c.kind === "not"), `${s.id} has lead and must-not checks`);
    for (const c of s.checks) {
      assert.ok(c.id.startsWith(`${s.id}.`) && !ids.has(c.id), c.id);
      ids.add(c.id);
      assert.ok(["lead", "all"].includes(c.scope) && c.question.includes("?"), c.id);
    }
    assert.ok(s.samples.pass.title && s.samples.pass.summary && s.samples.fail.title, s.id);
    assert.ok(s.samples.fail.flips.length >= 1 && s.samples.fail.flips.every((f) => s.checks.some((c) => c.id === f)), `${s.id} flips`);
  }
  assert.equal(SCENARIOS.length * 2, 34, "34 hand-written samples");
});

test("S4 is a project worked on around the clock: 14 of 14 days, ONE stretch, the index rebuild of 24 h ago is this stretch with 35 events after it", () => {
  const input = scenarioInput(scenarioById("S4"));
  assert.equal(input.rhythm.activeDays, 14);
  assert.ok(input.rhythm.activeHoursPerDay >= 22, String(input.rhythm.activeHoursPerDay));
  assert.equal(input.rhythm.previousStretchEndedAt, null);
  const rebuild = input.timeline.find((e) => e.title === "Search index rebuild");
  assert.ok(rebuild, "in the timeline");
  assert.equal(rebuild.stretch, "this");
  assert.equal(rebuild.after, 35);
});

test("S5 is a project touched twice a week (4 of 14 days) whose last stretch ended 4 days ago", () => {
  const input = scenarioInput(scenarioById("S5"));
  assert.equal(input.rhythm.activeDays, 4);
  assert.equal(input.timeline.find((e) => e.kind === "task-ended").stretch, "this");
  assert.equal(input.timeline.find((e) => e.kind === "task-ended").after, 0);
  assert.ok(NOW - input.rhythm.stretchStartedAt > 4 * DAY && NOW - input.rhythm.stretchStartedAt < 5 * DAY);
});

test("the 'seen' scenarios tag exactly what is new since the owner last saw the text (S9, S12, S16, S17)", () => {
  const news = (id) => {
    const i = scenarioInput(scenarioById(id));
    return i.timeline.filter((e) => i.newSince.includes(e.n)).map((e) => `${e.kind}:${e.title}`).sort();
  };
  assert.deepEqual(news("S12"), [], "nothing new since the owner saw the current text");
  assert.deepEqual(news("S17"), ["task-started:Coupon field"]);
  assert.deepEqual(news("S16"), ["task-ended:Checkout redesign", "task-started:Checkout redesign", "task-started:Coupon field"].sort());
  assert.deepEqual(news("S9"), ["routine-run:Ronda pulse", "task-ended:Feedback form fix", "task-ended:Privacy notice fix"], "the fixes were started before the owner saw the old text, and ended after it");
  assert.equal(scenarioInput(scenarioById("S1")).seenState, "never");
});

// ---- the prompt builder ----
test("every scenario builds a prompt with the shipping builder: inside the data cap, lead rules in, no text of any earlier summary and no keep-the-wording rule", () => {
  for (const s of SCENARIOS) {
    const { text } = buildScenarioPrompt(s, "current");
    const data = text.slice(text.indexOf("<project-data>"), text.indexOf("</project-data>"));
    assert.ok(data.length <= 8020, `${s.id} data ${data.length}`);
    assert.match(text, /What leads the title and the short summary/);
    assert.doesNotMatch(text, /keep (its|the) wording/i);
    assert.doesNotMatch(text, /Previous text|Title: |Summary: /, `${s.id}: no prose of an earlier summary`);
  }
});

test("scenario facts say only what the box records: no fact credits the owner with starting or handing off a TASK (the box records Manta's handoffs and nothing for the rest); the owner's own words are chats and messages", () => {
  const facts = SCENARIOS.flatMap((s) => s.facts.map((f) => [s.id, f]));
  const claims = facts.filter(([, f]) => /\bthe owner (handed off|started (it|the task|a task|the \w+ task))/.test(f));
  assert.deepEqual(claims, [], "an owner start of a task is not a recorded fact");
  assert.match(scenarioById("S1").facts.join(" "), /Manta handed off an audio check/);
  assert.match(buildScenarioPrompt(scenarioById("S1")).text, /started by Manta, handing it off from a chat/);
  // an owner message that BEGAN a chat is only ever a recorded `session-started`; every other owner message is a message into an existing chat
  for (const s of SCENARIOS) for (const e of s.events ?? []) if (e.kind === "session-started") assert.match(s.facts.join(" "), /started (a|another|a new) chat/, `${s.id}: a recorded chat start is in its facts`);
});

test("the main baseline needs the loaded module: without it a scenario cannot be built in 'main' mode, and with it the module's own prompt is what comes back", () => {
  assert.throws(() => buildScenarioPrompt(scenarioById("S1"), "main"), /baseline is not loaded/);
  const baseline = { ref: "abc", buildPrompt: (input) => ({ text: `main prompt for ${input.name}` }) };
  assert.equal(buildScenarioPrompt(scenarioById("S1"), "main", { baseline }).text, "main prompt for Capo");
});

test("scenario facts reach the prompt as the box would write them: the owner's excerpt, paused work, who started a task, the seen text", () => {
  assert.match(buildScenarioPrompt(scenarioById("S3")).text, /you wrote to “Passkey login” while it was working · you wrote: “stop the passkey part, fix the reset email bug first”/);
  assert.match(buildScenarioPrompt(scenarioById("S13")).text, /after it had finished · you wrote: “now make the charts follow dark mode too”/);
  assert.match(buildScenarioPrompt(scenarioById("S14")).text, /Paused by the owner:\n\s+- Dev · “Split trading settings by market” · paused 2 hours ago/);
  const s10 = buildScenarioPrompt(scenarioById("S10")).text;
  assert.match(s10, /T\d: Dev · Fix signup crash · .* · started by Manta, handing it off from a chat/);
  assert.doesNotMatch(s10.split("\n").find((l) => l.includes("Refactor logging") && l.includes("T")), /started by/, "a task with no recorded origin says nothing about who asked");
  assert.doesNotMatch(buildScenarioPrompt(scenarioById("S4")).text, /asked by you|started by you/, "a task is never the owner's without a record");
  const s3 = buildScenarioPrompt(scenarioById("S3")).text;
  assert.match(s3, /T1: .* you wrote into it/, "the session the box recorded the owner's message in");
  assert.doesNotMatch(s3, /started by you/);
  const s9 = buildScenarioPrompt(scenarioById("S9")).text;
  assert.match(s9, /The owner last saw a summary of this project/);
  assert.doesNotMatch(s9, /First-request step live/, "the text they saw is never given");
  assert.match(buildScenarioPrompt(scenarioById("S8")).text, /Give the audio test more time, or drop it\? \(waiting 40 minutes\)/);
});

test("the baseline input is what current main's prompt takes: running rows, ended tasks, decisions, routines and scheduled tasks; never a timeline, an excerpt or anything seen", () => {
  const input = baselineInput(scenarioById("S3"));
  assert.deepEqual(Object.keys(input).sort(), ["decisions", "ended", "followups", "name", "now", "overview", "questions", "routines", "running"]);
  assert.deepEqual(baselineInput(scenarioById("S1")).ended.map((e) => [e.title, e.ago]), [["Speaker names", "20 minutes ago"]]);
  assert.equal(JSON.stringify(baselineInput(scenarioById("S9"))).includes("First-request step live"), false);
  assert.equal("by" in input.running[0], false, "main's rows carry no origin");
});

// ---- the baseline: main's own prompt, read from git, never a copy in the tree ----
test("pointImportsAt makes a module's relative imports absolute against a checkout (../ → src/, ./ → src/server/) and leaves package imports alone", () => {
  const out = pointImportsAt('import { createHash } from "node:crypto";\nimport { a } from "../shared/fleetProjects.mjs";\nimport { b } from "./jsonStore.mjs";\nimport c from "yaml";', "/work/repo");
  assert.match(out, /from "file:\/\/\/work\/repo\/src\/shared\/fleetProjects\.mjs"/);
  assert.match(out, /from "file:\/\/\/work\/repo\/src\/server\/jsonStore\.mjs"/);
  assert.match(out, /from "node:crypto"/);
  assert.match(out, /from "yaml"/);
});

test("loadBaseline reads the pinned commit's summary writer through git, writes it under out/ and returns its buildPrompt and writer version", async () => {
  const asked = [];
  const dir = mkdtempSync(join(tmpdir(), "baseline-"));
  try {
    const baseline = await loadBaseline({
      readSource: async (ref, file) => (asked.push([ref, file]), 'export const WRITER_VERSION = 3;\nexport function buildPrompt(i) { return { text: `main ${i.name}` }; }\n'),
      outDir: dir,
    });
    assert.deepEqual(asked, [[BASELINE_REF, BASELINE_FILE]], "the pinned commit, not whatever main is now");
    assert.equal(baseline.ref, BASELINE_REF);
    assert.equal(baseline.writerVersion, 3);
    assert.equal(baseline.buildPrompt({ name: "X" }).text, "main X");
    assert.equal(existsSync(join(dir, `baseline-${BASELINE_REF}.mjs`)), true);
    await assert.rejects(() => loadBaseline({ readSource: async () => "export const x = 1;", outDir: dir, ref: "other" }), /has no buildPrompt/);
    await assert.rejects(() => loadBaseline({ readSource: async () => { throw new Error("no such ref"); }, outDir: dir }), /no such ref/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gitShow names the ref and the file when git cannot give them (a shallow clone without that commit)", async () => {
  await assert.rejects(() => gitShow("0000000000000000000000000000000000000000", "no/such/file.mjs"), /can't read no\/such\/file\.mjs at 0000000000000000000000000000000000000000 from git/);
});

test("with the pinned commit available (a full clone), the real baseline is current main's prompt: the decision-only waiting rule and no earlier text", async (t) => {
  let baseline;
  try {
    baseline = await loadBaseline({ outDir: mkdtempSync(join(tmpdir(), "baseline-real-")) });
  } catch {
    return t.skip(`the pinned commit ${BASELINE_REF} is not in this checkout (a shallow clone)`);
  }
  const text = baseline.buildPrompt(baselineInput(scenarioById("S1"))).text;
  assert.match(text, /You are given no earlier text/);
  assert.doesNotMatch(text, /What leads the title and the short summary/);
});

// ---- the summary step ----
const GOOD = JSON.stringify({ title: "Audio check running", summary: "It started ten minutes ago.", details: ["Audio check is running.", "Speaker names are done.", "Nothing is waiting."], phrases: { T1: "Checking the audio" } });

test("summarize: the production path — parse, mechanics, trim — and the four code checks all pass on a clean answer", async () => {
  const r = await summarize({ prompt: "p", generate: async () => GOOD, runningTasks: 1 });
  assert.equal(r.error, null);
  assert.deepEqual(r.codeChecks.map((c) => [c.id, c.ok]), [["parses", true], ["limits", true], ["no-mechanics", true], ["phrases", true]]);
  assert.equal(r.answer.title, "Audio check running");
  assert.deepEqual(r.answer.phrases, { T1: "Checking the audio" });
});

test("summarize: over-long output is trimmed (limits still hold); a model call that throws, nothing, and non-JSON fail every code check with the reason", async () => {
  const long = JSON.stringify({ title: "A".repeat(90), summary: "One. Two. Three.", details: Array.from({ length: 8 }, (_, i) => `Bullet ${i}.`), phrases: {} });
  const trimmed = await summarize({ prompt: "p", generate: async () => long });
  assert.ok(trimmed.answer.title.length <= 60 && trimmed.answer.details.length <= 5);
  assert.ok(trimmed.codeChecks.find((c) => c.id === "limits").ok);
  for (const [generate, why] of [[async () => { throw new Error("boom"); }, /model call failed/], [async () => "", /nothing/], [async () => "Sure! here you go", /not json/]]) {
    const r = await summarize({ prompt: "p", generate });
    assert.equal(r.answer, null);
    assert.match(r.error, why);
    assert.ok(r.codeChecks.every((c) => !c.ok));
  }
});

test("summarize: mechanics in the title fail the answer; in a bullet they fail 'no-mechanics'; a running task without a phrase fails 'phrases'", async () => {
  const mech = await summarize({ prompt: "p", generate: async () => JSON.stringify({ title: "Edited index.ts today", summary: "Fine.", details: [], phrases: {} }) });
  assert.equal(mech.answer, null);
  assert.equal(mech.codeChecks.find((c) => c.id === "no-mechanics").ok, false);
  const bullet = await summarize({ prompt: "p", generate: async () => JSON.stringify({ title: "Fine", summary: "Fine.", details: ["Good one.", "See `code`"], phrases: {} }) });
  assert.ok(bullet.answer);
  assert.equal(bullet.codeChecks.find((c) => c.id === "no-mechanics").ok, false);
  const noPhrase = await summarize({ prompt: "p", generate: async () => JSON.stringify({ title: "Fine", summary: "Fine.", details: ["a"], phrases: { T1: "ok" } }), runningTasks: 2 });
  assert.equal(noPhrase.codeChecks.find((c) => c.id === "phrases").ok, false);
  assert.match(noPhrase.codeChecks.find((c) => c.id === "phrases").detail, /T2/);
});

// ---- the judge ----
test("the judge is shown the facts, the answer and ONE question — never the writer's rules; a lead check reads title and short summary, 'all' adds bullets", () => {
  const s = scenarioById("S1");
  const lead = buildJudgePrompt({ scenario: s, answer: { title: "T", short: "S", details: ["B1"] }, check: s.checks[0] });
  assert.match(lead, /Facts \(the ground truth\):\n- The speaker names task ended 20 minutes ago/);
  assert.match(lead, /Title: T\nShort summary: S/);
  assert.doesNotMatch(lead, /B1/);
  assert.match(lead, /Question: Does the title or the short summary lead with the audio check/);
  assert.doesNotMatch(lead, /What leads the title|project-data/);
  const all = buildJudgePrompt({ scenario: s, answer: { title: "T", short: "S", details: ["B1"] }, check: s.checks[1] });
  assert.match(all, /More details:\n- B1/);
});

test("parseVerdict: JSON yes/no (any case, fenced or not); anything else is null", () => {
  assert.deepEqual(parseVerdict('{"answer":"Yes","reason":"it does"}'), { answer: "yes", reason: "it does" });
  assert.deepEqual(parseVerdict('```json\n{"answer":"no"}\n```'), { answer: "no", reason: "" });
  for (const bad of ["yes", '{"answer":"maybe"}', "", "[]", '{"verdict":"yes"}', null]) assert.equal(parseVerdict(bad), null);
});

test("isGood and expectedAnswers: a lead check wants yes, a must-not check wants no; the failing sample flips exactly its listed checks", () => {
  const s = scenarioById("S1");
  assert.equal(isGood(s.checks[0], "yes"), true);
  assert.equal(isGood(s.checks[1], "yes"), false);
  assert.equal(isGood(s.checks[1], "no"), true);
  assert.deepEqual(expectedAnswers(s, "pass"), { "S1.lead": "yes", "S1.not1": "no", "S1.not2": "no" });
  assert.deepEqual(expectedAnswers(s, "fail"), { "S1.lead": "no", "S1.not1": "no", "S1.not2": "yes" });
});

test("judgeCheck retries once on a reply that is not JSON, then records the error; a throwing judge is an error, never a pass", async () => {
  const s = scenarioById("S1");
  let n = 0;
  const flaky = await judgeCheck({ generate: async () => (++n === 1 ? "hmm" : '{"answer":"yes","reason":"r"}'), scenario: s, answer: s.samples.pass, check: s.checks[0] });
  assert.equal(flaky.answer, "yes");
  assert.equal(flaky.good, true);
  assert.equal(n, 2);
  const broken = await judgeCheck({ generate: async () => { throw new Error("down"); }, scenario: s, answer: s.samples.pass, check: s.checks[0] });
  assert.equal(broken.answer, null);
  assert.equal(broken.good, false);
  assert.match(broken.error, /judge call failed/);
});

/** A judge that knows the right answer for every hand-written sample (found from the title in the prompt and the question), with optional slips. */
function perfectJudge(slip = () => false) {
  return async (prompt) => {
    const title = /Title: (.*)\n/.exec(prompt)[1];
    const question = /Question: (.*)\n/.exec(prompt)[1];
    for (const s of SCENARIOS) {
      const check = s.checks.find((c) => c.question === question);
      if (!check) continue;
      for (const which of ["pass", "fail"]) {
        if (s.samples[which].title !== title) continue;
        let a = expectedAnswers(s, which)[check.id];
        if (slip(s.id, which, check.id)) a = a === "yes" ? "no" : "yes";
        return JSON.stringify({ answer: a, reason: "known" });
      }
    }
    throw new Error(`unknown sample: ${title} / ${question}`);
  };
}

test("calibrate: a judge that grades all 34 samples right in 3 of 3 passes is reliable", async () => {
  const c = await calibrate({ generate: perfectJudge(), scenarios: SCENARIOS, passes: 3 });
  assert.equal(c.reliable, true);
  assert.equal(c.passes, 3);
  assert.equal(c.samples, 34);
  assert.ok(c.passResults.every((p) => p.correct === 34 && p.wrong.length === 0));
});

test("calibrate: one wrong grade in one pass makes the judge unreliable and names the sample; a judge that always says yes is unreliable", async () => {
  let pass = 0;
  const slipping = await calibrate({ generate: perfectJudge((s, w, c) => s === "S9" && w === "fail" && c === "S9.not1" && pass === 0 ? ((pass = 1), true) : false), scenarios: SCENARIOS, passes: 3 });
  assert.equal(slipping.reliable, false);
  assert.deepEqual(slipping.passResults.flatMap((p) => p.wrong).map((w) => [w.scenario, w.sample, w.check]), [["S9", "fail", "S9.not1"]]);
  const yes = await calibrate({ generate: async () => '{"answer":"yes","reason":"x"}', scenarios: SCENARIOS, passes: 3 });
  assert.equal(yes.reliable, false);
  assert.ok(yes.passResults[0].correct < 34);
  const twice = await calibrate({ generate: perfectJudge(), scenarios: SCENARIOS, passes: 2 });
  assert.equal(twice.reliable, false, "fewer than 3 passes is not enough");
});

// ---- models ----
test("resolveModels: the writer is the box's Summary model; the judge the strongest other connected model; neither may be the writer's own", () => {
  const models = [
    { providerID: "anthropic", id: "claude-haiku-4-5" },
    { providerID: "anthropic", id: "claude-opus-5-5" },
    { providerID: "anthropic", id: "claude-sonnet-5-5" },
    { providerID: "openai", id: "gpt-6-sol" },
    { providerID: "openai", id: "gpt-6-luna", status: "deprecated" },
  ];
  const config = { summaryModel: { providerID: "anthropic", modelID: "claude-haiku-4-5", source: "auto" } };
  assert.deepEqual(resolveModels({ models, config, env: {} }), { writer: { providerID: "anthropic", modelID: "claude-haiku-4-5" }, judge: { providerID: "anthropic", modelID: "claude-opus-5-5" } });
  // the writer is itself the strongest: the judge is the next one
  assert.deepEqual(resolveModels({ models, config: null, env: { SUMMARY_EVAL_WRITER: "anthropic/claude-opus-5-5" } }).judge, { providerID: "openai", modelID: "gpt-6-sol" });
  assert.deepEqual(resolveModels({ models, config, env: { SUMMARY_EVAL_JUDGE: "openai/gpt-6-sol" } }).judge, { providerID: "openai", modelID: "gpt-6-sol" });
  assert.throws(() => resolveModels({ models, config, env: { SUMMARY_EVAL_JUDGE: "anthropic/claude-haiku-4-5" } }), /judge must not be the writer/);
  assert.throws(() => resolveModels({ models, config: null, env: {} }), /No writer model/);
  assert.throws(() => resolveModels({ models: [models[0]], config, env: {} }), /No connected model other than the writer/);
  assert.throws(() => resolveModels({ models, config, env: { SUMMARY_EVAL_JUDGE: "nonsense" } }), /<provider>\/<model>/);
  assert.deepEqual(parseModelRef("openai/gpt-6/x"), { providerID: "openai", modelID: "gpt-6/x" });
  assert.equal(parseModelRef("nope"), null);
  assert.ok(strengthOf("claude-opus-5-5") > strengthOf("claude-sonnet-5-5") && strengthOf("claude-sonnet-5-5") > strengthOf("claude-haiku-4-5"));
});

// ---- the report ----
const goodRun = (s, over = {}) => ({
  scenario: s.id,
  error: null,
  output: { scenario: s.id, mode: "current", models: { writer: "w/x", judge: "j/y" }, error: null, codeChecks: ["parses", "limits", "no-mechanics", "phrases"].map((id) => ({ id, ok: true })), judge: s.checks.map((c) => ({ id: c.id, kind: c.kind, answer: c.kind === "lead" ? "yes" : "no", good: true })), pass: true, ...over },
});
const calRun = (reliable = true, passes = 3) => ({ scenario: "calibrate", error: null, output: { scenario: "calibrate", mode: "current", models: { writer: "w/x", judge: "j/y" }, calibration: { reliable, passes, samples: 34, passResults: reliable ? [] : [{ correct: 33, total: 34, wrong: [{ scenario: "S1", sample: "fail", check: "S1.not1", got: "yes", want: "no" }] }] }, pass: reliable } });
const allGood = (n = 5) => [...SCENARIOS.flatMap((s) => Array.from({ length: n }, () => goodRun(s))), ...Array.from({ length: n }, () => calRun())];
/** Set one check of one scenario to fail in `fails` of the runs. */
function withFailures(runs, scenarioId, checkId, fails) {
  let left = fails;
  return runs.map((r) => {
    if (r.scenario !== scenarioId || left <= 0) return r;
    left -= 1;
    return { ...r, output: { ...r.output, judge: r.output.judge.map((j) => (j.id === checkId ? { ...j, good: false } : j)) } };
  });
}

test("report: every run good and a reliable judge → passed", () => {
  const r = evaluateRuns(allGood());
  assert.equal(r.passed, true);
  assert.equal(r.overall.share, 1);
  assert.equal(r.calibration.reliable, true);
  assert.match(formatReport(r), /Verdict: PASSED/);
});

test("report: a 'must lead' check may miss once in five runs (4 of 5) but not twice; a 'must not' check may never miss", () => {
  assert.equal(evaluateRuns(withFailures(allGood(), "S1", "S1.lead", 1)).passed, true);
  const twice = evaluateRuns(withFailures(allGood(), "S1", "S1.lead", 2));
  assert.equal(twice.passed, false);
  assert.deepEqual(twice.perScenario.filter((p) => !p.ok).map((p) => p.id), ["S1"]);
  assert.equal(twice.perScenario[0].checks[0].need, 4);
  const not = evaluateRuns(withFailures(allGood(), "S9", "S9.not2", 1));
  assert.equal(not.passed, false);
  assert.match(formatReport(not), /FAIL S9[^\n]*\n\s+S9\.not2 \(not\) 4\/5, needs 5/);
});

test("report: a code check failing in any run fails the scenario; a run with no usable answer fails every check of its scenario", () => {
  const runs = allGood();
  const i = runs.findIndex((r) => r.scenario === "S2");
  runs[i] = { ...runs[i], output: { ...runs[i].output, codeChecks: runs[i].output.codeChecks.map((c) => (c.id === "limits" ? { ...c, ok: false } : c)) } };
  const r = evaluateRuns(runs);
  assert.equal(r.perScenario.find((p) => p.id === "S2").codeOk, false);
  assert.equal(r.passed, false);
  // a model that answered badly (not JSON: every code check failed, no judge) is a failed run, as before — a call that failed outright is ERRORED (evalResilience.test.mjs)
  const unusable = allGood();
  const j = unusable.findIndex((x) => x.scenario === "S3");
  unusable[j] = { scenario: "S3", error: null, output: { scenario: "S3", mode: "current", models: { writer: "w/x", judge: "j/y" }, answer: null, error: "not json", codeChecks: ["parses", "limits", "no-mechanics", "phrases"].map((id) => ({ id, ok: false })), judge: [], pass: false } };
  const e = evaluateRuns(unusable);
  assert.equal(e.perScenario.find((p) => p.id === "S3").ok, false);
  assert.equal(e.status, "failed");
  assert.match(formatReport(e), /errors: not json/);
});

test("report: overall at least 90% of the judge checks pass (one lead miss in each of the 17 scenarios is fine per scenario, 2+ per scenario is not)", () => {
  let runs = allGood();
  // 1 miss of the lead check per scenario: inside every scenario's 4-of-5, so the share stays high
  for (const s of SCENARIOS) runs = withFailures(runs, s.id, s.checks.find((c) => c.kind === "lead").id, 1);
  const r = evaluateRuns(runs);
  assert.equal(r.passed, true);
  assert.ok(r.overall.share >= 0.9);
});

test("report: an unreliable judge voids the run, whatever the scenarios say; no calibration run recorded is unreliable too", () => {
  const bad = evaluateRuns([...SCENARIOS.flatMap((s) => Array.from({ length: 5 }, () => goodRun(s))), calRun(false)]);
  assert.equal(bad.passed, false);
  assert.match(formatReport(bad), /JUDGE UNRELIABLE[^\n]*S1\.not1/);
  const errored = evaluateRuns([...SCENARIOS.flatMap((s) => Array.from({ length: 5 }, () => goodRun(s))), { scenario: "calibrate", output: null, error: "No writer model: set SUMMARY_EVAL_WRITER" }]);
  assert.equal(errored.calibration.reliable, false);
  assert.equal(errored.status, "incomplete", "a calibration that could not run is incomplete, not 'unreliable'");
  assert.match(formatReport(errored), /the calibration errored \(No writer model/);
  const none = evaluateRuns(SCENARIOS.flatMap((s) => Array.from({ length: 5 }, () => goodRun(s))));
  assert.equal(none.calibration.reliable, false);
  assert.match(formatReport(none), /no calibration run was recorded/);
  assert.equal(evaluateRuns([...SCENARIOS.flatMap((s) => Array.from({ length: 5 }, () => goodRun(s))), calRun(true, 2)]).calibration.reliable, false, "fewer than 3 passes");
  assert.equal(evaluateRuns([...SCENARIOS.flatMap((s) => Array.from({ length: 5 }, () => goodRun(s))), calRun(true, 2)]).status, "judge-unreliable");
});

test("report: a scenario with no runs fails (nothing is silently skipped)", () => {
  const r = evaluateRuns(allGood().filter((x) => x.scenario !== "S17"));
  assert.equal(r.passed, false);
  assert.match(formatReport(r), /FAIL S17[^\n]*NO RUNS/);
});

test("report: the baseline run of the OLD prompt must fail at least 3 of S1–S4", () => {
  const fail = (runs, ids) => ids.reduce((acc, id) => withFailures(acc, id, `${id}.lead`, 5), runs);
  assert.equal(evaluateRuns(fail(allGood(), ["S1", "S2", "S3"])).baseline.passed, true);
  assert.equal(evaluateRuns(fail(allGood(), ["S1", "S2"])).baseline.passed, false);
  assert.equal(evaluateRuns(fail(allGood(), ["S1", "S2", "S5"])).baseline.passed, false, "only S1–S4 count");
  assert.match(formatReport(evaluateRuns(fail(allGood(), ["S1", "S2", "S3", "S4"])), { expectBaseline: true }), /fails 4 of S1–S4 \(S1, S2, S3, S4\); it must fail at least 3 → OK/);
});

test("report: reads promptfoo's -o JSON (results.results[] with vars and response.output as a JSON string)", () => {
  const data = { results: { results: allGood(1).map((r) => ({ vars: { scenario: r.scenario }, response: { output: JSON.stringify(r.output) } })) } };
  const runs = runsOf(data);
  assert.equal(runs.length, 18);
  assert.equal(runs[0].scenario, "S1");
  assert.equal(runs[0].output.scenario, "S1");
  assert.equal(evaluateRuns(runs).passed, true);
  assert.deepEqual(runsOf({ results: [{ testCase: { vars: { scenario: "S2" } }, response: { output: "not json" }, error: "x" }] }), [{ scenario: "S2", output: null, error: "x" }]);
  assert.deepEqual(runsOf({}), []);
});

test("time constants of the scenarios are what the spec says", () => {
  assert.equal(HOUR, 60 * MIN);
  assert.equal(DAY, 24 * HOUR);
});

// ---- the provider (all models faked) ----
import { createFleetSummaryProvider } from "./provider.mjs";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";

function fakeContext(over = {}) {
  const calls = { writer: [], judge: [] };
  return {
    calls,
    load: async () => ({
      writer: { providerID: "w", modelID: "small" },
      judge: { providerID: "j", modelID: "big" },
      writeWith: async (p) => (calls.writer.push(p), over.write ? over.write(p) : GOOD),
      judgeWith: async (p) => (calls.judge.push(p), over.judge ? over.judge(p) : '{"answer":"yes","reason":"r"}'),
    }),
  };
}

test("provider: a scenario run builds the prompt, calls the writer once and the judge once per check, and reports the checks and a pass", async () => {
  const ctx = fakeContext({ judge: perfectJudgeFor("S1") });
  const p = createFleetSummaryProvider({ loadContext: ctx.load, mode: "current" });
  const out = JSON.parse((await p.callApi("S1", { vars: { scenario: "S1" } })).output);
  assert.equal(out.scenario, "S1");
  assert.equal(out.mode, "current");
  assert.deepEqual(out.models, { writer: "w/small", judge: "j/big" });
  assert.equal(ctx.calls.writer.length, 1);
  assert.match(ctx.calls.writer[0], /What leads the title and the short summary/);
  assert.equal(ctx.calls.judge.length, 3);
  assert.equal(out.codeChecks.length, 4);
  assert.equal(out.judge.length, 3);
  assert.equal(typeof out.pass, "boolean");
});

// a judge that answers every S1 check the way a good answer would be graded
function perfectJudgeFor(id) {
  return async (prompt) => {
    const s = scenarioById(id);
    const question = /Question: (.*)\n/.exec(prompt)[1];
    const check = s.checks.find((c) => c.question === question);
    return JSON.stringify({ answer: expectedAnswers(s, "pass")[check.id], reason: "ok" });
  };
}

test("provider: the main mode builds the BASELINE prompt (main's, with its ref in the record); an unknown scenario, a writer that fails and a context that cannot load are errors, never passes", async () => {
  const ctx = fakeContext({ judge: perfectJudgeFor("S1") });
  const loadWithBaseline = async () => ({ ...(await ctx.load()), baseline: { ref: "abc1234", buildPrompt: (input) => ({ text: `MAIN PROMPT ${input.name} ${input.ended.length}` }) } });
  const main = createFleetSummaryProvider({ loadContext: loadWithBaseline, mode: "main" });
  const out = JSON.parse((await main.callApi("S1", { vars: { scenario: "S1" } })).output);
  assert.equal(out.mode, "main");
  assert.equal(out.baselineRef, "abc1234");
  assert.equal(ctx.calls.writer[0], "MAIN PROMPT Capo 1");
  assert.match((await main.callApi("x", { vars: { scenario: "S99" } })).error, /unknown scenario/);
  const failing = createFleetSummaryProvider({ loadContext: fakeContext({ write: () => { throw new Error("refused"); } }).load });
  const failed = await failing.callApi("S1", { vars: { scenario: "S1" } });
  assert.match(failed.error, /^errored: the model call failed: refused/, "a writer call that failed is an errored run, not a failed answer");
  assert.equal(failed.output, undefined);
  const broken = createFleetSummaryProvider({ loadContext: async () => { throw new Error("No writer model: set SUMMARY_EVAL_WRITER"); } });
  assert.match((await broken.callApi("S1", { vars: { scenario: "S1" } })).error, /No writer model/);
});

test("provider: the calibration test grades the 34 samples three times, ONCE per process however often it is asked", async () => {
  const ctx = fakeContext({ judge: perfectJudge() });
  const p = createFleetSummaryProvider({ loadContext: ctx.load });
  const outs = await Promise.all(Array.from({ length: 5 }, () => p.callApi("calibrate", { vars: { scenario: "calibrate" } })));
  const first = JSON.parse(outs[0].output);
  assert.equal(first.pass, true);
  assert.equal(first.calibration.passes, 3);
  assert.deepEqual(outs.map((o) => o.output), Array(5).fill(outs[0].output));
  const checksPerPass = SCENARIOS.reduce((n, s) => n + 2 * s.checks.length, 0);
  assert.equal(ctx.calls.judge.length, 3 * checksPerPass, "asked once, not five times");
});

test("promptfooconfig.yaml lists exactly the scenarios S1…S17 plus the calibration, one provider, and writes its results where the README says", () => {
  const cfg = YAML.parse(readFileSync(new URL("./promptfooconfig.yaml", import.meta.url), "utf-8"));
  assert.deepEqual(cfg.tests.map((t) => t.vars.scenario), [...SCENARIOS.map((s) => s.id), "calibrate"]);
  assert.deepEqual(cfg.providers.map((p) => p.id.split("#")[0].trim()), ["file://provider.mjs"]);
  assert.ok(existsSync(new URL("./provider.mjs", import.meta.url)), "file:// resolves next to the config, and the provider is there");
  assert.equal(cfg.prompts[0], "{{scenario}}");
  assert.equal(cfg.outputPath, "scripts/fleet-summary-eval/out/results.json");
  assert.equal(cfg.defaultTest.assert[0].value, "JSON.parse(output).pass === true");
});

// ---- the deterministic prompt comparison (no model) ----
import { candidateChecks, compareScenarioPrompt, formatPromptReport } from "./promptReport.mjs";

const fakeMain = { ref: "abc1234", buildPrompt: (input) => ({ text: `<project-data>\nmain ${input.name}\n</project-data>` }) };

test("promptReport: in every scenario the candidate's prompt keeps the decisions and the scheduled context, invents no merge, carries no earlier prose, leads with the newest, and tags exactly what is new", () => {
  const rows = SCENARIOS.map((s) => compareScenarioPrompt(s, fakeMain));
  assert.equal(rows.length, 17);
  for (const r of rows) assert.deepEqual(r.checks.filter((c) => !c.ok), [], `${r.id}`);
  assert.equal(rows.find((r) => r.id === "S3").candidate.excerpts, 1);
  assert.equal(rows.find((r) => r.id === "S9").candidate.seen, "last seen, with the input snapshot");
  assert.equal(rows.find((r) => r.id === "S1").candidate.seen, "never seen a summary");
  const md = formatPromptReport(rows, { baselineRef: "abc1234", writerVersion: 3 });
  assert.match(md, /\| S1 A result just ended and a new task started \|/);
  assert.match(md, /All 17 scenarios × 9 checks hold\./);
});

test("promptReport: the checks catch what they are for — a lost decision, a lost routine, an invented merge, a leaked earlier summary, a wrong new-since tag", () => {
  const s8 = scenarioById("S8");
  const good = buildScenarioPrompt(s8, "current").text;
  assert.deepEqual(candidateChecks(s8, good).filter((c) => !c.ok), []);
  const failing = (s, text) => candidateChecks(s, text).filter((c) => !c.ok).map((c) => c.id);
  assert.ok(failing(s8, good.replace(s8.decisions[0].title, "")).includes("decisions kept"));
  const s7 = scenarioById("S7");
  assert.ok(failing(s7, buildScenarioPrompt(s7, "current").text.replace(s7.routines[0].name, "")).includes("scheduled context kept"));
  const s9 = scenarioById("S9");
  const text9 = buildScenarioPrompt(s9, "current").text;
  assert.ok(failing(s9, `${text9}\n${s9.seen.title}`).includes("no earlier prose"));
  assert.ok(failing(s9, text9.replace(/in the project: no/g, "in the project: yes")).includes("no merge invented"));
  assert.ok(failing(s9, text9.replace(/ · new since the owner last saw a summary/g, "")).includes("new-since tags"));
  // a message into an existing chat turned into "you started a new chat" is caught; a recorded chat start is fine
  const s3 = scenarioById("S3");
  const text3 = buildScenarioPrompt(s3, "current").text;
  assert.ok(failing(s3, text3.replace("you wrote to “Passkey login”", "you started a new chat “Passkey login”")).includes("new chat only on recorded evidence"));
  const s2 = scenarioById("S2");
  assert.deepEqual(failing(s2, buildScenarioPrompt(s2, "current").text), []);
});
