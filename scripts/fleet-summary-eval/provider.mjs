// The promptfoo provider of the Fleet project-summary evaluation (docs/superpowers/specs/2026-11-30-project-summary-relevance.md §9).
//
// One call = one run of one scenario through the PRODUCTION path: the box's `buildPrompt` → `generateTextStrict` on the box's Summary model → `parseAnswer`
// → mechanics + trimming → code checks, then every yes/no check put to the judge (a different, stronger model). The test named `calibrate` instead
// makes the judge grade the 34 hand-written sample answers (three passes, run once per process) and says whether it can be trusted.
//
// It must run ON THE BOX (it talks to the box's opencode on 127.0.0.1:4096 with the password in ~/.manta/opencode-password) from a checkout whose
// `npm ci` is done. `SUMMARY_EVAL_PROMPT=main` builds the prompt CURRENT MAIN ships (read from git, `baseline.mjs`): the baseline. Its only write is that
// module, into the git-ignored `out/`.

import { readFileSync } from "node:fs";
import { loadBaseline } from "./baseline.mjs";
import { buildScenarioPrompt, scenarioInput } from "./build.mjs";
import { calibrate, judgeCheck } from "./judge.mjs";
import { resolveModels } from "./models.mjs";
import { pacerFromEnv, retrying } from "./retry.mjs";
import { SCENARIOS, scenarioById } from "./scenarios.mjs";
import { summarize } from "./summarize.mjs";

const refText = (m) => `${m.providerID}/${m.modelID}`;

/** The box's opencode client and the two models, read once per process (only when a run really needs them). */
export function realContext(mode = "current") {
  return (async () => {
    const oc = await import("../../src/server/opencode.mjs");
    const { statePath } = await import("../../src/shared/paths.mjs");
    let config = null;
    try {
      config = JSON.parse(readFileSync(statePath("config.json"), "utf-8"));
    } catch {
      config = null; // no config: SUMMARY_EVAL_WRITER must name the writer
    }
    const { writer, judge } = resolveModels({ models: await oc.listModels(), config, env: process.env });
    // every model call (writer and judge alike) goes through ONE pacer (concurrency 1, a pause after each; SUMMARY_EVAL_CONCURRENCY / SUMMARY_EVAL_PAUSE_MS
    // override) and is retried with backoff; a call that still fails surfaces as a ModelCallError, i.e. an ERRORED run, never a wrong answer
    const pacer = pacerFromEnv(process.env);
    const on = (m) => retrying(pacer.wrap((instruction) => oc.generateTextStrict({ instruction, model: { providerID: m.providerID, id: m.modelID } })));
    return { writer, judge, writeWith: on(writer), judgeWith: on(judge), baseline: mode === "main" ? await loadBaseline() : null };
  })();
}

/**
 * @param {{loadContext: () => Promise<{writer: object, judge: object, writeWith: Function, judgeWith: Function, baseline?: object|null}>, mode?: "current"|"main"}} deps
 *   everything that touches a model is behind `loadContext`, so the whole run is testable with fakes
 */
export function createFleetSummaryProvider({ loadContext, mode = "current" }) {
  let ctxPromise = null;
  let calibrationPromise = null;
  const context = () => (ctxPromise ??= loadContext());
  return {
    id: () => "fleet-summary-eval",
    async callApi(_prompt, context_) {
      const scenarioId = String(context_?.vars?.scenario ?? "");
      const scenario = scenarioId === "calibrate" ? null : scenarioById(scenarioId);
      if (scenarioId !== "calibrate" && !scenario) return { error: `unknown scenario "${scenarioId}"` };
      try {
        const ctx = await context();
        const models = { writer: refText(ctx.writer), judge: refText(ctx.judge) };
        if (!scenario) {
          calibrationPromise ??= calibrate({ generate: ctx.judgeWith, scenarios: SCENARIOS, passes: 3 });
          const calibration = await calibrationPromise;
          if (calibration.incomplete) {
            const n = calibration.passResults.reduce((a, p) => a + p.errored, 0);
            return { error: `errored: the judge calibration is incomplete (${n} sample gradings could not be asked; the judge's calls failed)` };
          }
          return { output: JSON.stringify({ scenario: "calibrate", mode, models, calibration, pass: calibration.reliable }) };
        }
        const prompt = buildScenarioPrompt(scenario, mode, { baseline: ctx.baseline ?? null });
        const runningTasks = scenarioInput(scenario).running.length;
        const done = await summarize({ prompt: prompt.text, generate: ctx.writeWith, runningTasks });
        // a writer call that still failed after its retries: the RUN is errored (an error row for promptfoo, left out of the counts), not a wrong answer
        if (done.errored) return { error: `errored: ${done.error}`.slice(0, 300) };
        const judged = [];
        if (done.answer) for (const check of scenario.checks) judged.push(await judgeCheck({ generate: ctx.judgeWith, scenario, answer: done.answer, check }));
        const failedJudge = judged.find((j) => j.errored);
        if (failedJudge) return { error: `errored: ${failedJudge.error}`.slice(0, 300) };
        const pass = done.codeChecks.every((c) => c.ok) && judged.length === scenario.checks.length && judged.every((j) => j.good);
        return { output: JSON.stringify({ scenario: scenario.id, mode, models, ...(ctx.baseline ? { baselineRef: ctx.baseline.ref } : {}), promptChars: prompt.text.length, answer: done.answer, error: done.error, codeChecks: done.codeChecks, judge: judged, pass }) };
      } catch (e) {
        return { error: String(e?.message ?? e).slice(0, 300) };
      }
    },
  };
}

/** What promptfoo loads (`file://…/provider.mjs`): the real box, `SUMMARY_EVAL_PROMPT=main` for the baseline. */
export default class FleetSummaryProvider {
  constructor() {
    const mode = process.env.SUMMARY_EVAL_PROMPT === "main" ? "main" : "current";
    this.inner = createFleetSummaryProvider({ loadContext: () => realContext(mode), mode });
  }

  id() {
    return this.inner.id();
  }

  callApi(prompt, context) {
    return this.inner.callApi(prompt, context);
  }
}
