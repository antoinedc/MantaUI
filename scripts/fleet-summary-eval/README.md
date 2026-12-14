# Fleet project summary: relevance evaluation

On-demand evaluation of the Fleet → Projects summary writer (spec `docs/superpowers/specs/2026-11-30-project-summary-relevance.md` §9).
It is **not part of CI** and **promptfoo is not a dependency** (it runs through `npx`, pinned). It runs **on the box**, because it needs the box's
own model path; nothing in the repo calls a model in a test.

## What it does

- **17 scenarios** (`scenarios.mjs`, S1–S17 of the spec's table): the facts of a project at one instant. `build.mjs` turns each into the writer's prompt with
  the box's own builders (`activityInputsOf`, `runningInputsOf`, `buildPrompt`), so what is measured is what ships. A scenario's "you" on a task, or "Manta on
  its own", is what the box would hold: nothing (a task has no recorded origin); the owner's own words are only the scenario's recorded messages.
- **The baseline is current main's own prompt**, read from git at run time (`baseline.mjs`: `git show <BASELINE_REF>:src/server/projectSummaries.mjs`, written to the
  git-ignored `out/`), not a copy kept in the tree. `BASELINE_REF` is pinned to the main commit the branch was last merged with, so two runs compare the same two
  prompts; move it deliberately and say so. The checkout needs that commit (a full clone, or `git fetch origin main`).
- The writer is never given the text of an earlier summary; what the owner saw is only when, and the input snapshot of that summary (events after it are "new").
- Each scenario is run **5 times** through the production path (`summarize.mjs`): prompt → `generateTextStrict` on the box's **Summary model** → `parseAnswer` →
  mechanics checks and trimming → the four **code checks** (parses, limits after trimming, no mechanics, a phrase per running task). 17 × 5 = **85 writer calls**.
- Then each "must lead" / "must not claim" item is **one yes/no question** to a **judge model that is not the writer** (`judge.mjs`, CheckEval style). The judge sees the
  scenario's plain-sentence facts and the answer — never the writer's prompt.
- **Judge calibration** (the `calibrate` test): the judge first grades the 34 hand-written sample answers (one good, one bad per scenario) — three passes,
  once per run of the command. If it gets any of them wrong in any pass, the report says **JUDGE UNRELIABLE** and the run does not count.
- `report.mjs` computes the verdict from the recorded runs: code checks 100%; per scenario each "must lead" check ≥ 4 of 5 runs and each "must not" check 5 of 5; overall
  ≥ 90% of judge checks; a reliable judge.

## Run it (on the box, from a checkout with `npm ci` done)

```sh
cd <checkout>                      # the branch or commit under test
# 1. BASELINE (once, before judging the new prompt): current main's prompt must fail at least 3 of S1–S4
SUMMARY_EVAL_PROMPT=main \
PROMPTFOO_DISABLE_TELEMETRY=1 PROMPTFOO_DISABLE_UPDATE=1 PROMPTFOO_DISABLE_SHARING=1 \
  npx -y promptfoo@0.126.0 eval -c scripts/fleet-summary-eval/promptfooconfig.yaml --repeat 5 --no-cache
node scripts/fleet-summary-eval/report.mjs scripts/fleet-summary-eval/out/results.json --expect-baseline
cp scripts/fleet-summary-eval/out/results.json scripts/fleet-summary-eval/out/baseline.json

# 2. THE NEW PROMPT (the command of the spec)
PROMPTFOO_DISABLE_TELEMETRY=1 PROMPTFOO_DISABLE_UPDATE=1 PROMPTFOO_DISABLE_SHARING=1 \
  npx -y promptfoo@0.126.0 eval -c scripts/fleet-summary-eval/promptfooconfig.yaml --repeat 5 --no-cache
node scripts/fleet-summary-eval/report.mjs scripts/fleet-summary-eval/out/results.json
```

Case by case, main against the candidate: `node scripts/fleet-summary-eval/report.mjs scripts/fleet-summary-eval/out/results.json --compare scripts/fleet-summary-eval/out/baseline.json`
(PASS / FAIL per scenario on each side, what moved, and N/A — never a guess — where a side has no completed runs).

`report.mjs` exits 0 when it passed (with `--expect-baseline`: when main's prompt failed ≥ 3 of S1–S4 and the judge was reliable), 1 when it failed or the judge was unreliable, 3 when it is incomplete, 2 on unreadable input. The results are written to
`scripts/fleet-summary-eval/out/results.json` (git-ignored; promptfoo's own pass / fail per run is stricter than the thresholds — the verdict is the report's).
Both reports go in the PR.

## What it needs

| Need | How |
|---|---|
| The box's opencode on `127.0.0.1:4096` with a connected provider | the box user's own, running as `opencode-serve`; the password is read from `~/.manta/opencode-password` (nothing to export) |
| Run as the box user, from a checkout | `node_modules` installed (`npm ci`); it imports `src/server/opencode.mjs` |
| **Writer** model | the box's Summary model (`summaryModel` in `~/.manta/config.json`), or `SUMMARY_EVAL_WRITER=<provider>/<model>` |
| **Judge** model | the strongest other connected model by name (opus > gpt-6 sol/astra > gpt-5 > sonnet > gemini pro), or `SUMMARY_EVAL_JUDGE=<provider>/<model>`; it can never be the writer's own model |
| Network | promptfoo is fetched by `npx` (telemetry, update check and sharing are switched off); no scenario data leaves the box except to the two models |

The run does not write to the box's state, creates no durable session (Anthropic / OpenAI one-shots use the same hidden, deleted session the box's summary writer uses), and sends no
project data: the scenarios are invented.

## A failed call is not a wrong answer

Every model call (writer and judge) goes through one pacer and is **retried with backoff** (`retry.mjs`): an ordinary failure or an empty answer gets 5 tries over about
2 minutes; Manta's "could not reach its seat service … retrying" 503 (the server restarting) gets 8 tries over about 5 minutes; a 400 / 404 / 422 is not retried. A run whose call
still fails is **ERRORED**: promptfoo records it as an error row, it is left out of every count, and the report **refuses a verdict**:

```
Verdict: INCOMPLETE — 4 runs errored. No verdict is given: errored runs are not wrong answers. Run it again (after the box is healthy).
```

`report.mjs` exits **3** for incomplete (0 passed, 1 failed / judge unreliable, 2 unreadable). Same for the judge: a call that fails, or returns nothing or no JSON, is an errored check, and a calibration
with any of them is "calibration errored", never "judge unreliable". Only a model that answers badly (not JSON, a file name in the title, the wrong claim) is a failed run.

## Load: concurrency 1, a pause between calls

The run is ~525 one-off calls; a burst of them knocked the box over once. Defaults: promptfoo runs **one test at a time** and the provider lets **one model call at a time** through, with a **1.5 s pause** after
each. Override with `SUMMARY_EVAL_CONCURRENCY=<n>` and `SUMMARY_EVAL_PAUSE_MS=<ms>` (and `-j <n>` on the promptfoo command for its own concurrency). Don't raise them on a box that is also in use.

## Time and cost (estimates, not measured on a healthy box)

- **85 writer calls** (a ~5,000-character prompt each, ~250 tokens back) on the Summary model, plus **440 short judge calls** (200 for the scenario runs, 240 for the
  calibration: 3 passes × 80 checks) on the stronger model — about 0.45 million tokens in all, roughly 0.3 million of them on the judge.
- **About 45–75 minutes** per command at the defaults (525 calls × about 3–6 s each, plus the 1.5 s pause; more if the box has to be waited for). The earlier 13–17 minutes was concurrency 3 with most calls failing fast. Run the baseline and the new prompt
  one after the other, not together.
- At API list prices with an opus-class judge that is on the order of **$5**; on a subscription seat it counts against the plan's usage. Repeat runs cost the same (`--no-cache`).

## Files

| File | What |
|---|---|
| `promptfooconfig.yaml` | the 17 scenarios + the calibration test; one provider; results to `out/results.json` |
| `provider.mjs` | the promptfoo provider: one run of one scenario (or the calibration); `SUMMARY_EVAL_PROMPT=main` builds current main's prompt |
| `scenarios.mjs` | S1–S17: facts, checks, one good and one bad sample answer each |
| `build.mjs` | scenario → the writer's prompt (box builders) / the inputs of main's prompt |
| `baseline.mjs` | loads current main's prompt from git (pinned `BASELINE_REF`) |
| `summarize.mjs` | the production path from prompt to stored answer + the code checks |
| `judge.mjs` | the judge's prompt, its reply parser, one check, the calibration |
| `models.mjs` | writer / judge choice |
| `report.mjs` | the verdict and its thresholds (errored runs → incomplete); `--compare` main vs candidate |
| `promptReport.mjs` | no model: main's prompt against the candidate's for all 17 scenarios, and nine checks on the candidate's (decisions and scheduled context kept, no new chat invented, no merge invented, no earlier prose, new-since tags exact) — `node scripts/fleet-summary-eval/promptReport.mjs` |
| `retry.mjs` | retry with backoff, the pacer (concurrency / pause) |
| `evalKit.test.mjs`, `evalResilience.test.mjs` | everything above that needs no model, with fake models and a fake clock (run in `npm test`) |

Changing a scenario's facts or a sample answer means the judge must be re-calibrated — which every run does anyway.
