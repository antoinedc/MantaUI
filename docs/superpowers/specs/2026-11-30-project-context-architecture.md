# How project information reaches agents: one system, not patches

Status: design proposal · 2026-11-30 · @product-manager. Puts `2026-11-30-project-briefs.md` on hold.

User's question: *"Is there a better way to combine project information, whether it's brief, AGENTS.md, or whatever? … I'm
fine changing the AGENTS.md system or anything else if it means that in the end, agents are going to do better work."*

**Short answer:** yes. The problem isn't a missing brief. Agents get **too much** text, mostly irrelevant to the task and
partly stale or contradictory. The fix is a small always-loaded core, area detail that loads only when the agent works
there, and an optional tiny role note last. It's built on the standard AGENTS.md mechanism every tool already reads, not
on a new Manta-owned store.

## 1. Inventory (from the code)

Bytes; 1 token ≈ 4 bytes. "Measured" means read in this worktree. "Est." means outside the project, which this job
can't read; those come from the shipped source or from what this session itself received.

| # | Channel | Holds | Owner / when written | Kept current | Size, Dev task on MantaUI | When | Which runs |
|---|---|---|---|---|---|---|---|
| 1 | Repo `AGENTS.md` (opencode) | all of MantaUI: 40+ subsystem write-ups, release, iOS signing, Multica, histories | humans + agents, ad hoc | nobody; "Open work (as of 2026-05-18)" is 6 months old | **292,033 measured** (4,388 lines) | always | every session in the repo: lead, tasks, routines, trials |
| 2 | Nested `AGENTS.md`: `mobile/native/` (18,991), `docs/opencode-tools/` (45,360) | iOS rules; **Manta's shipped global guidance** | humans; release | by hand | 0, then 19–45 KB when the agent reads that folder | on demand | same |
| 3 | Global `~/.config/opencode/AGENTS.md` | user's own rules + Manta's tool guidance | user + guidance sync on update | sync (Manta parts) | est. ~60–65 KB | always | every session on the box |
| 4 | Home `~/AGENTS.md` | box-wide notes: all projects, ports, "bui-server / bui-opencode in tmux" | user | nobody; contradicts #1 | est. ~4 KB | always (opencode walks up to `~`) | every session under `/home/dev` |
| 5 | Knowledge managed block inside #1 | user's standing rules, from their own words | curator (PR or direct) | curator, Undo | 344 measured | always | as #1 |
| 6 | Knowledge briefing (plugin) | rules not yet in the repo + `overview.md ## Briefing` + ≤ 10 runbook titles | curator | each store commit | ≤ 1,500 tokens (≤ ~6 KB), only where an overview exists | always, once | lead chats, tasks; **not** routines, trials, internal sessions |
| 7 | Knowledge tools | wiki pages | curator | curator | 0 until called | on demand | all with the plugin |
| 8 | Agent instructions + skills index | the role | Architect / user (change records) | check-up, refresh | template 1.5 KB; live est. 2–8 KB | always | that agent |
| 9 | Seat brief | role-in-project notes | nobody (all 10 empty) | nobody | 0 | dispatch prompt | handoffs, mentions, chat tasks, routines |
| 10 | Learned preferences | how the user wants this agent to work | learner after tasks | learner + Undo | ≤ 3,000 | dispatch prompt | that agent's tasks |
| 11 | Research rule block | how to use the library | Manta code | releases | 1,621 measured | dispatch prompt | agent tasks |
| 12 | Lead's brief + chat excerpt | the request + last ≤ 6,000 chars of the chat | lead | n/a | ~1–3 KB + ≤ 6,000 | prompt | handoffs |
| 13 | Job boilerplate | worktree, limits, progress | Manta code | releases | est. ~5 KB | prompt | delegate jobs |
| 14 | CTO facts | dated project facts | `cto_fact` | retention | ≤ 15 lines | CTO engine sessions only (no other caller) | CTO |
| 15 | Research library | external findings | agents | shelf life | 0 until called | on demand | all |

**What a handed-off Dev task on MantaUI receives:** about **380 KB ≈ 95k tokens before it reads a file**. ~300 KB of that
is project information, and the repo AGENTS.md alone is ~77%. Every new task writes all of it to the prompt cache.

**Overlaps, contradictions, gaps**
- **Bloat:** #1 is ~15× Claude Code's "under 200 lines". Most of it is irrelevant to any one task (iOS signing in a
  renderer fix).
- **Contradictions:**
  - #4 still describes `bui-server` and a tmux-run opencode; #1 says `manta-server` and `opencode-serve`.
  - #3's "merge to main" process reaches Dev tasks whose limits forbid merging.
  - #3's "implement with Sonnet subagents" reaches agents that are themselves implementers.
  - opencode combines these files without resolving conflicts (its docs say so).
- **Duplication:**
  - Manta's guidance exists as #3 and again as nested #2, so reading that folder loads the same 45 KB a second time.
  - Rules can sit in both #5 and #6 while a rules PR is pending.
- **Wrong scope:** #4 (every project's ports and hosts) reaches every project. Lead-only guidance in #3 reaches every
  specialist.
- **Gaps:**
  - #9 is empty everywhere.
  - #6 exists for only some projects.
  - Trials (internal sessions in a temp clone) get neither #4 nor #6, so a trial doesn't reproduce a real task.
  - Routine runs get no briefing.

## 2. Evidence vs judgement

Library entries used (both 0 days old): "Per-project context files for AI coding agents…" and "How agent tools structure
project context…".

**Evidence:**
- **Context files don't reliably help and cost more.** They don't generally raise success and add >20% cost. Their
  instructions are followed, but repository overviews don't help (Gloaguen et al., arXiv 2602.11988 v3). Agents fail on
  implementation skill, not missing repo knowledge (Khatri, arXiv 2607.27250).
- **Longer input means worse work.** Performance degrades as input grows; focused inputs beat full ones (Chroma,
  "Context rot", 18 models).
- **The tools converge on three tiers:**
  - a short always-on file (Claude Code: under 200 lines, "longer files … reduce adherence"; OpenHands: keep AGENTS.md
    concise);
  - scoped rules loaded when the agent touches an area (Cursor globs, Claude Code path rules, OpenHands path rules,
    opencode nested AGENTS.md "discovered as the agent explores");
  - on-demand detail by progressive disclosure (skills: description first, body when relevant).
- **Memory stays separate.** Model-written memory skips what's in the code or the instruction file (Claude Code).
- **Point, don't copy.** References "prevent them from becoming stale" (Cursor). Add a rule only after a repeated
  mistake.
- **Files rot by accretion.** Context files grow by small additions and become hard to read (arXiv 2511.12884).

**Judgement calls:** the ~12 KB core budget, the value of role notes, and whether Manta restructures a user file or only
proposes it.

## 3. Options (same Dev task)

**A. AGENTS.md + short role brief (paused spec) + small fixes.**
- **Receives:** ~380 KB + ≤ 1.2 KB brief.
- **Cost:** ~1 week.
- **Effect on AGENTS.md files:** untouched.
- **Risk:** adds to the layer that's already too big and fixes no contradiction; the brief is 0.3% of the context.

**B. Small core, detail on demand, role note last (recommended).**
- **Core:** the root AGENTS.md slimmed to ~8–12 KB (what it is, verify commands, the few invariants, pointers).
- **Area detail:** the rest moves into nested `AGENTS.md` beside the code (`src/server/`, `src/renderer/`,
  `scripts/release/`; `mobile/native/` exists). Histories go to `docs/`. opencode, Cursor, Claude Code and Codex all load
  nested files when the agent works there.
- **Global guidance scoped:** lead-only guidance goes into the lead's prompt and skills. The shipped source is renamed so
  it stops loading as nested instructions. The stale home file stops reaching project tasks.
- **Unchanged:** the knowledge briefing and tools.
- **Role note:** optional, ≤ 600 chars, agent-written, kept only if the trial shows it helps.
- **Receives:** ≈ 60 KB ≈ 15k tokens (−80%), plus the server area file (~30–60 KB) only once the agent opens
  `src/server/`.
- **Who writes what:** the user owns repo files. Manta *proposes* the split as a PR, never silently.
- **Kept current by:** the weekly check-up flags a root over budget, dead paths and cross-layer contradictions, and
  proposes fixes.
- **Cost:** ~1 week for MantaUI, plus a check-up rule for other projects.
- **Risk:** a fact that used to be always loaded gets missed. Mitigation: pointers in the core, and the trial.

**C. One Manta-owned store, everything generated** (core, role views, detail via tools).
- **Receives:** about what B receives, when it works.
- **Cost:** several weeks.
- **Effect on AGENTS.md files:** opencode still loads the repo AGENTS.md. The only switch
  (`OPENCODE_DISABLE_PROJECT_CONFIG`) also drops nested files and project config, so C keeps the 292 KB *and* adds views,
  or fights the tool. Other tools read AGENTS.md, not Manta's store, so there would be two sources.
- **Risk:** the evidence says generated overviews don't help.

## 4. Recommendation: B

**Why:** it attacks the measured problem (≈95k tokens, mostly irrelevant, some contradictory) with the mechanism every
tool already supports, keeps the user's files theirs, and adds little new machinery. The brief becomes a small last layer,
earned by evidence.

**Build order** (each step useful alone):
1. **Context report** (½ day). Each task records which instruction sources it got and their sizes. No model.
2. **Stop the leaks** (1–2 days, Manta-owned):
   - rename the shipped `docs/opencode-tools/AGENTS.md`;
   - move lead-only global guidance into the lead's prompt and skills;
   - let a trial case get the same context as a real task.
3. **Slim MantaUI's AGENTS.md** (2–3 days). A PR splits it into a ≤ 12 KB root, nested area files and `docs/`, with a test
   that fails if the root outgrows its budget.
4. **Check-up rule for every project.** Report root size, dead paths and contradictions; propose a split PR. Never rewrite
   a user file unless the user's settings release it.
5. **The trial in §5.**
6. **Role notes only if §5 says so.** The briefs spec cut down to agent-written ≤ 600-char notes, with no first-brief
   model call.

## 5. Evaluation (for the Architect; designed, not run)

- **Tasks:** 6 merged MantaUI tasks with known outcomes, each started from the commit before the change: 3 Dev (server
  fix, renderer fix, small feature), 2 Reviewer (PR with a planted defect), 1 Product Designer (mockup from a spec
  section).
- **Variants:**
  - A: today's context.
  - B: the step 3 branch + scoped global.
  - C: B + role notes.
- **Size:** 6 × 3 × 2 runs = 36 cases, run 2 at a time with the 15-minute ceiling (existing trial limits).
- **Measured per case:**
  - Acceptance: the original PR's tests pass on the agent's branch; Reviewer finds the planted defect; Designer passes a
    yes/no spec checklist.
  - Blocking findings by an independent reviewer.
  - Input tokens and cache writes.
  - Wall time.
  - Tool calls before the first relevant edit.
- **Thresholds** (fixed before running):
  - **Adopt B** if acceptance is no worse than A on ≥ 5 of 6 tasks and input tokens drop ≥ 30%.
  - **Keep A and do step 2 only** if B fails 2 or more tasks that A passes.
  - **Keep role notes** only if C beats B on ≥ 1 task's acceptance or cuts tool calls-before-first-edit by ≥ 15%, at
    ≤ +5% tokens.
- **Caveat:** a sanity check that catches regressions or large gains, not a study.

## 6. Decisions needed from the user

1. **May Manta reorganise a project's AGENTS.md through a reviewed pull request?** Recommended: yes. Without it, B stops at
   step 2.
2. **The home `~/AGENTS.md` reaches every project and is out of date.** Recommended: move its useful parts into the global
   file's user section and stop it reaching project tasks. Alternative: only fix its stale lines.
