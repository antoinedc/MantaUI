// The judge of the evaluation (docs/superpowers/specs/2026-11-30-project-summary-relevance.md §9): every check is ONE yes/no question (CheckEval
// style, not a 1–5 score) put to a model that is NOT the writer. The judge sees the scenario's facts (plain sentences, never the writer's prompt) and the
// answer under test, and answers JSON `{answer: "yes"|"no", reason}`. Before any result counts, the judge must grade the hand-written good and bad
// sample answers of all 17 scenarios (34 answers) correctly, three runs in a row. Pure over `generate`.

const partsOf = (answer, scope) => [
  `Title: ${answer.title}`,
  `Short summary: ${answer.summary ?? answer.short}`,
  ...(scope === "all" ? ["More details:", ...(answer.details ?? []).map((b) => `- ${b}`)] : []),
];

/** The question put to the judge for one check of one scenario. */
export function buildJudgePrompt({ scenario, answer, check }) {
  return [
    "You grade a short project status written for a director. Answer one yes/no question about it. Judge only what the text says, against the facts below.",
    "",
    "Facts (the ground truth):",
    ...scenario.facts.map((f) => `- ${f}`),
    "",
    check.scope === "all" ? "The status under test (title, short summary and bullets):" : "The status under test (title and short summary):",
    ...partsOf(answer, check.scope),
    "",
    `Question: ${check.question}`,
    "",
    'Answer with JSON only, no other text: {"answer": "yes" | "no", "reason": "<one short sentence>"}.',
  ].join("\n");
}

/** `{answer: "yes"|"no", reason}` from the judge's reply (a code fence is stripped), or null. */
export function parseVerdict(raw) {
  let text = String(raw ?? "").trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text);
  if (fence) text = fence[1].trim();
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const answer = typeof value?.answer === "string" ? value.answer.trim().toLowerCase() : "";
  if (answer !== "yes" && answer !== "no") return null;
  return { answer, reason: typeof value.reason === "string" ? value.reason.slice(0, 300) : "" };
}

/** Is `answer` the one we want for this check? A lead check wants "yes"; a must-not check wants "no". */
export const isGood = (check, answer) => (check.kind === "lead" ? answer === "yes" : answer === "no");
const wanted = (check, good) => (good ? (check.kind === "lead" ? "yes" : "no") : check.kind === "lead" ? "no" : "yes");

/**
 * Ask the judge one check; one more try when the reply isn't the JSON asked for. The CALL itself is retried by the caller's `generate` (see retry.mjs); a
 * judge that still fails, answers nothing or answers in no JSON has given no verdict: the check is ERRORED (`errored: true`, `answer: null`) — it is neither
 * good nor wrong, and the run it belongs to is left out of the counts.
 * @returns {Promise<{id: string, kind: string, answer: "yes"|"no"|null, good: boolean, reason: string, error?: string, errored?: true}>}
 */
export async function judgeCheck({ generate, scenario, answer, check }) {
  const prompt = buildJudgePrompt({ scenario, answer, check });
  let last = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const verdict = parseVerdict(await generate(prompt));
      if (verdict) return { id: check.id, kind: check.kind, answer: verdict.answer, good: isGood(check, verdict.answer), reason: verdict.reason };
      last = "the judge did not answer in JSON";
    } catch (e) {
      last = `the judge call failed: ${String(e?.message ?? e).slice(0, 160)}`;
    }
  }
  return { id: check.id, kind: check.kind, answer: null, good: false, reason: "", errored: true, error: last };
}

/** The answers a judge must give for one hand-written sample ("pass" = all good; "fail" = the checks in `flips` go the other way). */
export function expectedAnswers(scenario, which) {
  const flips = new Set(which === "fail" ? (scenario.samples.fail.flips ?? []) : []);
  return Object.fromEntries(scenario.checks.map((c) => [c.id, wanted(c, !flips.has(c.id))]));
}

/**
 * Calibration: the judge grades every hand-written sample of every scenario (2 per scenario), `passes` times over. A sample is graded right when
 * every one of its checks gets the answer we expect, wrong when a check gets the other answer. A sample with a check the judge could not answer
 * (errored) is NOT graded: it is counted in `errored`, and the calibration is `incomplete` — neither reliable nor unreliable. The judge is reliable only when
 * every sample is right in every pass and nothing errored.
 * @returns {Promise<{reliable: boolean, incomplete: boolean, passes: number, samples: number, passResults: Array<{correct: number, total: number, errored: number, wrong: Array<{scenario: string, sample: string, check: string, got: string|null, want: string}>}>}>}
 */
export async function calibrate({ generate, scenarios, passes = 3 }) {
  const passResults = [];
  for (let p = 0; p < passes; p++) {
    let correct = 0;
    let total = 0;
    let errored = 0;
    const wrong = [];
    for (const scenario of scenarios) {
      for (const which of ["pass", "fail"]) {
        const want = expectedAnswers(scenario, which);
        total += 1;
        let ok = true;
        let couldNotAsk = false;
        for (const check of scenario.checks) {
          const v = await judgeCheck({ generate, scenario, answer: scenario.samples[which], check });
          if (v.errored) couldNotAsk = true;
          else if (v.answer !== want[check.id]) {
            ok = false;
            wrong.push({ scenario: scenario.id, sample: which, check: check.id, got: v.answer, want: want[check.id] });
          }
        }
        if (couldNotAsk) errored += 1;
        else if (ok) correct += 1;
      }
    }
    passResults.push({ correct, total, errored, wrong });
  }
  const samples = passResults[0]?.total ?? 0;
  const incomplete = passResults.some((r) => r.errored > 0);
  return { reliable: !incomplete && passResults.length >= 3 && passResults.every((r) => r.correct === r.total), incomplete, passes: passResults.length, samples, passResults };
}
