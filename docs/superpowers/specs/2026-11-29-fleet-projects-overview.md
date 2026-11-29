# Fleet · Projects overview, first version

Status: ready to build · 2026-11-29 · design agreed with the user (rounds 2 and 3 applied: see the note's "Changed in round 2" and "Final changes (round 3)")
Design: `docs/screens/fleet/projects-overview.md` (note, decisions, removals) and `docs/screens/fleet/projects-overview.html`
(mockup, switch **First version**). The mockup wins on looks; this spec wins on behaviour and data.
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
- **AC-6** A project appears only if it has a running or paused row, a waiting decision, or a task that started or ended in the last
  7 days. A registered project with none of these is not shown at all.
- **AC-7** The header reads "N active projects · A agents on T tasks": N = projects with a section (Waiting on you + In progress),
  A = distinct agents with a running row in any project section, T = running rows in those sections. Zero sections: header empty and
  the existing empty state ("No project is active…", mockup) shows, followed by Quiet if it has lines. The sidebar's Fleet number is
  unchanged (running tasks, as today).
- **AC-8** "Nothing needs you right now." shows above the projects only when no decision is waiting anywhere.
- **AC-9** Status is always words, never colour alone (test: the rendered status has its text label).

### P1 · A summary in outcome words, always with a fallback
- **AC-10** Given a project with a stored summary, then its text shows with "Summary by Manta · updated <relative time>".
- **AC-11** Given a project with no stored summary while one is being written, then the factual line (§6.5) shows with "Writing a
  fresh summary…".
- **AC-12** Given the last attempt failed and there is no stored summary, then the factual line shows with "Couldn't write a summary
  just now. Manta tries again in a few minutes."
- **AC-13** Given a stored summary and a newer attempt that is writing or failed, then the stored summary and its time keep showing.
- **AC-14** The status, the decision card, the question line and Working now render from the live read and never wait for the model
  (test: with the writer stubbed to hang, all four show).
- **AC-15** A model answer that breaks the output rules (§6.3) is not stored: the attempt counts as failed (summary) or the phrase is
  dropped (phrase). Unit tests cover each rule.
- **AC-16** The box restarts: stored summaries and phrases still show, and no model call is made for a project whose inputs have not
  changed.

### P1 · Refresh rules that keep cost down
- **AC-17** A project's first summary is written on the first check after it becomes Waiting on you or In progress.
- **AC-18** After a successful write, the next write for that project happens no sooner than 15 minutes later, and only if its
  inputs fingerprint (§6.4) changed. A failed attempt is retried no sooner than 5 minutes later.
- **AC-19** Quiet projects and the "Not in a project" group are never summarised.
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
- **AC-28** The Quiet heading reads just "Quiet" (no count or other text beside it). The Quiet line is "Paused by you: <title>" when the project has a paused row (time: when it was paused); otherwise the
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

### 6.2 Summary inputs (per project, all already on the box)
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
6. The previous summary text, if any, with the instruction to keep its wording where it is still true.

**Never:** diffs, file contents, branch names, transcripts, result texts.

### 6.3 Output and writing rules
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

### 6.4 When it refreshes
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

### 6.6 Storage and wire contract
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
None blocking. Assumption 1 is the one the user may want to revisit; the build doesn't depend on the answer.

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
