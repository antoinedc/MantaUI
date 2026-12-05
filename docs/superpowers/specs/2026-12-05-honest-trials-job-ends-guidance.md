# Honest agent trials, honest job ends, a smaller guidance file — spec

Status: draft 4, for @dev and @reviewer (no @product-designer step, §0.7). Written from main at `b9a2a3fb` (the brief's facts were checked
on `78a3235c`; re-verified here). **Decided (2026-12-05, founder):** the answers to draft 1's six open questions and the decision to skip the
design step are recorded in §0 and folded into the stories below; nothing in this spec waits on the user any more. The build starts only
after the no-team-specific-defaults build (branch `build-no-team-specific-defaults`) is merged to main (§12). Still open, but for the build,
not the user: the OpenCode sandbox check (§7).

Builds on:
- `docs/superpowers/specs/2026-12-05-request-tracking-without-workflow.md`: tracking records facts, never a workflow; agents write
  `request_report` (free text, optional label in their own words). Nothing here adds a verdict, role or phase to tracking.
- `docs/superpowers/specs/2026-12-05-no-team-specific-defaults.md`: only Manta, Architect and Dev are built in; an independent check asks the
  existing background-model router for a **strength**, prefers a model other than the writer's, falls back to what is available, never names
  a model id (§0.1, FR-004, FR-012); no test greps for text (§0.6). Part A's grader is one more check of that kind and is built after that
  spec's router classes exist.
- The repo `AGENTS.md` rules "NEVER ADD A CONTROL OR WORKFLOW STEP THE USER DIDN'T APPROVE" and "REQUEST TRACKING RECORDS FACTS, NEVER A
  WORKFLOW".
- `docs/agents/follow-ups.md` "From testing the rebuilt agents" item 5 (comparing a draft with the live agent brought lost habits back) is the
  evidence for Part A's baseline; item 3 (blank trial runs) is touched only as a counting rule (FR-A06), not implemented.

The user's words (2026-12-05, verbatim):
- "a job done could mean different things, manta can be about something else than coding"
- "can we have the agent decide when it is done? And fill out like a one liner or something. Something more flexible ? Not sure"

Outside evidence (fetched 2026-12-05; saved to the research library as "Agent harness optimisation noise…", 0 days old):
- Agent Management Science, Stanford/Northeastern, 2026-12-01 (agent-sciences.org/blog/ams): of 150 harness edits that beat their parent
  during 43 optimisation runs (GEPA, MetaHarness, AdaEvolve on τ²-Bench), "only 22% of these edits retained an advantage of at least one
  standard error over their parents, while 71% fell within one standard error and 7% performed worse" (33 of 150). Agents reading each other's
  work agreed on the same wrong answer more often, "from 11% to 33%". Their best system keeps "an independent verifier, separate from the
  proof team".
- icm-architect (github.com/RinDig/icm-architect, MIT, 3.3k stars): a small entry file that points down rather than holding content, and
  "Every step ends at a check (a person, a script, or a small model)".

---

## 0. Decisions (2026-12-05, founder)

Answers 1–6 are the options draft 1 recommended; 7 was added by the founder afterwards.

1. **The agent's own one-liner shows to the user only in Fleet's ended row** (it replaces the box's own sentence there, such as "Its report
   is in the chat that asked."), as well as in the lead's result. It is **not** shown on the chat's task card (corrected by the founder,
   2026-12-05). No new control; it changes text the user reads.
2. **The box stops saying "Done".** For a normal end the badge and the lead's result header say "Ended", and the agent's line (where it
   shows, §0.1) says what it means. The chat's task card already uses Fleet's badge word, so it reads "Ended" too, with no line after it.
   "Didn't finish", "Interrupted" and "Stopped by you" stay (facts the box knows).
3. **A command still running at the end is only recorded as a fact.** The agent is not told before the job ends (option B-3 rejected).
4. **No list of commands and exit codes as job facts** for now; revisit if the B measurement shows leads still re-checking (§7).
5. **Guidance budget: 28 KiB** (28,672 bytes).
6. **The grader's counts are not shown on the Architect's proposal card.** They are on the change record and in the lead's report only.
7. **No @product-designer step for this spec.** Fleet will be redesigned later, once all the data parts are done. @dev builds the Fleet
   ended-row change directly on the existing row layout and its existing truncation: the agent's one-liner replaces the box's sentence, the
   "still running" fact is a short extra line, and the badge word is "Ended". No new layout, component or mockup.

## 1. Problem

Three places where Manta tells itself, the lead or the user something more confident than what it knows.

**A. A trial can pass by luck.** *Story:* the Architect improves an agent's instructions. It writes up to three test cases, the server runs
each twice on the draft, and the Architect reads the transcripts and marks each case pass or fail. If a run fails, the Architect tweaks the
draft (or the cases) and runs again until a trial passes, then proposes. Nothing compares the draft with the agent as it is today on the same
cases; the "what to check" lines the Architect wrote for each case are stored and never read; and the judge is the same model family that wrote
the change. This is exactly the setup the AMS study measured: most "winning" edits were noise. *Today:* the user trusts that "trial passed"
means "better than before"; it means "the Architect liked two runs it chose to show".

**B. "Done" means "the session went quiet".** *Story:* the lead hands a task to an agent. The agent starts a long command in the background
(a test run on a remote machine, a data export, a scrape), writes "all set, waiting on the gate", and its turn ends. The box marks the job
done and posts its last message as the result, while the command is still running; the session later wakes and keeps working with nobody
reading. The knowledge base already warns about it ("Delegate jobs that launch a long fs-run gate often report 'done' before the gate
finishes"). And for work that isn't code, "done" is not even the right word: a research task, an outreach draft or a scrape "ends", and only
the agent and the reader know whether that means finished. *Today:* the lead learns to distrust results and re-checks by hand.

**C. Every session pays for text it doesn't need.** *Story:* every OpenCode session on a box starts with the global instructions file. Manta's
shipped part of it is 39,288 bytes (~9.8k tokens at 4 bytes/token; the founder's whole file is ~59 KB per the lead's measurement — not
re-measured here, the job can't read that file). About 3.6 KB of it tells the model how to *install* tools by copying files into a folder that
V2 boxes no longer use (tools ship inside the V2 plugin), and several sections repeat what the tool's own description already says. Nothing
limits its size, so it only grows. *Today:* nobody notices; every session pays.

**Who has it.** A: every user whose agents the Architect changes. B: every user who hands work to agents, coding or not. C: every session on
every box.

**How we'll know it worked.**
- A: on the founder's box over the 4 weeks after release, every update proposal carries a baseline comparison (target 100% of update
  proposals; today 0%), and the share of trial runs where the independent grader and the Architect disagree is known (no target; it is the
  number we never had). Guardrail: median trial wall time for an update ≤ 2.5× today's (baseline runs are reused across a task's trials).
- B: no job whose session still had a command running reaches the lead without saying so (target 100%; test + the query in §7). Guardrail: no
  job takes longer to end than today (option B-1 chosen, §4).
- C: the shipped guidance is ≤ 28 KiB (28,672 bytes) and a check keeps it there; the context report's `global-agents-md` mean drops by ≥ 10
  KiB on the founder's box within a week of the update.

## 2. Appetite

**Judgement call:** three small PRs, one per part, ~2 + 2 + 1.5 engineering days, all after the no-team-defaults build is merged (§12).
No design step (§0.7): the Fleet text changes reuse the existing row layout; the chat's task card only changes its badge word.

That rules out:
- any new control, setting, screen or step for the user (none was approved; the only user-visible changes are the two text changes the founder
  agreed in §0.1 and §0.2);
- running more cases or more runs per case by default (cost: runs are serial, at most 2 at once box-wide, 15-minute ceiling each);
- a statistics engine or significance claims (at 2–3 runs per arm no test can show an improvement; we say so instead);
- holding jobs open until background commands end (chosen against, §4);
- moving guidance text into tool descriptions (that moves cost, it doesn't remove it), or touching the user's own sections of their global file.

## 3. Scope

**In**
- A. Trials of an **update** also run the live agent on the same cases (reused within the Architect's task); an independent, blind grader picked
  through the router reads every run against the case's "what to check" lines; every run of the exact same draft counts; a task's case set can
  only grow; a proposal is refused when the draft meets its checks less often than the live agent.
- B. The box observes, at the moment a job ends, which commands its session started are still running, and records that as a fact on the job,
  in the result the lead receives, and on tracking's "work ended" fact. The agent's own words stay the result; the agent decides when it ends.
  The agent's one-liner replaces the box's own sentence on Fleet's ended row (and nowhere else the user sees; not on the chat task card); a
  normal end reads "Ended", not "Done", on every surface that shows the badge word (§0.1, §0.2).
- C. A 28 KiB budget for the shipped guidance with a size check; the stale install text and the developer-only "Shared auth module" section
  removed; text that the tool's description already carries removed from guidance (one home per fact); delivered through the existing guidance
  sync and `GUIDANCE.history`.

**Out (no-gos), each with a reason**
- Parallel best-of-N attempts for hard tasks: a choice for the lead or the user, not product (brief).
- Letting the user pick the grader model, or a reviewer-model setting: unapproved setting; the router decides (no-team-defaults §5 item 2 B).
- Any change to request tracking's facts-only contract: the still-running fact is added to an existing fact, no new kind, no verdict.
- A fixed list of end states written by agents (e.g. reusing `progress_report`'s `done/failed` words as the job's status): a fixed vocabulary
  is a workflow in disguise (tracking spec §3).
- Steering a "you still have a command running" message into the agent before the job ends: product-owned process injected into every task
  (rejected by the tracking spec §3 for the same reason; founder decision §0.3).
- A list of every command and its exit code on the job: noise in every result; the transcript already holds them (§0.4).
- The grader's counts on the Architect's proposal card (§0.6).
- Gating the Architect's **create** proposals on the grader: there is no live agent to compare with; the grader's results are recorded facts.
- Trial runs that can run commands, trial copies with uncommitted files: separate follow-ups (items 1–2).

**Accepted limits** (case → what happens → why acceptable)
- 2 runs per arm can't prove a draft is *better* → the server only refuses a draft that does *worse* than the live agent on the same checks and
  shows both counts; "better" stays the Architect's and the reader's judgement → honest about the noise the AMS study measured.
- The grader is an LLM too and can be wrong → its result is a fact with a quote the server verified, used only for the not-worse comparison;
  disagreements with the Architect are shown, not resolved → a second, independent pair of eyes beats one.
- A one-character draft edit resets "every run of this draft counts" → the case set still can't shrink and the baseline is still compared →
  stopping deliberate re-rolling by text-diff is not worth the complexity.
- Only one usable model → the grader runs on the same model as the Architect (no-team-defaults §0.1) → a check on the same model beats no check.
- A command started detached outside OpenCode (`nohup … &`, `setsid`) is invisible to OpenCode's shell list → not reported → only OpenCode's own
  shells are observable portably (Linux and macOS boxes); `[NEEDS CLARIFICATION]` in §7 settles how common each is.
- A job that intentionally leaves a server running (a dev server for the user) gets the "still running" fact → that is true; the reader judges.
- A user who edited one of the guidance sections keeps their edited copy (with the stale text) → the sync never overwrites user edits (existing rule).

## 4. Decisions and options

### A. Trials resist lucky wins

| Option | What | Cost | Chosen? |
|---|---|---|---|
| A-1 Baseline arm | For an update, the live agent runs the same cases, same number of runs, same project and brief | Up to 2× runs for updates; reused across the task's trials, so the Architect's 2nd–Nth trial costs no extra baseline | **Yes** |
| A-2 Independent blind grader | One router-picked call per run grades each "what to check" line: met / not met / can't tell, with a quote | ≤ 12 short calls per trial (3 cases × 2 runs × 2 arms) | **Yes** |
| A-3 No re-rolling | Every finished run of the exact same draft in the task counts, not just the cited trial; a task's cases can only be added, never edited or dropped | No extra runs | **Yes** |
| A-4 More runs per case (3) | Less noise per case | +50% runs on every trial, including creates | No: cost, and 3 runs still can't show significance |
| A-5 Held-out case | A case whose results the Architect can't see until it proposes | Same runs; the Architect writes every case, so "held out" only hides results from the one writing them | No: A-3 + A-1 give the re-evaluation the paper used without a hidden step |

**Rules (A-1…A-3 together):**
- Arms are compared by **rate**: checks graded "met" ÷ checks graded "met" or "not met", over all counted runs of each arm. "Can't tell"
  counts for neither. A proposal for an update is refused when the draft's rate is lower than the live agent's; a tie passes. The Architect's
  own per-run verdicts stay required as today.
- The grader is told the case's task, whether the agent should do it or decline, and the check lines; it sees one run's agent-only transcript at
  a time, shuffled, with no word about which arm or draft it came from.
- Grader model: a new router class at the **middle** strength (same band as the learned-rule check), excluding first the Architect round's
  model and the model the trial runs used, retrying without the exclusion when the router finds none (no-team-defaults FR-004 mechanics).
- **Judgement call:** middle band, not strongest: 12 calls per trial and the task is reading a transcript against ≤ 5 one-line checks.

### B. Honest job end and the agent's own line

The agent already decides when it is done: its turn ends when it stops. What the box gets wrong is adding a claim of its own ("done") and
missing a fact it could see (a command still running). The agent's one-liner already exists in two forms; no new mechanism is needed.

**When the job ends:**

| Option | What | Chosen? |
|---|---|---|
| B-1 Settle as today, add the fact | The job ends when the session ends its turn (unchanged); at that moment the box lists OpenCode's running shells in the job's working folder and records each as "still running: `<first line of command>` (started N min ago)" on the job, in the result text the lead gets, and on tracking's work-ended fact | **Yes** |
| B-2 Hold the job until those commands end | The job stays running while a shell it started runs (bounded by its 4 h ceiling) | No: a dev server or watcher left running on purpose would hold the job for hours and delay every result; and "the command ended" is still not "the work is right" |
| B-3 Tell the agent first | Before ending, the box steers one message "a command you started is still running: …" into the session | No: product-injected process in every task (founder decision §0.3) |

**The agent's one-liner:**

| Option | Source of the line | Chosen? |
|---|---|---|
| S-1 The agent's own words, existing mechanisms | The label of the last `request_report` the job wrote in this round, else the first line of its final message (what the result already is) | **Yes** |
| S-2 `progress_report` with `state: done/failed` | Fixed words → a verdict list | No (tracking spec §3) |
| S-3 A new "status" tool or field the agent must fill | New mechanism and a required step | No |

**Where the line shows (§0.1, §0.2):** in the lead's result header and on Fleet's ended row in place of the box's own sentence; not on the
chat's task card. For a normal end the box's own word is "Ended", never "Done" (also on the chat's task card, which shares Fleet's badge
word); "Didn't finish", "Interrupted" and "Stopped by you" stay. The "still running" fact shows wherever the line does.

**Commands and exit codes as facts:** not in this version (§0.4). The transcript already holds them; listing every command adds noise to
every result.

### C. Guidance size

- **Budget: 28 KiB (28,672 bytes) for `GUIDANCE.md`**, ~27% below today's 39,288. Reachable by the removals below (estimate: install text
  ~2.6 KB + "Shared auth module" 1.0 KB + header 0.2 KB + duplicates ~4–7 KB). A tighter 24 KiB would need rewriting sections that carry
  real choices (when to delegate vs background `task`); the founder chose 28 KiB (§0.5).
- **Enforced by a size check, not a text check.** A unit test fails when the shipped file is larger than the budget, naming the budget and
  the size. This is allowed under no-team-defaults §0.6: that rule bans tests that look for specific words (they encode wording and break on a
  rephrase); a byte count asserts one property of the shipped artefact and says nothing about its words. The budget lives in one constant
  beside the guidance-history script, so raising it is a one-line, reviewed change.
- **One home per fact.** What a tool does and how to call it → the tool's description (already there). When to choose it over another tool,
  and rules that span tools → guidance. A guidance paragraph whose content the tool's description already states is deleted, not moved. Where a
  docs tool exists (`plugin_docs`, `forge_rules_docs`), the guidance section shrinks to when-to-use plus "read the docs tool" (the ICM
  "entry file routes" rule).
- **No tool description grows** in this change (checked in review).

## 5. User stories

**US-A1 (P1) The live agent is the bar.** Given an update draft of an agent and three cases / When the Architect runs a trial / Then each case
runs twice on the draft and twice on the live agent (in the same project, with the same brief and learned rules), the grader grades all 12
runs blind, and `agent_trial_read` shows, per case, both arms' graded checks with quotes; And the Architect is never told which grader model ran.

**US-A2 (P1) Worse than live is refused.** Given the draft meets 7 of 12 graded checks and the live agent 9 of 12 / When the Architect proposes /
Then the proposal is refused with "The draft met its checks less often than the agent as it is (7 of 12 vs 9 of 12); see agent_trial_read";
And nothing is written and nothing reaches the user.

**US-A3 (P1) No re-rolling.** Given the same draft ran in two trials of one task, failing a check in the first / When the Architect proposes
citing the second / Then the draft's rate counts every run of both trials. Given a later trial of the task leaves out or edits a case an
earlier trial ran / Then `agent_trial` refuses with "Case <name> ran earlier in this task; keep it unchanged (you can add cases)".

**US-A4 (P1) Baseline reused.** Given a task's first trial ran the live agent on cases X and Y / When the Architect runs a second trial on a
revised draft with X, Y and a new Z / Then only Z gets new baseline runs; And if the live agent itself changed meanwhile (another change
applied), all baselines run again.

**US-A5 (P2) Grader can't run.** Given no approved model is usable / When a trial's grading is due / Then each run is marked "couldn't grade",
the comparison is "not available", and an update proposal is refused with "The trial couldn't be graded (no model available); try again
later"; And a create proposal is not blocked by it.

**US-A6 (P2) Creates.** Given a create draft / When the trial runs / Then there is no baseline arm, the grader still grades, its counts are
recorded with the change; And they don't gate the proposal.

**US-B1 (P1) A command still running is said.** Given a job whose agent started a test run in the background and then ended its turn / When the
box settles the job / Then the job ends exactly when it does today, and the result the lead receives contains the line "Still running when it
ended: `<command first line>` (started 12 min ago)"; And the job's record and tracking's work-ended fact carry the same fact; And nothing
calls the job failed or passed because of it.

**US-B2 (P1) Nothing running, nothing said.** Given a job whose commands all finished / When it settles / Then no "still running" line appears
and nothing else changes.

**US-B3 (P2) Can't tell.** Given the shell list can't be read when the job settles / Then the job settles as today and the result says
"Couldn't check for commands still running"; And the job is never delayed for it.

**US-B4 (P1) The agent's own line.** Given an agent's last `request_report` in the round has the label "draft sent to Ana for review" / When the
job ends / Then the lead's result header and Fleet's ended row carry that line; given no report, the first line of its final message is
used; And the box adds no word of its own about success; And Fleet's ended row no longer shows the box's own sentence ("Its report is in the
chat that asked.") for that task; And the chat's task card does NOT show the line (its text is unchanged apart from the badge word, US-B5).

**US-B5 (P1) "Ended", not "Done".** Given a job that ended normally / When Fleet, the chat's task card or the lead's result describes it / Then
the box's word is "Ended" (on Fleet and in the lead's result followed by the agent's line; on the chat's task card with no line after it);
And "Done" appears nowhere as the box's word for it. Given a job that didn't finish,
was interrupted or was stopped by the user / Then "Didn't finish", "Interrupted" or "Stopped by you" show as today.

**US-B6 (P1) The agent is not told first.** Given a job whose agent ended its turn with a command still running / When the box settles the job
/ Then no message is sent into the session before or after the end; And the fact is only recorded (US-B1).

**US-C1 (P1) Under budget.** Given the shipped guidance / When the test suite runs / Then the size check passes at ≤ 28,672 bytes; And a
change that pushes it over fails with "GUIDANCE.md is <n> bytes; the budget is 28672".

**US-C2 (P1) Existing boxes converge.** Given a box whose installed guidance sections are unedited Manta versions / When it updates / Then the
changed sections are replaced in place, the "Shared auth module" section is removed (listed in `GUIDANCE.retired`), and no install text for
`~/.config/opencode/tools/` remains; And a section the user edited is kept, with the sync's existing warning.

**US-C3 (P2) Measured.** Given a week of tasks after the update / When the context report is pulled / Then the mean `global-agents-md` size is
≥ 10 KiB smaller than the week before.

## 6. Requirements

- **FR-A01** For an update draft (any change `trialRequired` covers today), a trial also runs the live agent, as it is at trial creation, on
  each case, the same number of runs, with the same project, brief and learned rules a real task gets.
- **FR-A02** Baseline runs are reused within the Architect's task while the live agent's content hash, the case (name, task, expect, checks)
  and its project are unchanged; otherwise they run again.
- **FR-A03** Every finished run (both arms) is graded once by an independent grader through the router (middle strength, excluding the
  Architect's and the trial run's models first, falling back without the exclusion). Per check: met / not met / can't tell, with a quote; a
  "met" or "not met" whose quote isn't in the run's agent-only transcript is stored as can't tell. The grader sees no arm or draft label.
- **FR-A04** A proposal for an update is refused when the draft's met-rate over all counted runs of that exact draft in the task is lower than
  the live agent's, or when either arm has no graded check. Ties pass. The Architect's own verdicts remain required.
- **FR-A05** Within one Architect task, a case that ran in an earlier trial can't be edited or dropped from a later trial; new cases can be added.
- **FR-A06** A blank run (no tool call and no answer) counts for neither arm and is reported as blank.
- **FR-A07** Grading results and both arms' counts are stored in the trial's result file and on the change record; the Architect's outcome text
  to the lead states both counts. The proposal card does not change (§0.6).
- **FR-B01** When a job settles (any terminal state), the box asks OpenCode for running shells in the job's execution folder and its worktree
  and records `{command first line, started}` for each on the job. Settlement timing is unchanged; a failed read records "couldn't check".
- **FR-B02** The completion text the parent receives carries those facts; tracking's work-ended fact carries them as an additive field.
- **FR-B03** The job's one-liner is the label of its last `request_report` in the round, else the first line of its final message; stored on
  the job; used in the completion header and on Fleet's ended row (replacing the box's own sentence), carried by the existing wire as an
  additive field. The chat's task card does not show it. No fixed vocabulary is added anywhere.
- **FR-B04** The box's own word for a normal end is "Ended" in Fleet's badge, the chat's task card badge and the lead's result header (the
  shared outcome wording, one place: the card already reads Fleet's badge, so no card-specific change); "Didn't finish",
  "Interrupted" and "Stopped by you" are unchanged.
- **FR-B05** The box sends nothing into a job's session about commands still running; it records the fact only (§0.3). No per-command list
  or exit codes are recorded (§0.4).
- **FR-C01** `GUIDANCE.md` ≤ 28,672 bytes, enforced by a size check in the test suite.
- **FR-C02** Remove: install/copy/restart instructions for V1 tool files, the "Shared auth module" section, the header comment telling the
  reader to append the file by hand; and every paragraph whose content the matching V2 tool description already states.
- **FR-C03** Shipped through the update: `GUIDANCE.history` regenerated, removed sections listed in `GUIDANCE.retired`, renamed ones in
  `GUIDANCE.aliases`. No manual step.

## 7. Technical approach (high level), routes, measurement

- **Trials:** `agentTrials` gains a baseline arm (a trial of the live bundle, which `planChange(..., allowUnchanged)` already permits) and a
  grading step after each run; results go in `result.json`. `checkTrial` in `agents.mjs` adds the rate comparison and the case-freeze rule.
  `agent_trial_read` (AI-only tool, class 2: its body goes back to the Architect) shows grading per run. No new HTTP route.
- **Grader:** one new background-runner task class, strength-only, built on the no-team-defaults check classes. Its spend is booked as trial
  spend (`budget.book`), never refused (trials aren't background-budget work).
- **Job end:** in `finishV2Job`/`settleV2Job`, after the outcome is known, one `GET /api/shell?location[directory]=<folder>` read (OpenCode V2:
  "List currently running shell commands for a location. Exited commands are not included"; `Shell.Info` has `command`, `cwd`, `status`,
  `time.started`). No new route; wire fields additive on `delegate:list` and tracking's evidence item.
- `[NEEDS CLARIFICATION: that the pinned OpenCode 2.0.30 lists a background bash tool's shell under the job's folder, and keeps listing it
  after the session goes idle — the public OpenAPI is the latest build, not the pin.]` Settle with a 30-minute spike on a sandbox
  (`scripts/opencode-v2/sandbox.mjs`) before building B; if not, B falls back to the running-tool set the liveness tracker already keeps.
- **Guidance:** edit `docs/opencode-tools/GUIDANCE.md`, run `node scripts/release/guidance-history.mjs`, update `.retired`/`.aliases`; the size
  check sits with the existing guidance-sync tests.
- **Measurement after release** (the lead turns these into scheduled checks):
  - A, weekly for 4 weeks: from the trial result files, (1) update proposals with a baseline comparison ÷ update proposals (target 100%),
    (2) runs where grader and Architect disagree ÷ graded runs, (3) median trial wall time for updates vs the 4 weeks before. Threshold: (3) >
    2.5× → @dev looks at baseline reuse; (2) > 30% → review the grader class's band.
  - B, weekly for 2 weeks: jobs with a "still running" fact ÷ ended jobs, from `delegate-jobs.json`. Threshold: > 10% → bring decisions §0.3
    (tell the agent first) and §0.4 (command list) back to the user.
  - C, once a week after the update: `node scripts/context-report.mjs --since <update time>` vs the week before, `global-agents-md` mean.
    Threshold: < 10 KiB drop → check which sections didn't sync (user-edited).

## 8. Design

No design step and no mockup (§0.7); Fleet is redesigned later, once all the data parts are done. @dev changes Fleet's ended row (and
Details, which shows the same text) on the existing row layout and its existing truncation: the agent's one-liner takes the place of the box's
own sentence, the "still running" fact is a short extra line under it, and the badge word for a normal end is "Ended" (§0.1, §0.2). The chat's
task result card only shows "Ended" instead of "Done" through the shared badge word, with no line and no "still running" fact. The Architect
proposal card does not change (§0.6). Text-only changes on existing components; no web-guidance guide applies (no new markup or interaction).

## 9. Open questions

None for the user: draft 1's six questions were answered on 2026-12-05 and are recorded in §0 (with the no-design-step decision, §0.7).
The whole build waits for the no-team-specific-defaults build to be merged to main (§12). Two items stay open for the build:
- **OpenCode shell list on the pin** (blocking for Part B only): the `[NEEDS CLARIFICATION]` in §7, settled by the 30-minute sandbox spike
  before B is built. Recommendation: run it first; if the pin doesn't list the shell, fall back to the liveness tracker's running-tool set.
- **Router classes from the no-team-defaults spec** (Part A): the grader needs them; they arrive with that build, which this whole build
  already waits for (§12).

## 10. Libraries considered

| Need | Chosen | Considered (fetched 2026-12-05 via deps.dev) | Why rejected |
|---|---|---|---|
| Comparing two arms | A rate comparison in a few lines | simple-statistics 8.0.0 (2026-10-28, ISC, 0 advisories; downloads/stars not fetched) | At 2–3 runs per arm no test reaches significance; a library would dress noise as statistics |
| Seeing commands still running | OpenCode V2's own shell list (`GET /api/shell`, read from its published OpenAPI) | ps-list 9.0.0 (2025-09-26, MIT, 0 advisories; downloads/stars not fetched) | Lists processes without their working folder, so it can't tie one to a job; OpenCode already knows its shells |
| Picking the grader model | Existing background-model router | — | Already does strength bands and "a model other than X" |
| Guidance size check | `fs.stat` in the existing test runner | — | One byte count |

## 11. Risks

1. **Trial time.** Updates roughly double their runs on the first trial of a task. Mitigation: baseline reuse; measured (§7, threshold 2.5×).
2. **Grader noise refuses good changes.** Mitigation: ties pass, rates over every run of the draft (re-running adds evidence instead of
   re-rolling), "can't tell" counts for neither arm. If refusals look wrong in the measurement, revisit the band, not the rule.
3. **The shell list doesn't show what agents actually background** (pin differs from latest docs, or agents detach with `&`). Mitigation:
   the spike in §7 before building B; the accepted limit in §3.

## 12. Hand-off

- **Goal:** (A) an update can only be proposed if, graded blind by another model, it does no worse than the live agent on the same cases,
  counting every run; (B) a job's end carries the agent's own line and the fact of any command still running, and the box claims nothing
  more; (C) the shipped guidance stays under 28 KiB with one home per fact.
- **Must keep:** no new control or step for the user; tracking stays facts-only; no fixed model id, no test that greps text; jobs end exactly
  when they do today; upgrades automatic via the guidance sync and `GUIDANCE.history`; trials never refused by the background budget.
- **Decisions:** §0 (founder, 2026-12-05), including no @product-designer step (§0.7): @dev builds the Fleet ended-row change directly on
  the existing row layout and truncation.
- **Starts after:** the no-team-specific-defaults build (branch `build-no-team-specific-defaults`) is merged to main. All three parts overlap
  with it (A: the router classes the grader uses; B: the job-end, outcome and Fleet code it also touches; C: the shipped guidance it also
  edits), so build from main after that merge, not before.
- **Acceptance criteria:** US-A1…A6, US-B1…B6, US-C1…C3; FR-A01…A07, FR-B01…B05, FR-C01…C03.
- **Accepted limits:** §3.
- **Spec:** `docs/superpowers/specs/2026-12-05-honest-trials-job-ends-guidance.md`.
- **How to check:** targeted tests while iterating; the full check once at the end on a Freestyle VM (`fs-run.sh` / `ronda-verify`-style job
  for MantaUI), never on this box. The B spike runs in the OpenCode sandbox harness, never against `:4096`. @reviewer treats any added control,
  a fixed vocabulary or verdict in job ends, a fixed model id, or a text-grepping test as blocking.

Left out on purpose: parallel best-of-N attempts, sandboxed commands in trials, and per-agent definitions of "done" (those belong in the
user's own agent and lead instructions).
