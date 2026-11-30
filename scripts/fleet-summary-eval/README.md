# Fleet project summary: relevance evaluation

On-demand evaluation of the Fleet → Projects summary writer (spec `docs/superpowers/specs/2026-11-30-project-summary-relevance.md` §9).
It is **not part of CI** and **promptfoo is not a dependency** (it runs through `npx`, pinned). It runs **on the box**, because it needs the box's
own model path; nothing in the repo calls a model in a test.

## What it does

- **17 scenarios** (`scenarios.mjs`, S1–S17 of the spec's table): the facts of a project at one instant. `build.mjs` turns each into the writer's prompt with
  the box's own builders (`buildTimeline`, `buildPrompt`), so what is measured is what ships.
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
# 1. BASELINE (once, before judging the new prompt): the OLD prompt must fail at least 3 of S1–S4
SUMMARY_EVAL_PROMPT=legacy \
PROMPTFOO_DISABLE_TELEMETRY=1 PROMPTFOO_DISABLE_UPDATE=1 PROMPTFOO_DISABLE_SHARING=1 \
  npx -y promptfoo@0.126.0 eval -c scripts/fleet-summary-eval/promptfooconfig.yaml --repeat 5 --no-cache
node scripts/fleet-summary-eval/report.mjs scripts/fleet-summary-eval/out/results.json --expect-baseline
cp scripts/fleet-summary-eval/out/results.json scripts/fleet-summary-eval/out/baseline.json

# 2. THE NEW PROMPT (the command of the spec)
PROMPTFOO_DISABLE_TELEMETRY=1 PROMPTFOO_DISABLE_UPDATE=1 PROMPTFOO_DISABLE_SHARING=1 \
  npx -y promptfoo@0.126.0 eval -c scripts/fleet-summary-eval/promptfooconfig.yaml --repeat 5 --no-cache
node scripts/fleet-summary-eval/report.mjs scripts/fleet-summary-eval/out/results.json
```

`report.mjs` exits 0 when it passed (with `--expect-baseline`: when the old prompt failed ≥ 3 of S1–S4), 1 when it failed, 2 on unreadable input. The results are written to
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

## Time and cost (estimates, not measured — nobody has run it yet)

- **85 writer calls** (a ~5,000-character prompt each, ~250 tokens back) on the Summary model, plus **440 short judge calls** (200 for the scenario runs, 240 for the
  calibration: 3 passes × 80 checks) on the stronger model — about 0.45 million tokens in all, roughly 0.3 million of them on the judge.
- About **15–20 minutes** at the default concurrency of 3 (the judge calls inside one run are sequential; the calibration runs once alongside the scenarios).
- At API list prices with an opus-class judge that is on the order of **$5**; on a subscription seat it counts against the plan's usage. Repeat runs cost the same (`--no-cache`).

## Files

| File | What |
|---|---|
| `promptfooconfig.yaml` | the 17 scenarios + the calibration test; one provider; results to `out/results.json` |
| `provider.mjs` | the promptfoo provider: one run of one scenario (or the calibration); `SUMMARY_EVAL_PROMPT=legacy` builds the old prompt |
| `scenarios.mjs` | S1–S17: facts, checks, one good and one bad sample answer each |
| `build.mjs` | scenario → the writer's prompt (box builders) / the old prompt's inputs |
| `legacyPrompt.mjs` | a verbatim copy of the pre-relevance prompt (origin/main `e70b9719`), used only for the baseline |
| `summarize.mjs` | the production path from prompt to stored answer + the code checks |
| `judge.mjs` | the judge's prompt, its reply parser, one check, the calibration |
| `models.mjs` | writer / judge choice |
| `report.mjs` | the verdict and its thresholds |
| `evalKit.test.mjs` | everything above that needs no model, with fake models (runs in `npm test`) |

Changing a scenario's facts or a sample answer means the judge must be re-calibrated — which every run does anyway.
