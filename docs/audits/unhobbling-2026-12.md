# Unhobbling audit of Manta's harness (2026-12-09)

Source of the guidance: Anthropic, "Unhobbling agent harnesses" (https://claude.dev/blog/unhobbling-agent-harnesses/, 2026-12-08).
Audit commands: `prompt-audit` and `harness-audit` of the `claude-api` skill, **pinned at anthropics/skills commit
`c82f95bc9d46711013adb11f692bcd915f559ce0`** (2026-12-04, "Update claude-api skill: harness audit, vision, and SDK
examples"; files `skills/claude-api/shared/prompt-audit.md` and `shared/harness-audit.md`). The copy of the skill on this box
(`~/.claude/skills/claude-api`) is a single `SKILL.md` without them, so the two guides were fetched at that commit and followed
by hand, step by step (no `/claude-api` command exists on this box to run them).

## Status in one paragraph

The audit and proposed rewordings are done. The disposable VM now passes a direct Anthropic smoke call, but the OpenAI judge
reported an exhausted API credit balance, so the 60-run before/after measurement did not start. The instruction sizes are
measured and the four coding tasks have fail-to-pass checks. **No shipped prompt was changed**: the revised texts are in
`scripts/audit/unhobbling/variants/` and are used only by the eval.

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
- **Runs.** 3 per task and variant on the VM (60 planned runs). The VM meter prices model requests from provider-reported usage,
  including routing and judging. The table shows wall time and flags incomplete runs.
- **Scoring.** Coding: the real tests (0.7) + a blind judge (0.3). Routing: accuracy. Research: judge against the key. The judge is a
  different provider than the runner (the run refuses otherwise), sees only an opaque id, the task and the work (no variant, run number
  or cost), in shuffled order. Cost per **passed** task is reported, and a change smaller than the gap between the two baseline runs of a
  task is called "within noise" (prompt-audit Step 7).
- **Spend guard.** The $40 cap covers preflight and benchmark model calls; the meter reserves cost before sending a request.
  Startup also stops if the first three benchmark runs all fail with the same non-transient error.
- **Estimate for the full run** (assumptions in `eval.mjs`): low $19.44, central $47.40, high $116.40. The cap can stop the run
  before all 60 comparisons are collected.
- **Tested:** 25 tests with fakes (`node --test scripts/audit/unhobbling/*.test.mjs`): the spend cap, blinding, aggregation, noise
  floor, worktree lifecycle, hidden tests laid over the work only after it. **Not proven:** the shape of opencode's live message records.

### Results

| Kind | Benchmark runs (completed / planned) | Cost/run | Score | Pass rate | Result |
|---|---:|---|---|---|---|
| Routing | 0 / 24 | — | — | — | One baseline case passed in preflight only; no comparison |
| Coding | 0 / 24 | — | — | — | Not run |
| Research | 0 / 12 | — | — | — | Not run |

**Noise floor:** not measurable without repeated baseline runs. The previous VM attempt's 60 input-validation failures ($0.00)
are not quality or cost observations. A local wire capture of pinned OpenCode 2.0.30 showed that its native Anthropic adapter
adds `thinking.adaptive.block_binding` and an opt-in beta header with no Manta plugin or explicit model variant. The VM's
meter does not forward beta headers. The eval now disables that capability on Sonnet 5.5 in the disposable VM only.

**VM preflight (`5c09b64f`):** direct `anthropic/claude-sonnet-5-5` returned the expected `answer` for one R1 case in one
baseline repeat. The `openai/gpt-5.4-mini` judge reached the public API through the same metered path, but its request
returned `credit_balance_exhausted`. The launcher stopped before any benchmark runs, copied the log, and deleted the VM.
**Confirmed model spend:** $0.01451. The meter retained a conservative $0.87600 reservation for the OpenAI error without
usage; that is not a confirmed charge. Freestyle compute is separate from the model meter.

Rerun with a funded OpenAI API credential; the VM launcher keeps the judge on OpenAI:

```
bash scripts/audit/unhobbling/run-vm.sh <output-dir>
```

**Recommendations:** Hold F-03 (global guidance), F-04 (lead brief), F-10 (report broken work), F-11 (progress cadence), and
the guidance portion of F-12 (emphatic wording): none has a measured before/after comparison. Hold F-01, F-02, F-05–F-08,
the tool-description portion of F-12, F-13 and F-14; this eval does not isolate those proposals. Keep the existing behavior
for F-09 and F-15–F-18; do not adopt new changes based on this run.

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
The direct Sonnet smoke call passed; a funded OpenAI judge is needed before the benchmark can produce a comparison.
