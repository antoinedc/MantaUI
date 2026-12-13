# Fleet · Projects overview, first version (+ round 7: title, short summary, More details)

Status: v1 built and live (PRs #1790, #1792). **§13 built on branch `build-projects-overview-summary`** (not merged) · 2026-11-29 · agreed with the user: §13 is the
change; it amends §3–§12 where it says so, and wins over them where they disagree.
Design: `docs/screens/fleet/projects-overview.md` (note, decisions, removals; rounds 4–7) and `docs/screens/fleet/projects-overview.html`
(mockup, switch **First version**; round 7 files on branch `design-fleet-projects-scheduled`, Dev takes them from there). The
mockup wins on looks; this spec wins on behaviour and data. **Round 7 option chosen by the user: B's title with A's bullets** (§13.1).
Builds on: `docs/superpowers/specs/2026-11-28-fleet-redesign.md` (Fleet rows, Ended today, Details, Needs you).

## 1. Problem

The user runs several projects through Manta's agents. When they open Fleet → **Projects** today, they get the same task rows as
the Agents view, just grouped by project. To learn where a project stands they read row titles and open tasks. They want what a
director gets from a product manager: one status and one plain sentence or two per project ("The file browser upgrade is about a
third done; login fixes landed this morning"), who is working on it, and what needs them. No endpoints, branches or file names.

**It worked when:** the user can tell where any active project stands in under 10 seconds without opening a task (checked by the
user on the live box), and in the first week no summary contains a file name, branch, address or code name (checked by reading the
stored summaries).

## 2. Appetite

Small: about one week of one developer. One new box module (the summary writer), one addition to the existing `agents:tasks` read,
and a new Projects layout built from existing row, card and Details components. That rules out anything that needs a plan or
history: the "Finished / In progress / Left to do" lists, stage words, time estimates, a model-judged health, plan sources (the
note's "later direction").

## 3. Scope

**In (v1, "First version" in the mockup):** per project: a status worked out from facts (Waiting on you / In progress / Quiet); a
model-written summary (≤ 2 sentences) with "updated N min ago" and a factual fallback; **Working now**, the only place a running
task appears (each agent's name once, then one line per task: ≤ 6-word phrase or the task title until a phrase exists, how long it has run,
Open session); the project's decision card and open-question line; the **Quiet** list (heading just "Quiet"); the page header counts; the
order and selection rules below. The page is only about what is current: no ended-today section anywhere in it. The First version and the
later direction share the same Working now list (no pills).

**Out (no-gos):** everything in the note's "later direction"; any "Ended today" section or list of ended or paused tasks on this page;
any change to the Agents view, the Details panel, the Needs you page
or the sidebar counts; summaries for Quiet projects; any new setting; showing summaries anywhere but Fleet → Projects; feeding the
model diffs, file contents or transcripts.

**The removals the user confirmed** (Projects view only; the Agents view keeps all of them): task rows shown by default; each
project's count line; the page-wide Ended today section **and any per-project Ended today section** (round 3); the page-top "N decisions
are waiting" card; full sections for projects with nothing running (a paused-only project becomes one Quiet line, Resume stays in the
Agents view); paused tasks of an active project are no longer listed on this page (round 3; Agents view keeps them); the "N projects with
nothing running" text beside the Quiet heading (round 3); the "· N tasks at once" text under an agent's name in Working now (round 3).

## 4. User stories and acceptance criteria

### P1 · See where every active project stands at a glance
- **AC-1** Given a project with a decision in Needs you, when Projects opens, then its heading shows **Waiting on you** (words plus
  the red label) and it is listed before every In progress project, whether or not anything is running in it.
- **AC-2** Given a project with at least one running row (status `in-progress`) and no decision, then it shows **In progress**.
- **AC-3** Given a project with only paused rows, or only activity in the last 7 days, and no decision, then it has no section and
  appears as one line under **Quiet**.
- **AC-4** Given a project with an open task question but no decision, then its status is not Waiting on you (questions never change
  the status), and the line "Open question, work carries on: <question> Answer →" shows in its section, or nowhere if it has no section.
- **AC-5** Ordering: Waiting on you projects first, then In progress; inside each group the most running tasks first, then by
  name. Quiet lines are newest activity first.
- **AC-6** *(amended §13: also a project with an enabled routine or scheduled task, AC-41)* A project appears only if it has a running or paused row, a waiting decision, or a task that started or ended in the last
  7 days. A registered project with none of these is not shown at all.
- **AC-7** The header reads "N active projects · A agents on T tasks": N = projects with a section (Waiting on you + In progress),
  A = distinct agents with a running row in any project section, T = running rows in those sections. Zero sections: header empty and
  the existing empty state ("No project is active…", mockup) shows, followed by Quiet if it has lines. The sidebar's Fleet number is
  unchanged (running tasks, as today).
- **AC-8** "Nothing needs you right now." shows above the projects only when no decision is waiting anywhere.
- **AC-9** Status is always words, never colour alone (test: the rendered status has its text label).

### P1 · A summary in outcome words, always with a fallback
- **AC-10** *(amended §13: title, short summary, More details, AC-33)* Given a project with a stored summary, then its text shows with "Summary by Manta · updated <relative time>".
- **AC-11** Given a project with no stored summary while one is being written, then the factual line (§6.5) shows with "Writing a
  fresh summary…".
- **AC-12** Given the last attempt failed and there is no stored summary, then the factual line shows with "Couldn't write a summary
  just now. Manta tries again in a few minutes."
- **AC-13** Given a stored summary and a newer attempt that is writing or failed, then the stored summary and its time keep showing.
- **AC-14** The status, the decision card, the question line and Working now render from the live read and never wait for the model
  (test: with the writer stubbed to hang, all four show).
- **AC-15** *(amended §13: length is trimmed, never a failure, AC-36)* A model answer that breaks the output rules (§6.3) is not stored: the attempt counts as failed (summary) or the phrase is
  dropped (phrase). Unit tests cover each rule.
- **AC-16** The box restarts: stored summaries and phrases still show, and no model call is made for a project whose inputs have not
  changed.

### P1 · Refresh rules that keep cost down
- **AC-17** *(amended §13: also Quiet projects with scheduled work, AC-41)* A project's first summary is written on the first check after it becomes Waiting on you or In progress.
- **AC-18** After a successful write, the next write for that project happens no sooner than 15 minutes later, and only if its
  inputs fingerprint (§6.4) changed. A failed attempt is retried no sooner than 5 minutes later.
- **AC-19** *(amended §13: except Quiet projects with an enabled routine or scheduled task, AC-41)* Quiet projects and the "Not in a project" group are never summarised.
- **AC-20** At most one attempt per project in flight and at most 2 attempts box-wide at once.
- **AC-21** When a summary is stored, the box sends the existing `agentFleet` hint, so an open Fleet page shows it without a reload.
- **AC-22** With no usable writer (no Summary model and no running session with a model of its own), no call is made and the project
  shows the AC-12 state.

### P2 · Who is working, and the details one click away
- **AC-23** Working now is the only place a running row appears. It lists each agent with a running row in the project once: avatar and
  name only (no task count). Under the name, one line per running row of that agent (newest first): the row's
  phrase, else its title (click → the existing Details panel for that row); how long it has run; and an **Open session** button that
  does what Open session does on today's rows. The agent's name is not repeated per line. No running row: "Nobody is working on
  <Project> right now — it's waiting on your decision." (Waiting on you) / "Nobody is working on <Project> right now." (otherwise),
  with the project's own name.
- **AC-24** The decision card shows, for a Waiting on you project, the newest decision's title, "<who> is waiting for your decision ·
  <age>" and, when there are several, "· and N more"; **Review →** opens the Needs you page. **Answer →** on the question line opens
  it too.
- **AC-25** *(Removed in round 3: the Ended today section.)* The page has no "Ended today" control or list anywhere, and no paused task
  is listed in a project's section (test: a project with a running, an ended-today and a paused row renders only the running one).
- **AC-26** Rows with no project are grouped under **Not in a project** after the project sections: same Working now and
  factual line, no summary, no Quiet line.
- **AC-27** Decisions with no project (a change made in a chat, an agent asking in its own conversation) show one decision card
  titled "Not tied to a project" at the top of the page, above the projects (see Assumptions).
- **AC-28** *(amended §13: the summary branch shows the title, AC-42)* The Quiet heading reads just "Quiet" (no count or other text beside it). The Quiet line is "Paused by you: <title>" when the project has a paused row (time: when it was paused); otherwise the
  newer of the stored summary (time: written) and the newest task that ended in the last 7 days, shown as "<title>: <its outcome
  sentence>" (time: ended).
- **AC-29** Agents view, Details, Needs you page and sidebar counts are unchanged (existing tests stay green, untouched).
- **AC-30** Older box (the read has no `projects` field): Projects renders today's grouped rows exactly as now.
- **AC-31** Box unreachable / loading: the existing read banner and loading skeleton (mockup states) show; controls that need the box
  are disabled with the existing "Unavailable until the box is reachable" title.
- **AC-32** Keyboard order per project: heading → decision card → Answer link → each Working now task line (phrase, then Open session); focus rings from
  existing tokens; targets ≥ 28 px; no sideways scroll at 900 and 1280 px, light and dark (visual check against the mockup).

## 5. Requirements

- **FR-001** The box computes, for each shown project, a summary record from a cheap model call; everything else on the page is
  computed from facts the box already records.
- **FR-002** Summaries and phrases are stored on the box and survive restarts.
- **FR-003** The box writes a summary only for Waiting on you / In progress projects, at most once per 15 minutes per project, only
  when the inputs changed (first write and 5-minute failure retry as in AC-17/18).
- **FR-004** The box rejects model output that breaks the output rules.
- **FR-005** The renderer builds the page from `agents:tasks` (with its new `projects` field) and `agents:needs-you`; status, order,
  header counts and Quiet selection are one pure, tested function.
- **FR-006** The page never shows a blank where a summary should be: stored text, or the factual line with a state note.
- **FR-007** Every control does something (repo rule): Review / Answer open Needs you, a Working now phrase opens Details and its Open session opens the
  session.

## 6. Technical approach (high level)

### 6.1 Parts touched
- **New** `src/server/projectSummaries.mjs`: the writer (inputs, fingerprint, due check, prompt, validation, store). Pure logic with
  injected I/O, like `routines.mjs` / `delegate.mjs`. Created and driven by `agents.mjs`, which already owns the Fleet read model.
- **Changed** `agents.mjs` `fleetTasks()`: adds `projects` to its answer (§6.6). It only *reads* the store; it never waits for a model.
- **Changed** `index.mjs`: passes the writer its model call (`oc.generateText` with `summaryModel.resolveCheapWriter`, the same pair
  `generateTitle` uses) and calls `check()` on the `agentFleet` hint.
- **Changed** renderer `src/renderer/agents/`: `fleetView.ts` gets the pure overview builder; `FleetPage.tsx` renders the new Projects
  layout (new small components as needed); existing `FleetRows`, `FleetDetails`, needs card and `useOpenTask` are reused.
- **Changed** `src/shared/types.ts`: the types in §6.6.

### 6.2 Summary inputs (per project, all already on the box) — *amended by §13.2*
Sent as plain data blocks, marked as data, capped at 6,000 characters total (oldest ended tasks dropped first):
1. Project name.
2. Optional: the project's knowledge overview text (the `## Briefing` section the knowledge layer already keeps per project), first
   600 characters, only if a cheap file read exists for this project; otherwise omitted. Dev flags it if no such read exists rather
   than building one.
3. Each running row (task or chat row) of the project, numbered `T1…`: agent name, title, `oneLiner`, checklist items with done /
   not done (≤ 10 items, ≤ 80 characters each), minutes running.
4. Tasks of the project that ended in the last 7 days, newest first, ≤ 15: title, outcome (`done` / `didnt-finish` / `interrupted` /
   `stopped`), its outcome sentence, how long ago.
5. The project's open decisions (titles) and open task questions (text, ≤ 120 characters each).
6. ~~The previous summary text~~ — removed 2026-12-01: a claim the current data does not show was carried forward for ever ("waiting on you: no credit" long after it was solved). The writer is given NO earlier text; every claim must be backed by a line of the data, and "waiting on you" only by a listed decision.

**Never:** diffs, file contents, branch names, transcripts, result texts.

### 6.3 Output and writing rules — *replaced by §13.3*
The model is asked for JSON only: `{"summary": string, "phrases": {"T1": string, …}}`. Instructions (pinned wording is Dev's, these
rules are not):
- Outcomes, not mechanics: no file names, endpoints, branches, code names, tool or model names.
- Say "waiting on you" when a decision is open.
- Never say something is finished unless a task with outcome `done` shows it. If unsure, say less.
- Summary: at most 2 sentences, at most 240 characters. Phrase: at most 6 words, an outcome ("Upgrading the file browser").

The box validates (FR-004). Parse after stripping a code fence; anything not JSON is a failed attempt. **Summary** rejected (attempt
fails, nothing stored) when: empty after trim; over 240 characters; more than 2 sentences (counted with `Intl.Segmenter`, granularity
`sentence`); contains a line break, a backtick, `://`, a token ending in a common source-file extension (`.ts .tsx .js .mjs .json .md
.py .go .rs .sh .yml .yaml .css .html`), or any running row's branch name of 4+ characters verbatim. **Phrase** dropped (title shows
instead) on the same checks with limits 1–6 words and 60 characters; a trailing full stop is removed first. Phrases for unknown
`T` numbers are ignored.

### 6.4 When it refreshes — *amended by §13.4*
- **Check passes:** on each `agentFleet` hint (trailing debounce 30 s) and a 5-minute backstop sweep (it catches throttles expiring).
  A pass reads `fleetTasks` and `needsYou` once for all projects.
- **Fingerprint:** a hash (`node:crypto` sha256) of: sorted running row keys with their title, `oneLiner` and checklist done/total;
  ended-in-7-days task ids with outcome; open decision ids and question ids. Running minutes and the previous summary are not in it.
- **Due** when all hold: status Waiting on you or In progress; fingerprint differs from the stored one or nothing is stored; no
  successful write in the last 15 minutes (a project with nothing stored is exempt); no failed attempt in the last 5 minutes; no
  attempt in flight for it; fewer than 2 in flight box-wide.
- **Writer:** `resolveCheapWriter(<newest running row's session id, else null>)`, so the Summary model is used and a session's own model
  is the fallback. `null` → no call, recorded as a failure (AC-22). Calls go through `oc.generateText` (30 s timeout, `""` on error =
  failure).
- After a successful store: `agentFleet` hint. Starting an attempt: also a hint, so "Writing a fresh summary…" can show (the
  `writing` flag lives in memory only).

### 6.5 Fallback line (factual, built by the renderer)
Parts in this order, zero parts left out: "1 agent is working on this project." / "N agents are working on this project."; "It's
waiting on your decision." (Waiting on you only); "1 task finished today." / "N tasks finished today." (ended today with outcome
`done`). All parts zero: "Nothing is running right now." Relative times reuse the existing helper (`relativeAgo` or the Fleet
equivalent), no new formatter.

### 6.6 Storage and wire contract — *amended by §13.5*
**Store:** `~/.manta/agents/.project-summaries.json` (under the agents root, beside `.fleet.json`; atomic temp-file + rename; writes
serialised with the existing `async-mutex`). Shape:
```json
{ "version": 1,
  "projects": { "<slug>": { "text": "…", "writtenAt": 0, "phrases": { "<row key>": "…" },
                            "fingerprint": "…", "failedAt": null, "failure": null } } }
```
Phrases are keyed by the `agents:tasks` running row `key`; at each write only the current rows' phrases are kept. An entry not written
for 30 days is pruned. A missing or unreadable file reads as empty (logged), never as an error to the page.

**Wire:** `agents:tasks` (`FleetTasks`) gains one optional field. The renderer treats its absence as an older box (AC-30).
```ts
interface FleetProjectSummary {
  state: "ready" | "writing" | "failed";   // ready: text stored and no attempt running or failed since
  text: string | null;                     // null: never written
  writtenAt: number | null;
  phrases: Record<string, string>;         // running row key → phrase (≤ 6 words)
}
interface FleetProject {
  slug: string;
  name: string;
  summary: FleetProjectSummary | null;     // null: nothing stored and no attempt yet
  lastEnded: { title: string; sentence: string; endedAt: number } | null; // newest task ended in the last 7 days
  activeWithin7d: boolean;                 // a task started or ended in the last 7 days
}
interface FleetTasks { /* existing fields */ projects?: FleetProject[] }
```
`projects` lists every registry project that has a running or paused row, a task started or ended in the last 7 days, a pending
change attributed to it, or a task that ended on a decision not yet reviewed (so the renderer can name decision-only projects). Status,
order, Working now, the decision card and the question line are worked out in the renderer from `running`, `ended`, this list and
`agents:needs-you` (decisions = pending changes, reviews with `endedBlocked`, chat questions; questions = task questions), with the
same counting as `needsCounts` today. Working now needs no new row fields: each line uses the running row's `key` (phrase lookup and
Details), `startedAt` (time running), `agentSlug`, and `window` / `sessionId` (Open session, exactly as today's rows). The existing
`ended` rows are used only to count "tasks finished today" for the factual line; no ended or paused row is rendered. (Round 3 removed no
wire field: the Ended today section was built from existing rows only.)

## 7. Libraries considered (numbers fetched 2026-11-29 from the npm registry, npm downloads API and GitHub API)

| Need | Chosen | Considered and why not |
|---|---|---|
| Model call | Existing `oc.generateText` + `summaryModel.resolveCheapWriter` (in the project, already writes titles) | `ai` (Vercel AI SDK) 7.0.184, 2026-11-27, 42.7M/wk, 28.3k★, Apache-2.0, 3 deps: a second model client with its own keys and provider setup, while opencode already holds the user's sign-ins. Browser Summarizer API (guide `summarizer`): runs on the client, but the inputs live on the box and the Electron build's support is not guaranteed. |
| Output validation | Small hand-written checks (≈ 30 lines) | `zod` 4.6.7, 2026-10-12, 435M/wk, 44.5k★, MIT, 0 deps: excellent, but the shape is two fields and the real rules (sentences, word count, mechanics words) are custom checks zod would only wrap; not worth a new runtime dependency on the box. Revisit if a later version adds the three lists. |
| Sentence counting | `Intl.Segmenter` (built into Node and Chromium) | A regex: wrong on abbreviations and decimals. |
| Scheduling / throttle / concurrency | Fingerprint + timestamps in the store, a 5-min sweep and the existing `agentFleet` hint (pattern of `fleetHints.mjs`); "≤ 2 in flight" is a counter | `bottleneck` 2.19.5, last release 2019-08-03, last push 2024-01-23, 14.1M/wk, 2.0k★, MIT: unmaintained, and it rate-limits calls while we need a "due" decision from stored state. `p-limit` 7.3.3, 2026-09-18, 431M/wk, 2.9k★, MIT, 1 dep: fine, but a two-slot counter beside the due check is trivially small. `p-debounce` 6.0.0, 2026-10-15, 853k/wk, MIT: the 30 s debounce is one timer. The box's routine engine (`croner`): for user schedules; this is an internal sweep like the delegate's. |
| Persistence | Atomic JSON file like `.fleet.json`, serialised with `async-mutex` (already a dependency: 0.5.0, 16.9M/wk, 1.4k★, MIT, last push 2025-07-19) | `lowdb` 7.0.1, last release 2023-12-26, 2.1M/wk, 22.6k★, MIT: adds nothing over the box's existing atomic-write pattern. SQLite: the box opens opencode's DB read-only only; a new DB for a few KB of text is overkill. |
| Fingerprint | `node:crypto` sha256 | none needed |
| Relative time | Existing `relativeAgo` / Fleet helper | `date-fns` 4.4.0, 2026-05-29, 113M/wk, 36.7k★, MIT: the app already has a helper; adding a date library for one label isn't justified. |
| Layout by width | CSS container queries, as in the v10 Fleet (guides `size-aware-styling`, `responsive-design`) | Media queries: the list width, not the window, decides. |
| Rows, Details, needs card | Existing Fleet components, unchanged | none |
| Test fixtures | Existing node:test (server) and Vitest + jsdom (renderer) | none |

## 8. Design
Done and agreed: `docs/screens/fleet/projects-overview.html` (First version) and its note. No further design work. States to build:
ideal, summary being written, summary failed, nothing active, loading, box unreachable (all in the mockup's state switch).

## 9. Risks and rabbit holes
- **The writer's inputs read Needs you every pass,** which asks git and opencode. Bounded by the 30 s debounce and 5-minute sweep; if
  it shows up in the box's stall recorder, read decisions from the cheaper parts only (pending changes, unreviewed ended-on-decision
  tasks). Don't optimise before measuring.
- **The `oneLiner` changes often** (it can be a session's last short line), so the fingerprint changes often; the 15-minute throttle is
  what bounds cost. Worst case is about 4 calls per busy project per hour.
- **Mechanics leaking into words:** the checks in §6.3 catch the obvious cases only; the prompt carries the rest. The success measure
  in §1 checks it in practice.
- **Don't build plan sources, stage words or estimates** "while in there". They are v2/v3 and need their own spec.
- **Knowledge overview read:** use it only if a cheap read exists; never widen the knowledge layer for this.

## 10. Assumptions (choices made, not asked)
1. **Decisions with no project** (a change made in a chat, an agent asking in its own conversation) get one "Not tied to a project"
   decision card at the top. Without it they'd vanish from Projects now the page-top card is gone; the sidebar count alone would point
   at nothing on the page.
2. **Working now shows each agent's name once with one line per task** (design round 2; round 3 dropped the "N tasks at once" text); the header counts agents and tasks separately.
3. **One decision card per project** (newest decision named, "and N more"), matching the mockup's single card.
4. **Rows with no project** go under "Not in a project", with no summary, rather than being dropped.
5. **A failed attempt is retried after 5 minutes,** which is what "tries again in a few minutes" promises; successful writes keep the
   15-minute limit.

## 11. Open questions
None blocking. Assumption 1 is the one the user may want to revisit; the build doesn't depend on the answer. Round 7: none blocking (assumptions in §13.7).

## 12. Hand-off (for @dev and @reviewer)

**Goal:** replace Fleet → Projects with a director-level overview: per project, one status from facts, a ≤ 2-sentence summary written
by the cheap Summary model (refreshed at most every 15 minutes, only on change, stored on the box), who is working now, its decision
card / question line, where Working now is the only place running tasks appear (agent name once, one line per task with time and Open session); no ended or
paused rows on the page; idle projects become one Quiet line.

**Spec:** `docs/superpowers/specs/2026-11-29-fleet-projects-overview.md`. Mockup (looks): `docs/screens/fleet/projects-overview.html`,
switch "First version". Note: `docs/screens/fleet/projects-overview.md`.

**Must keep:** the Agents view, Details panel, Needs you page and sidebar counts unchanged; an older box without `projects` gets
today's view; status / decision card / Working now never wait for the model; no technical words in summaries or phrases; every
control does something; no new dependency (see §7; flag any component the table doesn't cover instead of building it).

**Acceptance criteria:** AC-1 … AC-32 in §4 (AC-25 removed in round 3: 31 remain). Each needs a test or a stated manual check (AC-32 and §1's measure are manual/visual).

**Where:** new `src/server/projectSummaries.mjs` (+ `projectSummaries.test.mjs`, injected fakes only, never live opencode); `agents.mjs`
`fleetTasks()` adds `projects`; `index.mjs` wiring; `src/shared/types.ts`; `src/renderer/agents/fleetView.ts` (pure overview builder +
tests) and `FleetPage.tsx` (+ `FleetPage.test.tsx`). Front-end work follows the modern-web-guidance rule (guides `html`,
`size-aware-styling`, `responsive-design`, `accessibility`).

**How to check:** targeted while iterating: `node --import ./scripts/testSandbox.mjs --test src/server/projectSummaries.test.mjs`,
`npx vitest run src/renderer/agents/fleetView.test.ts src/renderer/agents/FleetPage.test.tsx`. Full check once at the end on a
Freestyle VM, not this box: `npm run typecheck && npm test` (e.g. `~/.local/bin/fs-run.sh manta <worktree> 'npm ci && npm run
typecheck && npm test'`). Visual: compare the built page with the mockup's First version at 900 and 1280 px, light and dark.

## 13. Round 7 change: title, short summary, More details, full context (ready to build)

**Problem.** The live v1 summary is one ≤ 2-sentence line written only from running and ended tasks. Two things go wrong. It reads
as one flat sentence, so the user can't scan where a project stands and then dig in. And the writer doesn't see the project's
routines or scheduled follow-ups, so between runs it can say nothing is going on while a check is set to run tonight. One live
summary also said a design-only task was "merged". The user wants one full, relevant summary written by a model that has the whole
context. **It worked when:** in the first week no stored summary says "merged" or "shipped" without a task that ended Done, and none
says nothing is going on for a project with a routine or scheduled task set (checked by reading the stored summaries; the box
enforces this through the prompt's rules and inputs, not by scanning the answer).

**Appetite:** 2–3 days of one developer, on top of what's built. It rules out a separate scheduled-work list or status, a
"Scheduled" section, prescribed wording, release tracking and open pull requests (§13.2).

**In:** the three-part text (§13.1); routines and scheduled tasks as writer context (§13.2); two claim rules in the prompt (§13.3); writing and
refreshing Quiet projects that have scheduled work (§13.4); the store and wire changes (§13.5). **Out:** anything in the design
note's rounds 4–6 that round 6/7 removed (Scheduled list, On a schedule status, scheduled markers in Working now); any new status;
any new setting; Read more / Read less (round 5, never built, dropped); summaries for "Not in a project"; any change to Working
now, the decision card, the question line, the Agents view, Details, Needs you or the sidebar.

### 13.1 What the model writes (option chosen: B's title, A's bullets)
Per project, one call writes, as before together with the Working now phrases:
1. **Title:** an outcome headline of where the project stands, never the project's name (the heading already says it). At most 60
   characters. Example: "Speaker names done; audio check waits on you".
2. **Short summary:** 1–2 sentences, at most 200 characters, adding the next most important point without repeating the title.
3. **More details:** 3–5 bullets, no headings, most important first, decisions waiting for the user first. A longer, readable,
   non-technical picture: work now, finished, what's set to run, what's next. One sentence per bullet, at most 120 characters.

Every sentence at most 25 words (a prompt rule; the box does not count words). Title, short summary and details share one
"Summary by Manta · updated N min ago".

**Page, per project section** (round 7 note, "Page order"): heading + status → title → short summary → "Summary by Manta · updated
N min ago" → **More details** (a native `<details>`; collapsed by default; open/closed kept per project while the page is open,
not saved; left out when there are no bullets) → decision card / question line → Working now. The title is a styled paragraph, not
a heading. Writing or failed with nothing stored: the factual line and its state note as today (AC-11/12), no title, no More
details.

### 13.2 What the writer gets (adds to §6.2)
Everything in §6.2 stays (name, briefing, running rows, ended tasks, decisions, questions). Added, as data blocks:
1. **The project's routines** (enabled only; folder → project with the same `projectOfDir` the Fleet read uses), numbered `R1…`, ≤ 10:
   name, cadence in plain words, next run (relative), the last run's report title and whether that run finished (done) or not
   (failed / timed out / needs input / running). Manta housekeeping routines (kinds `agent-refresh`, `fleet-checkup`) and routines
   whose folder maps to no project are never given.
2. **The project's scheduled tasks** (follow-ups, `schedule.mjs` jobs; enabled only), numbered `S1…`, ≤ 10: label, the chat's
   name, next run (relative), once or repeating. Project = the chat's folder (its session's directory, through the existing cached
   session→directory lookup) → `projectOfDir`. A routine moved into a chat is a scheduled task and is listed once, as that.
3. **Per ended task, "in the project: yes / no / unknown"** — the branch verdict the Fleet already computes for the ended rows'
   outcome sentence (`landed` / `unmerged` / anything else). This is the only "merged" fact given.
4. The previous **title, short summary and bullets** (instead of the previous single text), to keep wording that is still true.

Each line ≤ 160 characters. Total data cap raised to 8,000 characters; oldest ended tasks are dropped first, then scheduled tasks
from the latest next run, then routines likewise.

**Out of scope, on purpose:** "released / not released" and open pull requests. The box has no general notion of a release, and
pull requests need the forge's API per repository, with credentials and network calls on every pass — not a cheap read. The prompt
tells the model not to talk about releases. A later spec can add pull requests where `gh` is signed in.

### 13.3 Output, trimming and checks (replaces §6.3)
JSON only: `{"title": string, "summary": string, "details": [string, …], "phrases": {"T1": string, …}}`. Instructions (wording is
Dev's, these rules are not): §13.1's shapes and limits; outcome words only (no file names, endpoints, branches, code, tool or model
names); only what the inputs show; say "waiting on you" when a decision is open; never say something is finished, shipped or merged
unless a task ended `done` — and "merged" / "in the project" only for a done task marked in the project; don't talk about releases;
mention routines and scheduled tasks plainly and only where they say something; never say nothing is going on while a routine or
scheduled task is set to run; keep the previous wording where still true.

**Parse:** strip a code fence; not JSON, or `title` / `summary` missing or empty after trim → the attempt fails (nothing stored).
`details` not an array → no bullets; a non-string or empty bullet is dropped; a leading `-`, `•` or `*` is removed.

**Trim, never reject for length, never retry for length** (sentences and words with `Intl.Segmenter`):
- Title over 60 characters → cut at the last word boundary that fits with "…"; a trailing full stop is removed.
- Short summary → keep whole sentences from the start while ≤ 2 sentences and ≤ 200 characters; if the first sentence alone is over
  200, cut it at the last word boundary with "…".
- More than 5 bullets → keep the first 5. A bullet over 120 characters → its first sentence if that fits, else cut at the last word
  boundary with "…". Fewer than 3 bullets are kept as they are.
- Phrases: unchanged (§6.3 rule: an invalid phrase is dropped and the task title shows).

**Mechanics checks** (§6.3's list: line break, backtick, `://`, source-file token, a running row's branch name): in the title or
the short summary → the attempt fails; in a bullet → that bullet is dropped.

**No claim checks on the output (decision by the lead, 2026-11-29; overrides the first version of this section).** The box does
not scan the model's prose for "merged", "shipped" or "nothing is going on": text-pattern checks on free prose are fragile and
would throw away good summaries. The two claims are **writing rules in the prompt**, backed by accurate inputs (§13.2): each
finished task says whether it ended Done and whether its changes are in the project, and the routines and scheduled tasks are
listed. The rules, in the prompt's words: *finished / shipped / merged only for a task that ended Done, and "merged" or "in the
project" only for a Done task marked in the project: yes* and *never say nothing is going on, planned or scheduled while a routine
or scheduled task is listed*. Only the mechanics checks above fail an attempt.

### 13.4 When it refreshes (amends §6.4)
- **Who is written:** Waiting on you and In progress projects, as today, **plus Quiet projects with at least one enabled routine or
  scheduled task** (given to the writer). Their status stays **Quiet**. Projects with neither, and "Not in a project", are never
  written.
- **Fingerprint** adds: each routine's id, cadence, enabled, and its last run's id and status; each scheduled task's id, cadence
  and label; each ended task's in-project verdict. Next-run times are not in it (they move after every run and would force a
  rewrite each time).
- **Triggers:** the existing `agentFleet` hint, plus the existing bus events `routines.updated` and `schedule.updated`, all into the
  same 30 s debounce; the 5-minute sweep stays. A pass reads routines and scheduled tasks once for all projects.
- **Throttle:** unchanged — first write on the first check, then at most once per 15 minutes and only on a changed fingerprint;
  failures retried after 5 minutes; ≤ 1 in flight per project, ≤ 2 box-wide. A stored entry without a title (written by v1) is due
  on the next check even with an equal fingerprint, still under the 15-minute rule, so each project is rewritten once after the
  upgrade.
- **Writer for a Quiet project:** no running session → `resolveCheapWriter(null)` (the Summary model only); none → no call,
  recorded as a failure (AC-22).

**Quiet line** (amends AC-28; the design note has no Quiet line with a title, so this is an assumption, §13.7): "Paused by you: …"
still wins; otherwise the newer of the stored **title** (time: written) and the newest task ended in the last 7 days. An entry
written by v1 shows its text, as today. The short summary and More details don't show under Quiet.

### 13.5 Store and wire (amends §6.6)
**Store** `~/.manta/agents/.project-summaries.json` becomes `version: 2`:
```json
{ "version": 2,
  "projects": { "<slug>": { "title": "…", "short": "…", "details": ["…"], "writtenAt": 0, "phrases": { "<row key>": "…" },
                            "fingerprint": "…", "failedAt": null, "failure": null } } }
```
A v1 file is read as is: an entry's `text` reads as `short`, with `title: null` and `details: []`; every write saves the v2 shape.
Nothing to run by hand; an existing box converges on its own (repo rule: upgrades are automatic). Missing or unreadable file:
empty, as today.

**Wire** `FleetProjectSummary` gains optional fields; `text` stays:
```ts
interface FleetProjectSummary {
  state: "ready" | "writing" | "failed";
  text: string | null;        // = short; kept so an older renderer still shows one line
  title?: string | null;      // absent on an older box; null: written by v1, or never written
  short?: string | null;
  details?: string[];         // 0–5 bullets
  writtenAt: number | null;
  phrases: Record<string, string>;
}
```
**Renderer fallback:** no `title` (absent or null) → render `text` exactly as v1 (no title, no More details). `FleetProject`'s list
(§6.6) also includes a project with an enabled routine or scheduled task, flagged with one optional boolean, `scheduled?: boolean`
(built clarification: without it the page cannot tell such a project from one with nothing to show, since `activeWithin7d` is
about tasks). No other wire change.

### 13.6 Acceptance criteria (round 7; fake the model in every test, never live opencode)
- **AC-33** A stored v2 entry renders, in order: title, short summary, "Summary by Manta · updated …", a collapsed native
  `<details>` "More details" holding the bullets as a list, then the decision card / question line and Working now. Toggling one
  project keeps its state across a re-render (a new `agents:tasks` read) and doesn't change another project's. No bullets → no
  More details.
- **AC-34** Compatibility: a summary without `title` (older box) renders `text` as v1 with no title and no More details; the box's
  wire for a v2 entry carries `text` equal to `short`.
- **AC-35** Nothing stored and writing / failed → the factual line and its note, no title, no More details. A stored v2 entry with a
  newer attempt writing or failed → the stored title, summary, bullets and time keep showing.
- **AC-36** Trimming (unit tests): an 80-character title → ≤ 60, ends "…", cut at a word boundary; a 3-sentence summary → its first
  2; a single 260-character sentence → ≤ 200 with "…"; 7 bullets → 5; a 150-character bullet → ≤ 120. Each case is stored, counts
  as a success, and the fake model is called exactly once.
- **AC-37** Not JSON, missing or empty title or summary → failed, nothing stored. A file name in the title or summary → failed; a
  file name in one bullet → only that bullet is dropped.
- **AC-38** Inputs (assert on the prompt the fake receives): every enabled routine of the project with name, cadence, next run, last
  report title and finished-or-not; every enabled scheduled task with label, chat name and next run; each ended task's
  in-the-project word. Not included: disabled items, another project's items, `agent-refresh` and `fleet-checkup` routines; a
  routine moved into a chat appears once.
- **AC-39** Finish claims are a prompt rule: the prompt carries the rule (finished / shipped / merged only for a task that ended
  Done; "merged" / "in the project" only for a Done task marked in the project: yes; no talk of releases), and every ended task
  line carries its outcome and its in-the-project word (yes for a landed branch, no for an unmerged one, unknown otherwise, and
  a task that ended in anything but Done is never marked yes). The box does not scan the answer: an answer containing "merged"
  is stored like any other.
- **AC-40** Scheduled-work claims are a prompt rule: the prompt carries the rule (never say nothing is going on, planned or
  scheduled while a routine or scheduled task is listed) and lists those items; an answer saying "Nothing is going on." is stored
  like any other.
- **AC-41** A project with no running row, no decision, no recent task and one enabled routine: listed in `projects`, shown under
  Quiet (status Quiet), written on the first check. A run of that routine ending (`routines.updated`, new last-run id) → a check
  within 30 s, rewritten if ≥ 15 minutes since the last write. Only the next-run time changing → no call. Adding, editing or
  removing a scheduled task (`schedule.updated`) → a changed fingerprint. A project whose routines are all disabled and that has no
  other activity → not listed, never written.
- **AC-42** Quiet line: paused row → "Paused by you: …"; else the newer of the stored title (time: written) and the newest ended
  task; an entry from v1 shows its text.
- **AC-43** A v1 store file: its texts show after the upgrade; each project is rewritten once on a later check (15-minute rule
  respected), and the file is saved as `version: 2`.
- **AC-44** AC-1 … AC-32 still hold except where §13 amends them (existing tests updated only where §13 changes the expected text).

### 13.7 Assumptions (round 7)
1. **Quiet line shows the title** (not the short summary): one line per Quiet project, and the title is the one-line headline. The
   design note doesn't show it; the Designer may still change the look, not the rule.
2. **No output claim checks** (lead's decision): fragile text patterns would reject good summaries; accurate inputs and explicit
   prompt rules carry the two claims instead. If reading the stored summaries in week one still shows false claims, the follow-up
   is better inputs or a stronger prompt, not a pattern filter.
3. **The 25-word sentence rule is a prompt rule only;** cutting a sentence in the middle reads worse than a long one.
4. **Phrases keep v1's rule** (dropped when invalid, never trimmed): a cut 6-word phrase reads badly and the task title is a fine
   fallback.

### 13.8 Libraries considered (round 7; numbers fetched 2026-11-29 from the npm registry and downloads API)
| Need | Chosen | Considered and why not |
|---|---|---|
| Trimming at a sentence / word end | `Intl.Segmenter` (built into Node and Chromium; already used for counting) | A regex: wrong on abbreviations and decimals. |
| "More details" disclosure | Native `<details>` / `<summary>` (guides `search-hidden-content`, `html`, `accordion`) | `@radix-ui/react-collapsible` 1.2.1, 2026-10-12, 61.8M/wk, MIT, 8 deps: not in the project, and the native element already gives one tab stop, Enter/Space and the announced open state. |
| Reading routines and scheduled tasks | Existing routines engine list and `schedule.mjs` store, existing `projectOfDir` and session→directory lookup | none needed |
| Everything else | As §7 (model call, store, fingerprint, scheduling) | No new dependency. |

### 13.9 Hand-off (round 7, for @dev and @reviewer)
**Goal:** each project's model-written text becomes a title (≤ 60), a short summary (1–2 sentences, ≤ 200) and 3–5 bullets behind
a native "More details"; the writer also sees the project's routines, scheduled tasks and whether ended work is in the project;
over-long output is trimmed, never rejected; the "merged/shipped" and "nothing going on" rules are in the prompt, backed by
accurate inputs (no output check); Quiet projects with scheduled work are written and refreshed but stay Quiet.

**Must keep:** statuses, Working now, decision card, question line, Agents view, Details, Needs you and sidebar unchanged; status
and Working now never wait for the model; older boxes and older renderers keep working (`text` = short; no `title` → v1 render); no
new dependency; no scheduled-work section, status or prescribed wording; existing boxes upgrade with no manual step.

**Acceptance criteria:** AC-33 … AC-44 (§13.6), plus §1/§13 success measures (manual: read the stored summaries in week one).

**Where:** `src/server/projectSummaries.mjs` (+ test), `index.mjs` (new `readScheduled` dependency, the two bus triggers),
`agentsFleetTasks.mjs` / `agents.mjs` (ended-task verdict into `recentEnded`; projects with scheduled work in `projects`),
`src/shared/types.ts`, `src/shared/fleetProjects.mjs` (Quiet line), `src/renderer/agents/FleetProjects.tsx` (+ tests). Design files:
take them from branch `design-fleet-projects-scheduled` (don't recreate). Front-end follows modern-web-guidance (`html`,
`search-hidden-content`, `accessibility`).

**How to check:** targeted while iterating: `node --import ./scripts/testSandbox.mjs --test src/server/projectSummaries.test.mjs`,
`npx vitest run src/renderer/agents/fleetView.test.ts src/renderer/agents/FleetPage.test.tsx`. Full check once at the end on a
Freestyle VM (`npm run typecheck && npm test`), not this box. Visual: the mockup's round 7 at 900 and 1280 px, light and dark.
