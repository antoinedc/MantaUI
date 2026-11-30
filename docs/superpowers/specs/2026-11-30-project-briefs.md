# Project briefs for team agents

> **ON HOLD (2026-11-30):** pending `2026-11-30-project-context-architecture.md`. If its trial supports role notes, this spec is cut down to agent-written notes of at most 600 characters, with no first-brief model call.

Status: draft for the user · 2026-11-30 · owner: @product-manager
Touches: `src/server/agents.mjs` (seats, `buildDispatchPrompt`, `seatSet`, change records), `src/server/agentLearning.mjs`
(job-end hook), `src/shared/autonomyShared.mjs` (one server kind), the Architect's weekly check-up fact sheet.
Related: `2026-11-26-agents-screens.md` §5.1 (seats), `2026-11-27-architect-v2.md` §5 (learned preferences, check-up),
`2026-11-28-agent-chat-tasks.md` (seats from an agent's own conversation), `2026-11-30-manta-creates-projects.md` (sibling,
being written: it calls the hook in §6.2).

## 1. Problem

The user opens Dev's profile → Seats and every project says nothing. All ten seat briefs on the box (dev 3, reviewer 3,
product-designer 2, product-manager 2) are front matter only: a seat is created on the first task in a project and nothing
ever writes its body. So every task an agent starts in MantaUI begins with the same rediscovery: where the specs live,
which check proves its kind of work, what the people downstream expect. The user doesn't know what a brief should say or
who should keep it current, so it never gets written.

**Done when:** every seat has a brief or an explicit "nothing role-specific yet" within a day of the release; briefs change
after real tasks, not on a timer; and an A/B trial (§10) shows briefs don't make tasks worse or more expensive.

## 2. What the evidence says (and what's judgement)

- Controlled studies find repository context files **don't generally raise success and cost >20% more**; instructions in
  them are followed, but **repository overviews don't help** (Gloaguen et al., arXiv 2602.11988 v3, 2026). A second
  ablation finds agents fail on implementation skill, not missing repo knowledge (Khatri, arXiv 2607.27250, 2026).
- Practitioner guidance agrees on the shape: write only what the agent **can't find by reading the repo or would rediscover
  every session**; every always-loaded line costs attention on every task; keep it short; audit pointers to files that no
  longer exist; rules with no exceptions belong in enforcement, not prose (Claude Code docs, best practices; Anthropic,
  "Effective context engineering", 2025).
- Context files grow by frequent small additions and get hard to read (Chatlatanagulchai et al., arXiv 2511.12884).

So: a brief is **short, role-specific, pointer-style, and earns its place by trial**. Judgement calls (no source settles
them): the 4 sections, the 1,200-character cap, the agent as owner, the trial thresholds.

## 3. Appetite

Small: about a week of @dev. One model call per first brief, zero or one per task end. Reuses seats, change records,
autonomy, the learner's job-end hook, the check-up and the trial runner. No new screen.

Rules out: a shared team brief (the knowledge Briefing is that), briefs for Manta or the Architect (they work everywhere and
have no seats), scheduled rewrites, a brief editor UI beyond the existing one.

## 4. Scope

**In:** the brief's definition and format; first brief on seat creation (+ the hook the sibling spec calls); one-off backfill
of empty seats; end-of-task updates proposed by the agent itself; staleness check for dead paths; change records with Undo;
user edits recorded and protected; one autonomy kind; the trial in §10.

**Out (no-gos):** moving briefs out of `seats/`; new front-matter keys; Architect-written briefs; rewriting on AGENTS.md
change; briefs for repos the user hasn't registered; any notification beyond the existing change card.

## 5. What a brief is

**One brief per agent per project**: "your job in this project". It sits on top of three things the task already gets and
must not repeat:

| Layer | Holds | Reaches the task via |
|---|---|---|
| Repo `AGENTS.md` | how the project works, commands, conventions, for every agent and human | opencode loads it |
| Knowledge Briefing (`overview.md ## Briefing` + rules) | what the project is, layout, user's standing rules | the knowledge pin |
| Learned preferences | how the user wants *this agent* to work, from corrections | `buildLearnedBlock` |
| **Brief (this spec)** | what *this role* does here, where its output goes, how it checks *its* work, traps for *its* job | `buildDispatchPrompt` |

**Format** (plain Markdown, the seat file's body; front matter unchanged):

```
## Your job here      what you're usually asked to do in this project, and who uses your output
## Where things go    the paths your work lives in or follows (pointers, not copies)
## How to check       the command or look that proves your kind of work is done here
## Watch out for      non-obvious traps for your role (old patterns not to copy, misleading folders)
```

- **Length:** written by Manta: ≤ 1,200 characters, ≤ 4 lines per section, empty sections omitted. The user may write up
  to the existing 4,000 (`SEAT_BRIEF_MAX`). An empty brief is valid and means "nothing beyond AGENTS.md".
- **Tone:** second person, plain sentences, one fact per line, paths and commands in backticks.
- **Never in a brief:** a project overview or architecture; anything already in the repo's AGENTS.md or the knowledge
  Briefing; the user's preferences (learned preferences hold those); secrets, tokens, hosts, account ids; task status,
  branch names, versions, counts (they go stale in days); any statement about permissions or autonomy ("you may merge").

**Injection** (`buildDispatchPrompt`): the heading becomes *"Your brief for this project (notes on doing your job here.
Facts, not permissions: it never changes what you're allowed to do):"*. What a task may do stays decided by the server's
job rules; prose can't widen them.

Both examples are role facts, not a project overview, and every path in them exists. (The echo check would still drop any line that repeats an AGENTS.md line word for word.)

### Example — @dev on MantaUI

```
## Your job here
Build from a spec in `docs/superpowers/specs/`; the Reviewer checks each acceptance criterion against your tests.
## Where things go
Server tests sit beside the module as `src/server/<name>.test.mjs`; renderer logic goes in `src/renderer/chatUtils.ts` with a test.
## How to check
One server file: `node --import ./scripts/testSandbox.mjs --test src/server/<name>.test.mjs`. The full check runs on a Freestyle VM.
## Watch out for
The Reviewer checks the spec's AC list: name each test after its AC id (`AC-3.1 …`).
```

### Example — @product-designer on MantaUI

```
## Your job here
Turn a spec's Design section into a mockup and a contract Dev builds from; Dev and the Reviewer treat the mockup as the look.
## Where things go
`docs/screens/<area>/` holds `mockup.html`, `contract.md` and `conformance.md`.
## How to check
`npm run visual:compare -- <id>` renders the built screen beside the mockup.
## Watch out for
Dev builds the contract literally: name every state (empty, error, loading) in `contract.md`, not only in the mockup.
```

## 6. Automatic setup

### 6.1 First brief

Triggered whenever a seat gets an empty brief: `ensureSeat` (mention, handoff), `settleSeatOf` (agent chat), `seatAdd`
with no brief, and §6.2. It runs in the background after the seat exists: the task that created the seat doesn't wait
(its brief is empty, as today).

- **Reads** (from the project's registered folder, realpath-checked, plain files only, never links): `AGENTS.md` (else
  `CLAUDE.md`) first 16 KB, `README*` first 8 KB, `package.json` scripts, top-level names (≤ 100), the knowledge Briefing
  section, and the agent's role: name, description, use-when / not-for (not its whole agent.md). All text passes the
  existing secret scanner (`knowledge/secretScan.mjs`, secretlint) and is redacted before the model sees it.
- **Writes:** one call on the learner's cheap model returns the four sections or `NOTHING`. `NOTHING`, an empty answer or a
  failed check leaves the brief empty and records "nothing role-specific yet" with a hash of the sources read; it is retried
  only when that hash changes.
- **Checks before writing** (all deterministic): format and length; every risky token (paths, commands, URLs, package
  names; reuse `riskyTokens`) appears verbatim in the sources, and every path exists in the folder; no line repeats an
  AGENTS.md line or the Briefing (`isBriefingEcho`); no permission/autonomy wording; secret scan clean.
- An empty repo (no AGENTS.md, README or Briefing) is skipped outright: there is nothing to brief from yet.

### 6.2 Hook for new projects

`agents.ensureBrief({ slug, project, reason })`: idempotent; does nothing unless the seat exists and its brief is empty;
otherwise queues §6.1. Every seat creator above calls it. The sibling "Manta creates projects" spec calls it for each
agent it seats; creating seats is its business, not this hook's.

### 6.3 Backfill

Once after the release, at boot: every seat whose body is empty and has no brief record is queued for §6.1, one at a time.
Today that's 10 calls, once.

## 7. Keeping it current — one owner: the agent itself, at the end of its task

**Recommendation:** the agent that just worked in the project proposes the edit; the server checks and releases it.

Why this owner:
- It has the facts first-hand: it just had to find the specs folder, or the check it tried failed. Everyone else is second-hand.
- Briefs only matter where tasks run, and every task is a chance to fix one. A project with no tasks has no reader, so a
  timer would spend calls on briefs nobody reads.
- It matches the user's own suggestion and adds no agent or schedule.

Alternatives weighed:
- **Manta (the lead):** sees results, not the work; has no seats by design. Rejected.
- **Architect routines:** weekly/monthly, far from the facts, and they compete with its real job. Kept only as the
  staleness reporter (§7.3).
- **Knowledge curator:** writes the shared project wiki, not role-specific notes. Project-wide facts an agent finds go
  there (agents already write this project's wiki), not into a brief.
- **Deterministic refresh on AGENTS.md/Briefing change:** would regenerate from sources, which is what the evidence says
  doesn't help. Used only to retry an empty first brief (§6.1).

### 7.1 How the agent proposes

The dispatch prompt (seated specialists only) gains one paragraph after the brief:

> When you finish: if this task taught you something durable about doing your job in this project that your brief lacks or
> gets wrong, end your final message with a `Brief update` section: at most 3 lines, each `+ <Section>: <text>` to add or
> `- <existing line>` to remove. Only facts you verified in this task. Project-wide facts go in the project's wiki; never
> secrets, task status or anything already in AGENTS.md.

When the brief names paths that don't exist in the task's checkout, the prompt adds: *"These lines of your brief point at
files that don't exist: … Fix or remove them in your Brief update."*

### 7.2 What the server does with it

On the job's end (outcome `done` only), from the learner's existing job-end hook:
1. Parse the `Brief update` section from the result text (absent → nothing, no model call; that's most tasks).
2. Run the §6.1 checks, with one difference: a token is grounded if it appears in the task's own executed commands, the
   repo's AGENTS.md / README / `package.json`, or is a path that exists.
3. One independent tool-less check on another model (same shape as `checkLearnedRule`), seeing only the old brief and the
   proposed lines: "clean" or nothing is stored.
4. Apply as a change record. Caps: one update per task; at most one applied update per seat per day; after the change the
   Manta-written part stays ≤ 1,200 characters (an addition that would pass it is dropped, and the check-up reports the
   brief as full).
5. **User edits win.** A `-` line, or a replaced line, that the user wrote (known from the change records) is never applied
   automatically: it waits for a click whatever the autonomy level. Additions are fine.

### 7.3 Staleness

- At every dispatch: backticked paths in the brief that don't exist in the task's checkout → the prompt line in §7.1.
- The weekly check-up's fact sheet lists, per seat: briefs with dead paths, briefs at the cap, and briefs unchanged for 90
  days while the repo's AGENTS.md changed. It reports; it doesn't rewrite.

### 7.4 Release under the user's settings

New server kind `update_brief` ("Update an agent's project brief"), in `SERVER_KINDS` beside `learn_preference`, **Tell me
in every mode**. Auto / Tell me: applied, change card with Undo. Ask: pending in Needs you. Never: no automatic writes at
all (first briefs, backfill and updates). Nothing ever asks the user unless their setting is Ask, or §7.2.5 applies.

## 8. Cost and safety

- Model calls: first brief 1 (once per seat, plus retries only when sources change); per task end 0 (no proposal) or 1
  (the check). Backfill ≈ 10 calls once.
- Reads only the files listed in §6.1, the task's own result text and command list; secret-scanned; nothing outside the
  project folder; no secrets store access.
- A brief can't grant anything: injected as data with the "facts, not permissions" heading, permission wording rejected on
  write, and the job rules are enforced by the server regardless of text.
- User edits: recorded as change records too (so history is one list); never overwritten silently (§7.2.5).
- Concurrency: model calls run outside the agents lock; the write re-reads the file under the lock and is dropped if the
  brief changed since it was read.

## 9. How the user sees it

The existing profile → Seats tab: the brief shows as today, Edit brief writes a recorded change. New, small: under each
brief one quiet line "Updated by Dev after <task> · 2 days ago · Undo" (or "Written from AGENTS.md"); History lists brief
changes with the agent's others. **@product-designer** places that line and the History rows; no new screen.

## 10. Evaluation: do briefs help?

Architect trials, once, before backfill is trusted: for @dev and @product-designer on MantaUI, 3 recent real tasks each,
run with the current brief vs. an empty one (a trial option `seatBrief: "current" | "none"`). Compare pass/fail on a yes/no
checklist per task, tool calls before the first relevant edit, and cost. Keep automatic first briefs if success is no worse
and cost isn't more than 10% higher; otherwise switch first briefs off and keep only agent updates. It's a sanity check on 6
cases, not a study.

## 11. User stories and acceptance criteria

Tests use the repo's injected fakes (fake model, fake registry, temp `~/.manta` sandbox); no live opencode.

**US-1 (P1) First brief on a new seat**
- AC-1.1 Given @dev has no seat in a project with an AGENTS.md, when a handoff seats it, then the task starts without
  waiting, and afterwards the seat body holds the fake model's four-section answer and one brief change record exists.
- AC-1.2 Given the model answers a line with a path that doesn't exist or a command not in the sources, then nothing is
  written and the record says "nothing role-specific yet".
- AC-1.3 Given an AGENTS.md containing a secretlint-detectable token, then the text sent to the fake model has it redacted.
- AC-1.4 Given a repo with no AGENTS.md, README or Briefing, then no model call is made.
- AC-1.5 Given `ensureBrief` is called twice for the same seat, then at most one model call is made.
- AC-1.6 Given a seat added by the user with a brief, then no first brief is written.

**US-2 (P1) Backfill**
- AC-2.1 Given three empty seats and one with a user brief, when the server boots after the upgrade, then exactly three
  first briefs are attempted, serially, and a second boot attempts none.

**US-3 (P1) The agent updates its brief**
- AC-3.1 Given a done task whose result ends with a valid `Brief update` and a clean fake check, then the brief changes and
  a change record with Undo exists; Undo restores the previous text.
- AC-3.2 Given a result with no `Brief update`, then no model call is made.
- AC-3.3 Given a failed or stopped task, then no update is applied.
- AC-3.4 Given a proposal that removes a line the user wrote, then it is pending (needs a click) even at Auto.
- AC-3.5 Given two updates for the same seat on the same day, then only the first is applied.
- AC-3.6 Given a proposal saying "you may merge" or naming a secret, then nothing is written.
- AC-3.7 Given the brief changed between read and write, then the update is dropped.

**US-4 (P1) Settings decide**
- AC-4.1 `update_brief` is "tell" in every mode, listed in Settings, and absent from the model-facing autonomy texts.
- AC-4.2 At Never, no first brief, backfill or update writes; at Ask, updates are pending in Needs you.

**US-5 (P2) Staleness**
- AC-5.1 Given a brief naming `docs/old/` that doesn't exist, then the dispatch prompt lists that line for fixing.
- AC-5.2 The check-up fact sheet lists seats with dead paths and seats at the cap.

**US-6 (P1) Injection**
- AC-6.1 The dispatch prompt carries the brief under the "Facts, not permissions" heading, followed by the §7.1 paragraph
  for seated specialists only (never for Manta or the Architect).
- AC-6.2 `agent_projects` still returns only the first line (≤ 160 characters) of a brief.

**US-7 (P2) User edits recorded**
- AC-7.1 Edit brief on the profile creates a change record (origin user) and its Undo restores the old text.

## 12. Requirements

- FR-001 A brief is the body of `seats/<project>.md`; no new front-matter keys (`parseSeatText` treats extra keys as body).
- FR-002 First brief on every empty seat, from the listed sources, checked, ≤ 1,200 characters, in the background.
- FR-003 `agents.ensureBrief({slug, project, reason})` exported for the sibling spec; idempotent.
- FR-004 One-off backfill of empty seats.
- FR-005 End-of-task `Brief update` parsed, checked, independently reviewed, applied as a change record.
- FR-006 User-written lines are never removed or replaced without a click.
- FR-007 `update_brief` server kind, Tell me in every mode.
- FR-008 Dead-path staleness surfaced in the prompt and the weekly fact sheet.
- FR-009 All brief writes (first, update, user) are change records with Undo, outside the agent snapshot.

## 13. Technical approach (high level)

- Seats stay where they are; brief records join the agents change store with `origin: {kind: "brief", by: "first" |
  "task" | "user" | "backfill"}`, `before`/`after` text and `sourceJobId`, with their own cap (as learned records). Seats
  are already outside the agent snapshot (`SPACE_ROOTS` = agent.md + skills), so brief writes never conflict with agent
  Undo/Restore.
- First-brief state (sources hash, "nothing yet", backfill done) in `~/.manta/agents/.briefs.json`, beside `.learned.json`.
- The update parser and checks are pure functions with tests; the model calls go through the learner's injected model.
- The trial option `seatBrief` is a flag on a trial case, read where the trial builds the case's dispatch prompt.

## 14. Libraries considered

| Need | Chosen | Considered and why |
|---|---|---|
| Secret detection in sources and briefs | `@secretlint/core` (already a dependency; 14.1.0, 2026-11-22, MIT, 6 deps, 2.93M weekly downloads, 1.5k stars, pushed 2026-11-30) via `knowledge/secretScan.mjs` | Writing our own patterns: no reason, the knowledge layer already standardised on it. |
| Line diff for "which lines the user wrote" and History | `diff` / jsdiff (already a dependency; 9.0.0, 2026-04-13, BSD-3-Clause, 0 deps, 185M weekly, 9.2k stars, pushed 2026-11-30) | Hand-rolled LCS: no reason. |
| Splitting the four `##` sections | Own code, a few lines (reuse `knowledge/pages.mjs` `getSection`/`spliceSection`) | `remark-parse` (11.0.0, 2023-09-18, MIT, 4 deps, 79.9M weekly, 9.1k stars): a full Markdown AST for splitting on four fixed headings is overkill; trivially small. |
| Scheduling (backfill, check-up) | Existing boot hook and the Architect's weekly `fleet-checkup` routine | A new scheduler or `croner` job: the infrastructure already runs. |
| Model calls, independent check | Existing learner call path and `checkLearnedRule` shape | A new LLM client: none needed. |
| Change records, Undo, release | Existing agents change store + `autonomy.decide` | A separate history file: would split History in two. |
| Test fixtures | Existing injected fakes (`agentsLearned.test.mjs` pattern) | — |

## 15. Design

No new flow. @product-designer: the one provenance line under each brief in Seats, and brief entries in History (§9).

## 16. Risks and rabbit holes

- **Briefs that don't help** (the evidence's main warning): kept short by cap, pointer-only, and gated by §10.
- **Churn / drift into a second AGENTS.md:** one update per task, one per seat per day, cap, echo checks.
- **Prompt injection via repo text:** sources are data to a tool-less call; output must be grounded in them and passes the
  permission-wording and secret checks; the brief is injected as data.
- **Rabbit hole avoided:** no attempt to keep briefs in sync with AGENTS.md semantically; dead paths are the only automatic
  staleness signal.

## 17. Open questions

1. **Release level for automatic brief updates.** Recommended: a new "Update an agent's project brief" setting, Tell me in
   every mode (applied, card with Undo). Alternative: reuse "Learn a preference" so there's one fewer setting.
2. **Should the result card show the agent's `Brief update` lines?** Recommended: yes, as written (transparent, no extra
   UI). Alternative: strip them from the result and show only the change card.

## 18. Hand-off (for @dev and @reviewer)

**Goal:** every team agent's seat gets a short role-specific brief automatically, and the agent keeps it current from its own
tasks, with Undo and the user's settings respected.

**Must keep:** briefs stay in `seats/<project>.md` with today's front matter; `agent_projects` returns only the first line;
Manta and the Architect get no seats or briefs; the task that creates a seat never waits for its brief; user-written lines
never change without a click; no secrets; nothing asks the user unless their setting is Ask.

**Acceptance criteria:** AC-1.1–1.6, AC-2.1, AC-3.1–3.7, AC-4.1–4.2, AC-5.1–5.2, AC-6.1–6.2, AC-7.1 (§11).

**Spec:** `docs/superpowers/specs/2026-11-30-project-briefs.md`.

**How to check:** single files locally, e.g. `node --import ./scripts/testSandbox.mjs --test src/server/agentsBriefs.test.mjs`
(new) and the touched `agents*.test.mjs` / `agentLearning` / `autonomy.test.mjs`; `npm run typecheck`; the full suite
(`npm test`) runs once at the end on a Freestyle VM, not on this box. Then the §10 trial.
