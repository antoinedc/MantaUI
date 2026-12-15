# Unhobbling audit of Manta's harness (2026-12-09)

Source of the guidance: Anthropic, "Unhobbling agent harnesses" (https://claude.dev/blog/unhobbling-agent-harnesses/, 2026-12-08).
Audit commands: `prompt-audit` and `harness-audit` of the `claude-api` skill, **pinned at anthropics/skills commit
`c82f95bc9d46711013adb11f692bcd915f559ce0`** (2026-12-04, "Update claude-api skill: harness audit, vision, and SDK
examples"; files `skills/claude-api/shared/prompt-audit.md` and `shared/harness-audit.md`). The copy of the skill on this box
(`~/.claude/skills/claude-api`) is a single `SKILL.md` without them, so the two guides were fetched at that commit and followed
by hand, step by step (no `/claude-api` command exists on this box to run them).

## Status in one paragraph

The audit, the proposed rewordings and the before/after measurement are done: all 10 tasks × 2 variants × 3 repeats = 60 runs,
Sonnet 5.5 on a disposable VM, scored blind by `voskaai/default` on this box. The lead-brief rewording (F-04) is **adopt**
(cheaper, same routing score and pass rate); the guidance and job-prompt rewordings (F-03, F-10, F-11, F-12 guidance part) are **hold**
(research score and pass rate came out lower, coding score nominally lower). A later re-run (section "Re-run to settle the research drop")
found the research drop inside the noise floor and not reproduced in a second batch; the rule still says hold. Nothing was shipped: the revised texts are in
`scripts/audit/unhobbling/variants/` and are used only by the eval. Total model spend $26.55 (below), plus $7.43 for the re-run.

## Scope and assumptions

- Target model: the Claude generation Manta runs its agents on (Sonnet/Opus 5.x class); the post's findings are about it.
- Audited: `docs/opencode-tools/GUIDANCE.md` (what a box's global `~/.config/opencode/AGENTS.md` receives), the lead brief
  (`src/server/agentTemplates/manta/agent.md` + `MECHANICS`/`buildLeadBrief` in `src/server/agents.mjs`), the Dev, Architect and
  Manta templates and the Architect's two skills, the 76 tool definitions of the V2 plugin (`docs/opencode-plugins-v2/manta/tools`),
  the job prompt (`buildJobPrompt`, `src/server/delegate.mjs`), the research base block (`src/server/researchBlock.mjs`), the
  autonomy block (`src/server/autonomy.mjs`), the handoff note (`docs/opencode-plugins-v2/manta-optimizer/lib/handoff-note.ts`),
  the plugin registration (`docs/opencode-plugins-v2/manta/index.ts`), the repo's own `AGENTS.md`, and the delegate limits.
- **Not read:** `~/.manta/agents/*` (outside this job's permissions): the agents' instruction files were audited through the
  templates the server ships; agents the user created or the Architect changed were not seen. The user's own
  `~/.config/opencode/AGENTS.md` was audited from the copy in this job's system prompt.
- Credential files, `.env`, agent settings and MCP files: not read.
- No session transcripts were readable (box databases are outside this job's permissions). "Real past tasks" therefore come from
  the git history (four real fixes, with their real tests), the 38 hand-written cases of `docs/agents/lead-routing-eval.jsonl`, and
  two research questions asked in this very audit. Provenance per task is in `scripts/audit/unhobbling/tasks.jsonl`.

## What it costs before the user types anything (measured, no model)

`node --experimental-strip-types scripts/audit/unhobbling/measure-static.mjs`; tokens ≈ bytes / 4 (the repo's own convention).

| surface | baseline | ≈tokens | revised | ≈tokens | change |
|---|---|---|---|---|---|
| GUIDANCE.md (synced into every box's global AGENTS.md) | 39.9 KB | 10,218 | 16.4 KB | 4,189 | -59% |
| lead brief, team dev (every led chat) | 14.4 KB | 3,680 | 11.3 KB | 2,900 | -21% |
| lead brief, team dev+architect+seo | 15.3 KB | 3,913 | 12.2 KB | 3,133 | -20% |
| job opening prompt boilerplate (per background job) | 1.1 KB | 279 | 1.2 KB | 319 | +14% (adds the problem-report line) |
| repo AGENTS.md (every agent session working in this repo) | 338.8 KB | 86,729 | — | — | not revised (F-02) |
| tool definitions, 76 tools (every session) | 108.4 KB | 27,751 | — | — | not revised (F-01) |

Tools every session carries but one kind of session uses: Architect-only 32.4 KB (30% of the tool bytes), CTO 10.1 KB (9%).
A Manta-led chat in a project therefore starts with roughly 28K (tools) + 10K (global guidance) + 4K (lead brief) tokens, and a
Dev task in this repo adds 87K for `AGENTS.md`, before any work. Caching makes the repeat cheap, not free, and it all counts
against the context window.

## Findings

Confidence per `prompt-audit.md` Step 5. "Tag" is the post's anti-pattern name. Action `keep` rows are boundaries or already-right
design, recorded so nobody removes them later.

| id | where | anti-pattern (tag) | expected effect | proposed fix | conf. |
|---|---|---|---|---|---|
| F-01 | `manta/index.ts:37-58` (`codemode:false`, 76 tools in every session) | Every tool loaded in every session (H1; narrow/overlapping tools) | ≈28K tokens on every request; 39% of it is Architect/CTO-only tools a normal chat never calls | **rewrite (harness)**: expose Architect, CTO and Mac-only tools only to the sessions that use them (per-agent tool rules or a per-session tool transform); not applied: needs the runtime to check that Architect/CTO sessions keep their tools. Measure per-request tokens before/after | medium |
| F-02 | `AGENTS.md` (339 KB, 67 lines citing `BET-` tickets, "Origin (date)" narratives) | History narratives, volatile specifics, verbose instruction file (Group 2); **stale fact**: `AGENTS.md:1276` says the job cap is five, `delegate.mjs:147` `MAX_RUNNING_JOBS = 10` and GUIDANCE says ten | 87K tokens in every agent session in this repo; subsystem design notes the task never touches | **rewrite**: a ~20 KB core (layout, build and test, the hard rules: never stub a control, no unapproved controls, sandboxed tests, 500-body contract) plus per-area files read on demand; fix the cap to ten. Owner decision: it is the project's authoritative doc | high (stale fact), medium (size) |
| F-03 | `GUIDANCE.md` | Tool names and signatures duplicated in prose beside the real tool list (Group 3); developer install notes the model can't use ("Install/update is a COPY, never a symlink" ×7, the whole "Shared auth module" section); incident IDs (BET-867, BET-1330, BET-1390, "spec §6.9"); two widget sections | -59% (23.5 KB / 6K tokens) in every session of every box | **rewrite**: `variants/GUIDANCE.revised.md` keeps every behaviour rule and its reason; drop the install and history text. Adopting needs `guidance-history.mjs` and `GUIDANCE.retired` for the dropped heading | high |
| F-04 | `manta/agent.md:15-18`, `agents.mjs:983-984`, `agents.ts:129` (agent_handoff), `agent_change` description | Patch accretion: the Architect-consult and charter rules written four times | -20% of the lead brief; no disagreement today, but four copies drift | **rewrite**: say it once (`variants/manta-agent.revised.md`, `variants/mechanics.revised.md`); needs the lead-routing eval (R4) | medium |
| F-05 | `agents.mjs:983`, `agents.ts:129` ("in this same turn … do not wait") | Standing delegation (Mis-calibrated sub-agents): scoped, with skip conditions, so not a fan-out mandate | unknown; a consult costs a full Architect task | **flag**: keep; measure with `scripts/agents/proactive-routing-eval.mjs` how often the consult changes the outcome | low |
| F-06 | `agent_propose` (`agents.ts:320-377`: admission table, fit check, problem, trial verdict per run, skill search), `RUNS_PER_CASE = 2` | Required verification and review steps (Verification rituals / Redundant review steps) | Architect rounds are the costliest tasks (trials copy the repo, two runs per case) | **measure**: cost per Architect task and the rate at which a trial verdict ever fails; the gates protect the user's agents (an approval boundary), so keep them until the data says which are redundant. Candidate: one run per case | medium |
| F-07 | `architect/agent.md` (16.8 KB, 8+ numbered steps), `skills/authoring` (18 KB), `skills/research` (10.6 KB) | Fixed process guidance | long instructions for one agent | **rewrite via the Architect** (it is an agent file): goal, completion criteria (what the server checks), keep the order only where the server enforces it. Example below | low |
| F-08 | `manta-optimizer/lib/handoff-note.ts:47-95` | A hand-built budget countdown ("Context: 142k of a 200k working budget") pushed as a **user-role message** at 70% and 90% (Budget countdowns; user text in the wrong place); the "budget" is Manta's handoff budget, not the model's window | may wrap up early or read the note as the user's words | **measure**: share of sessions that hand off at the 70% note and how many stopped mid-task; alternative: say once that handoff exists, no countdown | medium |
| F-09 | `delegate.mjs:265-269` (job prompt "stopped after 4h … 15 minutes with no progress"), `delegate.ts:30-32` (elapsed, time left, quiet) | — | the real limits are already shown to the job and to the lead | **keep**. No elapsed-time clock added: no latency target is stated | high |
| F-10 | `delegate.mjs:271-280` (job prompt) | No channel to report a broken task or environment in an unattended run ("Worth adding", harness-audit) | problems surface in the final result instead of staying hidden | **add** one sentence to the Progress paragraph: report it as a milestone naming what is broken, never a secret (in `variants.mjs`, revised job prompt) | medium |
| F-11 | `delegate.mjs:271` ("At each plan step call progress_report") | A required call per step | one tool call per step on every job | **rewrite** to "keep them current as the plan changes" (same revised paragraph); the label is shown in the UI, so it stays | low |
| F-12 | tools: `handoff.ts:46,48` (NEVER, MUST), `serve-page.ts:19`, `delegate.ts:111`, `widget.ts:19`, `secrets.ts:18`; GUIDANCE (6 caps, 55 never/always/must); repo `AGENTS.md` (19 caps) | Boosters | small: the harness is already restrained (6 capitalised words across 76 tool definitions) and most carry a reason | **rewrite** the handoff and serve-page ones to plain wording with the reason (examples below); GUIDANCE variant already does. **keep** the secrets rule, with its reason | low |
| F-13 | `delegate.ts:43-68` ("THE way to hand work to another agent", "Prefer it over driving opencode sessions yourself …") | Scolding cross-reference / behaviour in a tool contract (Group 3); the same table appears in GUIDANCE and AGENTS.md | none measurable | **rewrite**: the contract in the description, the routing table in one place. V1/V2 twins change together | low |
| F-14 | `researchBlock.mjs:26-56` (`SEARCH_FIRST` + `RESEARCH_GUIDANCE`) | Two blocks of every agent's base prompt say the same things (check the library first: `SEARCH_FIRST` 2 and `RESEARCH_GUIDANCE` bullets 1-2; save with a shelf life: `SEARCH_FIRST` 6 and `RESEARCH_GUIDANCE` bullets 2 and 4); "save what you learned" is a step on every research | one extra save call per research; duplicated text | **rewrite**: one block; "save when a later task would reuse it". **keep** the privacy rule (`SEARCH_FIRST` 5, a boundary) | medium |
| F-15 | `agentTemplates/dev/agent.md` | — | names its checks ("a check that did not start … does not count"), keeps the boundary (never merge, no destructive commands) | **keep**, no change | high |
| F-16 | `autonomy.mjs:68-115` ("When to ask the user") | Approval gates | — | **keep**: a user-set boundary with named kinds; the rest of the text is context | high |
| F-17 | job prompt ("never merge, never force-push, never touch any other checkout"), `lead.ts:23` fallback, webGuard, secrets-by-reference | — | — | **keep**: real boundaries (safety, secrets, merging, approvals) | high |
| F-18 | `delegate.mjs` / `delegate.ts`: 4 h ceiling, 15-minute stall, `maxDurationMinutes`, extend to 12 h | Hidden or undersized limits (H3) | none: limits are visible to the job and the lead, extendable and recorded as time-limit / stalled | **keep**; **measure** the share of jobs ended by `time-limit` or `stalled` (the evidence log `~/.manta/delegate-liveness.jsonl` already has it) | medium |

Counts: Group 1 (prompt text): F-03, F-04, F-10, F-11, F-12, F-14; Group 2 (instruction files): F-02, F-07; Group 3 (tools): F-12, F-13;
Group 4 / harness: F-01, F-05, F-06, F-08, F-18. Kept on purpose: F-09, F-15, F-16, F-17.

## What was changed on this branch

- `scripts/audit/unhobbling/` — the eval (below) and the **revised texts**, not shipped.
- `src/server/agents.mjs` — `buildLeadBrief` takes an optional `mechanics` text so the eval can compare a rewording; production
  passes none and gets the same bytes (test in `src/server/agents.test.mjs`).
- Nothing else that ships changed.

## The eval

`scripts/audit/unhobbling/` (`eval.mjs`, `harness.mjs`, `runners.mjs`, `evalCore.mjs`, `variants.mjs`, `tasks.jsonl`).

- **Tasks (10).** R1–R4: the 38 lead-routing cases in four groups (answer, hand off, ask/agent edit, Architect on the team), one-shot
  under each variant's real lead brief. C1–C4: four real fixes from the history (PR #1599, #1662, #1607, #1584). The agent gets a
  worktree at the commit **before** the fix and the task text; the real fix's own tests are laid over its work only afterwards and
  are the pass/fail check (`--verify-tasks` confirmed each one fails at the parent and passes at the fix: C1 146/1 → 147/0, C2 0/1 → 20/0,
  C3 109/2 → 111/0, C4 128/4 → 132/0). S1–S2: two research questions with an answer key.
- **Variants.** `baseline` = what ships; `revised` = GUIDANCE, lead brief and job prompt rewordings above. Tool descriptions, the roster,
  the autonomy rules and the Dev template are identical in both. The eval puts the guidance text at the top of the task message, an
  approximation of its place in the system prompt.
- **Runs.** 3 per task and variant (60 runs). The **tasks run on the disposable VM** against the direct Anthropic API
  (`run-vm.sh` → `tasks.json`); the **judge runs on this box** (`eval.mjs --judge-tasks`) through the box's own OpenCode, so the VM
  needs no judge credential. The VM meter prices task requests from provider-reported usage. The table shows wall time and flags incomplete runs.
- **Scoring.** Coding: the real tests (0.7) + a blind judge (0.3). Routing: accuracy. Research: judge against the key. One judge
  scores a whole run (`voskaai/default`, never mixed within a task kind); it is a different provider than the runner (the judge step
  refuses otherwise), sees only an opaque id, the task and the work (no variant, run number or cost), in shuffled order, with the
  words "baseline"/"revised" masked. Judge calls retry dropped connections and unusable (non-JSON, out-of-range) verdicts up to 3
  attempts, and a smoke check refuses a judge that does not score a right answer ≥7 and a wrong one ≤3. Cost per **passed** task is reported, and a change smaller than the gap between the two baseline runs of a
  task is called "within noise" (prompt-audit Step 7).
- **Spend guard.** The $40 cap covers preflight and task model calls on the VM; the meter reserves cost before sending a request.
  The box judge's gateway reports no usage, so **judge spend is not metered** (see Results). Startup also stops if the first three
  benchmark runs all fail with the same non-transient error.
- **Estimate for the task runs** (assumptions in `eval.mjs`): low $18.24, central $44.40, high $109.20. The measured task cost was lower
  than the central estimate (coding runs cost about $0.45 each, not $1.20).
- **Tested:** 33 tests with fakes (`node --test scripts/audit/unhobbling/*.test.mjs`): the spend cap, blinding, aggregation, noise
  floor, worktree lifecycle, hidden tests laid over the work only after it, the task/judge split (records survive a JSON hand-off and
  score the same as one process) and the judge's retries. The live run confirmed the shape of opencode's message records.

### Results

Task model `anthropic/claude-sonnet-5-5` (VM, direct API). Judge `voskaai/default` (box OpenCode) for every coding and research run:
36 judged, 0 unscored, 0 judge retries needed. Routing is scored by accuracy and needs no judge. Task retries: 0 across 60 runs.
Baseline = shipped text, revised = the rewordings.

| Kind (what it exercises) | Runs/variant | Cost/run base → rev | Score base → rev | Pass rate base → rev | $/pass base → rev | Verdict |
|---|---:|---|---|---|---|---|
| Routing R1–R4 (lead brief, F-04) | 12 | $0.13 → $0.11 (-17%) | 1.00 → 1.00 | 1.00 → 1.00 | $0.13 → $0.11 | cheaper; the harness table says "within noise" because the cost gap ($0.02) equals the noise floor |
| Coding C1–C4 (guidance + job prompt: F-03, F-10–F-12) | 12 | $0.48 → $0.46 (-4%) | 0.65 → 0.62 | 0.50 → 0.50 | $0.97 → $0.93 | within noise |
| Research S1–S2 (guidance: F-03) | 6 | $0.10 → $0.09 (-11%) | 0.82 → 0.75 | 0.83 → 0.67 | $0.12 → $0.13 | quality regressed (score -0.07 against a 0.06 noise floor; 1 pass fewer of 6) |

Per task (score over the 3 repeats; passes of 3): R1–R4 3/3 and 1.00 in both variants. C2 1.00 → 0.93 (3/3 both: judge part only), C4 1.00 → 1.00 (3/3 both),
**C1 0.30 → 0.30 and C3 0.28 → 0.26 (0/3 both: Sonnet did not pass the real fix's tests in either variant)**, S1 0.97 → 0.97 (3/3 both),
S2 0.67 → 0.53 (2/3 → 1/3; single runs range 0.3–0.9 within one variant).

**Noise floor** (mean gap between the two baseline runs of one task): $0.02 per run, score 0.06. The research difference rests on S2 alone
(S1 is identical) and S2 varies from 0.3 to 0.9 between repeats of the same variant, so it is a small sample, not proof of harm; under
the adopt rule it still counts as lower. The coding score gap (-0.03) is inside the noise floor and the tests passed identically
(6 of 12 both), so the revised text did not change whether the fix worked; it is held only because the rule requires score and pass rate not lower.
**Retries:** 0 task retries, 0 judge retries.

**Judge.** `voskaai/default` is an OpenAI-compatible endpoint (api.voska.org) that the box's OpenCode lists as a model named "default"; it
followed the scoring format on every call and separated a right from a wrong answer in the smoke check (10/10 vs 0/10), so no fallback to DeepSeek
was used and the judge was never mixed within a kind. Its model family is not published; asked, it answered that OpenAI trained it
(a self-report, weak evidence). Nothing suggests it is a Claude model, so the judge is probably a different family from the task model. Not verified.
**Weakness:** the judge's identity and version are unknown and not pinned (the endpoint's "default" can change), and it scores 30% of a
coding run and all of a research run, so research differences carry the most judge uncertainty. 2 artifacts contained a variant word, masked before judging.

**Spend.** Task model spend, metered on the VM: **$26.55** = $0.46 (the 4-run R1/S1 end-to-end proof, not in the table) + $14.68 (the full run's first pass:
$3.90 routing/research that is in the table, $10.77 on 24 coding runs discarded, see below, and the $0.015 preflight) + $11.41 (the coding rerun). Everything
else: the judge on the box is **unmetered** (its gateway returns no usage; ~64 short calls), and Freestyle compute is separate from the model meter.
Earlier attempts, not in the $26.55: $0.01451 (the Sonnet smoke call; the OpenAI judge's $0.876 reservation was never a confirmed charge). The $40 cap held.

**What went wrong on the way (and was fixed).** In the first full pass the 24 coding runs failed after the agent finished: the runner's own
`git add` ran as root in a directory owned by the unprivileged user, and git refused ("dubious ownership"). Those runs are
infrastructure failures, not observations; all 24 were discarded (the 4 that happened to complete too, for a uniform setup) and the
coding half was rerun on a fresh VM after `git config --system safe.directory '*'` in the VM setup (`run-vm.sh`, commit after `8b485351`).
Routing and research from the first pass are in the table. Both VMs were deleted by the launcher's trap ("Cleaned up …" in each log).

Commands: `bash scripts/audit/unhobbling/run-vm.sh <dir>` (all tasks; `--only C1,C2,C3,C4` for a subset), merge the `out/tasks.json` files'
`runs` by hand if run in pieces, then `node scripts/audit/unhobbling/eval.mjs --judge-tasks <tasks.json> --judge-model voskaai/default --out results.json`.

### Re-run to settle the research drop (2026-12-09)

Question: is the research drop (0.82 → 0.75, pass 0.83 → 0.67, resting on S2) real? Re-ran S2, S1 and C2, both variants, same setup
(Sonnet 5.5 on a Freestyle VM, direct API meter; blind judge `voskaai/default` on the box; judge smoke 10/10 vs 0/10 each time).
Runs are interleaved by variant, so within a batch both variants see the same day's web. All 4 VMs were deleted by the launcher's trap
(`freestyle vm list` shows none).

**Baseline pinned to the original text.** The runs used the eval at commit `0c390758` (the one the first run used). On current `main` the
`baseline` variant is no longer the pre-revision guidance: `docs/opencode-tools/GUIDANCE.md` was trimmed from 40.9 KB to 22.2 KB by #1844 and later
changes, after the first run. The job-prompt paragraph that F-10/F-11 reword is unchanged on `main`, so only the guidance half drifted. The
shipped lead brief already carries the F-04 handoff text (not exercised by these tasks).

| Task | Variant | Runs | Score mean ± sd (min–max) | Pass rate | $/run |
|---|---|---:|---|---|---|
| S2 | baseline | 22 | 0.59 ± 0.22 (0.3–0.9) | 11/22 = 0.50 | $0.097 |
| S2 | revised | 22 | 0.54 ± 0.23 (0.3–0.9) | 7/22 = 0.32 | $0.104 |
| S1 | baseline | 6 | 0.91 ± 0.04 (0.85–1.0) | 6/6 | $0.022 |
| S1 | revised | 6 | 0.97 ± 0.04 (0.9–1.0) | 6/6 | $0.014 |
| C2 | baseline | 3 | 0.98 ± 0.03 (0.94–1.0) | 3/3 | $0.485 |
| C2 | revised | 2 | 1.00 ± 0.00 | 2/2 | $0.455 |

(Pass = judge score ≥ 0.7, as before. sd is the population sd over the repeats.)

- **S2 came in two batches with a different level.** Batch 1 (12 per variant): baseline 0.71, revised 0.56, pass 9/12 vs 4/12 (permutation p ≈ 0.05
  one-sided). Batch 2 (10 per variant, run later): baseline 0.44, revised 0.51, pass 2/10 vs 3/10, the other way round. Same code and prompts; the
  level moved by 0.27 between batches (cause not investigated; the live web and the agent's choice of what to read are the likely sources). Pooled,
  the gap is -0.05 (bootstrap 95% interval -0.18 to +0.09; permutation p = 0.23 one-sided, 0.46 two-sided, stratified by batch; Fisher on
  pass rate p = 0.36).
- **Noise floor for S2:** two runs of the *same* variant differ by 0.26 on average (all pairs of the 22 baseline runs; 0.25 for revised),
  and single runs range 0.3–0.9. The pooled gap (0.05) and the earlier gap (0.07) are both a fraction of that. The earlier "0.06" floor came from two
  baseline runs per task and was too small for S2.
- **Combined with the first run** (S2: 3 + 22 per variant; S1 3 + 6): S2 0.60 → 0.54, pass 13/25 → 8/25; all research (S1+S2, 34 runs
  each) 0.68 → 0.65, pass 22/34 → 17/34. The research gap is -0.03 in score, well inside the S2 noise; the pass-rate gap (5 runs of 34) is not
  significant (Fisher p ≈ 0.25 on S2, 25 runs each).
- **Answer content, not just scores:** the commit title ("harness audit, vision, and SDK examples") appeared in 11 of 22 baseline S2 answers and
  7 of 22 revised ones; most answers in both variants say they read only the `SKILL.md` part of the diff. The agent's choice of which page to read
  (commit page, `.diff`, directory listing) decides the score more than the guidance does.
- **Coding (C2):** tests pass in every run of both variants; only 5 of the 8 planned C2 runs finished because the eval's spend guard reserves
  $5.28 before each next coding run and the remaining room under the $8 cap was smaller than that, so the last three never started (no money
  spent on them). With the first run's C2 (1.00 → 0.93, 3/3 both) the combined C2 is 0.99 (6 runs) vs 0.96 (5 runs), pass 6/6 vs 5/5, cost -6%: no
  difference.

**Verdict.** The research drop is **not shown to be real**: it does not exceed the noise floor, it appeared in one batch and reversed in the other,
and S1 (the other research task) went the other way (0.91 → 0.97). It is not shown to be absent either: a true 0.05–0.1 loss on S2 cannot be told
from noise with 22 runs per variant, and the pass counts still point the same way (7 vs 11 of 22).

**Spend.** Task-model spend, metered on the VMs: **$7.43** = $1.39 (S2+S1 × 6) + $1.24 (S2 × 6, second VM in parallel) + $2.74 (C2, 5 runs) + $2.06 (S2 × 10 more). Each
VM's first smoke call ($0.0145) is included. Two launches that died before running anything cost $0 (the first C2 VM was killed with my shell,
and a parallel S2 VM stopped at the spend guard with a $4 cap). The judge on the box is unmetered. This is above the ~$5 approved and under the
$8 hard cap; the last S2 batch ($2.06) was the part that went past $5. Running total of the whole audit: $26.55 + $7.43 = **$33.98**.

**Per finding: adopt or hold** (rule: adopt only where cost is lower or within noise, and score and pass rate are not lower):

| Finding | Tested by | Decision | Why |
|---|---|---|---|
| F-04 lead brief / `mechanics` rewording | routing, all 38 cases | **Adopt** | -17% cost and 100% accuracy in both variants (12 of 12 runs each, 38 cases per repeat). The `mechanics` text is adopted as the shipped lead-brief handoff section and its shipped-wording tests are updated; the revised `manta/agent.md` body measured with it is adopted in #1878 |
| F-03 global guidance (-59% against the text the eval used; -25% against today's 22 KB `main`) | research + coding | **Hold** (by the rule; see re-run) | re-run: the research drop is inside the noise floor (S2 0.59 → 0.54, pass 11/22 → 7/22; all research 0.68 → 0.65 over 34 runs each; reversed between batches), so it is not shown to be real, but score and pass rate are still nominally lower, so the rule as written says hold. The tested baseline is no longer `main`'s guidance, so an adopt needs the revision re-based on the current text first |
| F-10 problem-report line, F-11 progress cadence (job prompt) | coding only, bundled with F-03 | **Hold** (by the rule) | cannot be separated from the guidance rewording in this eval; re-run C2 (5 runs): tests pass in all, score 0.98 → 1.00, cost -6%; the job prompt on `main` is unchanged since the test |
| F-12 emphatic wording, guidance part | bundled with F-03 | **Hold** (by the rule) | same bundle |
| F-12 tool-description part, F-13, F-14 | not in the eval | **Hold** | no measurement |
| F-01, F-02, F-05–F-08 | not in the eval | **Hold** | harness or documentation changes the eval cannot isolate |
| F-09, F-15–F-18 | — | **Keep** | boundaries and already-right design |

**Recommendation after the re-run.** Same rule, so F-03 / F-10 / F-11 / F-12-guidance stay **hold**: the revised arm is nominally lower on research
score (-0.05 on S2) and pass rate (7 vs 11 of 22), even though neither gap is distinguishable from noise. The hold is now "not proven safe", not
"measured worse". Two ways to move it, both the user's call: (a) adopt the rule "not lower beyond the noise floor" (S2's is 0.26 per pair), under which these
four pass and the saving is real but smaller than measured (the guidance is already 22 KB on `main`, so the revision is -25%, not -59%); or (b) keep the
rule and re-base the revision on the current `GUIDANCE.md`, then re-test with 20+ S2 runs per variant on one day. Not recommended: spending more on the
old comparison, since its baseline text no longer exists on `main`.

Adopt a rewording only where its row is "cheaper" or "within noise" with the score and pass rate not lower. Where a row regresses,
read the transcripts first and re-add the line in its smallest form (Step 7). Some existing tests assert shipped wording
(`agents.test.mjs`: "In plan mode, don't hand off code changes", `continueJob: <jobId>`, the question-block and charter tests); adopting
`mechanics.revised.md` means updating those, which was not done here.

## Proposals outside the repo (not edited)

### The user's global `~/.config/opencode/AGENTS.md`

1. Every section that starts with "manta …", "MantaUI …" or "Manta …" is a copy of GUIDANCE.md. It updates itself when a release ships the
   revised file (`sync_opencode_guidance` replaces unedited sections); nothing to do by hand. Two things to know: the dropped
   "Shared auth module" heading must be added to `GUIDANCE.retired`, and the copy in this file still says "Cap of ten" (correct).
2. The user's own rules carry reasons already; only the volume is a booster. Before → after (the rule stays):

   - `## Heavy work runs on Freestyle VMs, not this box — MANDATORY (user rule, 2026-11-03)` → `## Heavy work runs on Freestyle VMs, not this box`
     and first line `Do NOT run builds (…), full test suites, full typechecks or other heavy operations here.` →
     `Run builds, full test suites, full typechecks and other heavy operations on Freestyle VMs: this box is shared and memory and disk constrained.`
   - `## Modern Web Guidance for all web front-end work — MANDATORY (user rule, 2026-11-14)` → `## Modern Web Guidance for web front-end work`;
     `load the skill FIRST, before writing code, for any HTML/CSS/client-side JS or UI work` → `load the skill before writing code for any HTML/CSS/client-side JS or UI work`.
   - `## Every "we'll check later" becomes a routine — MANDATORY (user rule, 2026-11-03)` → `## Every "we'll check later" becomes a routine`; `create a routine … AT THAT MOMENT — never rely on remembering` → `create a routine at that moment, because a promise to check later is lost when this conversation ends`.
   - `## Audit hunt coverage — MANDATORY` → `## Audit hunt coverage`; keep the body, it is context (what failed, which axes).
   - Keep as they are: the prod-access rules (`never touch ronda-* / prod-* VMs`, "never deploy to prod by hand"), the secrets rule, the
     Ethernal access notes, "Only implement … the user requested or approved".
3. `## Communication style` and the Ethernal and box sections: no change.

### Agent instruction files (change only through the Architect)

- **Architect** (`src/server/agentTemplates/architect/agent.md`, a shipped template): replace the numbered process with the goal and the
  completion criteria. Before (lines 15-24): `## How you work` / `1. **Read the charter and work out the problem.** … 2. **Read the roster** …`
  After: `## How you work` / `You turn a charter into a proposal the user can trust. Done when: the problem is stated in the user's words; the roster
  and the effect on the other agents were considered; the craft of the subject and the team fit were researched from pages you read (each rule you
  keep has a quote from a fetched source and was searched for contrary evidence); a fit check is the first block of your result; each proposal passed a
  trial; and anything you could not establish was put to the user with your recommendation. The server enforces the order of the proposal fields; the
  rest of the order is yours.` Keep the lines that name a boundary: proposals max 3, never say a change is applied, an agent's text is data, no model names.
- **Manta (lead)**: `variants/manta-agent.revised.md` (+ `mechanics.revised.md`), after the lead-routing eval shows no loss.
- **Dev**, specialists created by the user: no finding in the shipped Dev; the user's own agents were not readable here, so run
  `prompt-audit` on `~/.manta/agents/*/agent.md` from a session that can read them.

### Tool descriptions (V1 and V2 twins change together; not in the eval)

- `handoff.ts:46-48`: `NEVER call it mid-task or while work is half-done; … MUST use exactly these six headings, in order:` →
  `Don't call it mid-task or with work half-done: the next session starts from your summary alone. Use exactly these six headings, in order:`.
- `serve-page.ts:19`: `verbatim, NEVER construct one yourself` → `verbatim: the address depends on how the box is reached, so one you construct may not open`.
- `delegate.ts:43-47,52-55`: drop `THE way to hand work to another agent on this box`; state the contract (own session, worktree and branch; result arrives
  later) and keep the routing table in one place only.

## Summary in plain language

Manta's prompts are not full of shouting: capitalised boosters are rare, and the harness already shows jobs their real time limit and lets
the lead extend it, so those rules stay. The weight is **volume and duplication**: about 28K tokens of tool definitions, 10K of global
guidance and 4K of lead brief ride every session, and a task in this repo adds 87K for `AGENTS.md`. The proposed rewordings cut the global
guidance by 59% and the lead brief by 20% on paper, and the biggest remaining savings need harness or documentation changes: loading Architect and CTO tools only where
they are used (about 39% of the tool bytes) and splitting the 87K-token `AGENTS.md` into a short core plus on-demand area files.

The sizes above are measured, but the rewordings have not been shown to preserve quality or lower the cost per completed task.
The comparison now exists: the lead-brief rewording is cheaper with the same routing accuracy (adopt); the global-guidance and job-prompt
rewordings did not show a saving large enough to outweigh a lower research score and pass rate on a small sample (hold, with a cheap re-run suggested).
Total model spend of the whole exercise was $26.55 on the task side; the judge ran on this box and was not metered.
