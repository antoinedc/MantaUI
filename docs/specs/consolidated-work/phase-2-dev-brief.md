# @dev brief — Consolidated work, phase 2: topic store and the migration in report-only mode

Spec: `docs/specs/consolidated-work/spec.md` (§1 measurements, §2 data model, §7 migration, §9 cost, §11 decisions, **§12
amendments made by this brief**). Plan: `plan.md` (phase 2). Phase 1 (`phase-1-dev-brief.md`, PR #1885) gives you the session
`role` (`src/shared/sessionRail.mjs` `sessionRole`) and the origin + `source_ref` of background prompts
(`src/server/promptOrigins.mjs`). **Base your branch on `phase-1-fix-round-from-owner`** (rebase on `main` once #1885 merges).
On return, send the branch to @tech-lead for owner review.

**What phase 2 is:** the box builds a *plan* for sorting every visible conversation into topics, writes it and a report, and
**applies nothing**. Nothing the founder sees changes: no sidebar, chat, Fleet, notification or message differs from phase 1.

## Rules for this task
- **No controls at all.** Phase 2 adds no button, menu, setting, page, card, toast or confirmation, and no renderer code. The
  founder decided (§11 Q1) there is no "Undo the sorting" control; undo by run id is a box-side function only. Anything you
  think needs a control → stop and report it; don't build it.
- **Nothing visible, nothing posted.** No message is posted into any chat, no session is created, renamed, moved or deleted, no
  tmux window is touched, no request / job / routine / schedule / handoff record is written. The OpenCode DB is read only, in the
  db worker (`dbOffload` / a new `dbTasks` task with a time budget), never on the main thread.
- **Heavy work on Freestyle only:** builds, `npm run typecheck`, full suites run through `~/.local/bin/fs-run.sh manta
  <worktree> '<cmd>'` (with `FSRUN_OUT` for logs). Fix loops run targeted tests only (single `node --test` files, `vitest
  related`); the full check (`npm ci && npm run typecheck && npm test`) runs **once at the end**, and again only if code changed
  after it. Single test files and the corpus-gate script may run locally (read-only, on copies).
- Draft PR at most; **never merge**. Existing boxes converge on update with no manual step (the new store is created on first
  use; the planner starts with the server).
- Repo rules that bite here: new state files only through `statePath()`; model one-shots on Anthropic / OpenAI only through the
  hidden-session strict path (`generateTextStrict`, writer from `summaryModel.resolveCheapWriter`), never the session-less
  endpoint (`docs/repo-notes/auto-rename-oneshots.md`); per-event / per-sweep work proportional to what changed; tests never touch
  `~/.manta` or the live OpenCode DB (`opencodeV2DbFixture.mjs`, `MANTA_STATE_HOME` sandbox).
- Tracking vocabulary: topics record facts. No review / verdict / phase / role words, no agent names in code paths;
  `src/server/requests/noWorkflowVocabulary.test.mjs` is extended to scan `src/server/topics/`.

## Decisions made in this brief (record them in spec §12; owner's call, two-way doors)
1. **Own SQLite file, not the request store.** Tables go in `statePath("topics","state.sqlite")` with its own `PRAGMA
   user_version = 1`, not schema 5 of `requests/state.sqlite`. Why, from the code: (a) the request store refuses to open at a
   `user_version` above its own (`store.mjs`: `unsupported_version`), so bumping it to 5 would switch request tracking off on any
   box that rolls back this release — the spec's "older code ignores additive tables" was wrong for a version bump; (b) every
   request-store transaction bumps `meta.revision` and fires `onCommit`, so ~200 migration transactions would wake every request
   watcher; (c) the migration's `BEGIN IMMEDIATE` writes would contend with tracking's writer (busy timeout 1 s). Nothing is
   rewritten in a new file, so no copy-first backup is needed. Phase 3 reads request facts through the request store's read
   functions (or a read-only `ATTACH`), not same-file joins. A corrupt or newer-version topics file → the planner refuses and logs
   once; it never replaces the file and request tracking is unaffected.
2. **Only one RPC in phase 2:** `topics:migration {runId?}` → the latest (or named) run and its report JSON. `topics:thread`,
   `topics:list`, `topics:membership`, `topics:move`, `topics:undo-move`, `topics:seen` ship in phase 3 with their screens (no
   unused channels). No bus hint.
3. **Apply and undo are built and tested now, but not called at boot.** `applyRun(runId)` and `undoRun(runId)` exist in the topic
   store, are exercised by tests and by the corpus gate on a scratch copy; the server's boot / sweep path calls only the planner.
   Phase 3 wires `applyRun`. This is what makes the undo and resume tests real before anything depends on them.
4. **The model pass respects the founder's background-work setting in phase 2.** It is batch background work
   (`backgroundBudget.check` / `record`, batch semantics). Level Off or a refusal → that unit takes the deterministic fallback
   with reason `background budget`, retried at the next daily re-plan. (Phase 3 decides separately whether the apply run may
   bypass it, spec §7.6.) Plus the hard cost cap below, which holds whatever the setting.
5. **Cadence:** first plan 2 minutes after boot (not during startup); the 60 s sweep only *resumes* an unfinished run (a bounded
   number of units per tick); a new full run at most once per 24 h, or at once when the planner `version` changes. The last 5
   runs are kept, older run rows deleted.

## What to build

### A. Topic store (`src/server/topics/store.mjs`)
Tables of spec §2 **except** `live_card` and `background_item` (phase 4): `topic`, `topic_message`, `topic_move`,
`topic_source`, `topic_outcome`, `topic_link`, `project_thread`, `topic_migration`, `topic_migration_unit`. Indexes:
`topic_message(topic_id)`, `topic(project_slug, done_at)`, `topic_migration_unit(run_id, state)`. Lazy open like the request
store (construction creates nothing), WAL, 0600 file in a 0700 dir. One writer; each unit applied in its own `BEGIN IMMEDIATE`
transaction. Functions: `savePlanUnit`, `finishRun`, `latestRun`, `applyRun(runId)` (per unit: topics → `project_thread` →
`topic_source` / `topic_message` rows with `reason: "migration"` and the `run_id` → unit `applied`), `undoRun(runId)` (deletes
every row carrying that `run_id` **except** membership rows whose current `reason` is not `migration` and any topic that still
has such a row; marks the run `undone`; a plan-only run is just marked `undone`), and `pruneRuns(keep = 5)`.

### B. Status computation (`src/server/topics/status.mjs`, pure)
`topicStatus(facts, now)` → `waiting | inProgress | done | open` in the order of spec §2, and `isOlder(topic, now)` (outcome seen
+ 2 days). Facts in: open questions / permissions per session, tracker holds, last work outcome, running / queued / paused jobs
and subagents, a running turn, `done_at`, newest member message time. Nothing is stored. Used by the report now, by the screens
in phase 3.

### C. The planner (`src/server/topics/migration.mjs`, I/O injected)
Implements spec §7.2–§7.4 and §7.6 into **plans**, not rows:
1. **Units.** In scope: every sidebar row today (tmux windows + the tree's window-less rows), every conversation of the agents'
   homes, every session named by a request, job or routine-run record of the last 90 days. A handoff chain (handoff engine's
   `replacedBy` links) is **one unit**. Out of scope: everything else (the ~13,000 API-driven sessions), not even listed by id
   in the report (only counted).
2. **Disposition per unit** (exactly one): `job` / `subagent` → *attached* (step 5 of §7.3: under the topic of the human
   message that launched it — operation record first, else parent session + launch time → preceding human message; no topic
   found → `unattached` with the reason); `routineRun` → *stays with its routine*; `agentConversation` → *left as is (§11 Q3)*;
   empty → *nothing*; `chat` → steps 2–4.
3. **Project** of a chat: registry slug of its folder through the request scope resolver's **read-only** lookup (never
   registers). A conversation in Manta's home folder: the projects of the work it started (`job.project`, its requests'
   project) — one → that project; several → its topics split by the project of their work; none → *left as is (§11 Q2)*.
   Plain folders outside any project → *left as is (§11 Q2)*.
4. **Project chat** per project: the unit with the most recent **human** message (origin `user`, or unknown origin not
   recognised as background), its live session = the live end of the chain (§11 Q4). The plan records the choice and the
   runner-up; never creates a session.
5. **Background messages** are recognised first and never start a topic: a `prompt_origin` row with a non-`user` origin; peer /
   webhook prefixes; text equal to a scheduled prompt's text (`schedule.json`) or a routine's moved-in preamble. They are counted
   per unit and listed as `background` in the plan.
6. **Deterministic grouping.** The unit's request records grouped by facts with a union-find: shared commit (code-version
   evidence), evidence references, attempt inputs, a job's `continues` chain, the same branch. Each group = a topic candidate;
   members = the requests' source messages + every human message between them until the next candidate starts. A unit with ≤ 3
   human messages → one `topic_source` (whole conversation one topic).
7. **Model pass** (D below) only for units with more than 3 human messages not covered by request records, or whose candidate
   groups may need merging. Output validated with ajv; ids not in the input dropped; a message in two topics → the first.
8. **Titles.** Never a placeholder (`New session`, `I'm ready to generate thread titles.`, `session`, `Manta`, an empty or
   slug-only title — one shared list, tested): request title or model title wins; fallback = the conversation title cleaned,
   else the first human message's first sentence (≤ 80 chars).
9. **Status in the plan** from B, plus the retroactive quiet rule: no running work, no question, quiet ≥ 3 days → `done`,
   `done_kind: quiet`, "Where it stood" from the model or the last assistant answer's first paragraph; `outcome_seen_at` =
   plan time for those ended > 2 days ago (straight to Older).
10. **Ids.** `unit_key = sha256(project ?? "-", root session of the chain)`; `topic id = "top_" + sha256(project, root session,
    first member message id)` (first 24 hex). Same inputs → same ids, always.
11. **Input hash** per unit over everything the plan read (message ids + their origins, request ids + revisions, job ids +
    statuses, the planner `version`). An unchanged hash reuses the stored plan and the cached model answer.
12. **Resume.** Units are planned and saved one by one (`planned` with plan JSON, or `failed` with the error); a run marked
    finished only when every unit has a state. A restart resumes the unfinished run's missing units and reuses saved ones.
13. **History reads** go through one new `dbTasks` task (e.g. `topicUnitMessages {sessionIds, maxChars:600}`): human-type
    messages with id, time, text cut to 600 chars, plus for each the first line of the assistant answer (`parentID` from the
    V2 timeline), on the `time_created` index, with a time budget (10 s per unit; over budget → the unit is `failed`
    `read budget`, retried next run, never a partial plan).

### D. The one-time model pass and its cost cap
Writer: `resolveCheapWriter(null)` (Summary model, else none) through `generateTextStrict` (hidden session, deleted after). No
writer → deterministic fallback for every unit, reported. Input per call (spec §7.6): conversation title; numbered human
messages (≤ 600 chars each) with origin tag where known and a one-line answer excerpt; candidate groups (request titles, job
titles, branches). Background messages appear only as a count. Output JSON: `topics[{title ≤ 80, messageIds[], whereItStood,
conclusionOrNull}]` (≤ 12 topics), `plainChat[messageIds]`.

**Cost cap (hard, in code, constants exported and tested):**

| Limit | Value | Why |
|---|---|---|
| Messages per call | 60 human messages (a longer unit is split into windows of 60, with the candidate groups repeated) | keeps a call ≤ ~12k input tokens (60 × 600 chars ≈ 9k tokens + ~2k context; tokens estimated as bytes / 4) |
| Windows per unit | 6 (360 messages); older messages beyond → one deterministic topic "Earlier in *title*" | bounds the longest chat (Envie lead dispatch) |
| Output per call | `max_tokens` 2,000 | 12 topics × short fields |
| Calls per run | 80 | spec estimate ≤ 60 on this box + margin |
| Estimated input tokens per run | 500k | 1,613 human messages × ~170 tokens ≈ 275k + per-call context ≈ 2k × 80 = 160k, + margin |
| Output tokens per run | 100k | 80 × ~1.2k |
| Calls per day, all runs | 100 | re-plans only call for units whose input hash changed |
| Concurrency / timeout | 2 at a time, 90 s per call, 1 retry on invalid JSON | spec §7.6 |
| Booking | every call `backgroundBudget.record`ed as batch work; `check` first (decision 4) | the founder's setting |

Hitting a cap → the remaining units take the deterministic fallback with reason `cost cap`; the run still finishes. A re-run
with unchanged inputs makes **zero** model calls. Prices are not used (provider prices unverified, spec §9); the report shows
calls and estimated tokens in and out.

### E. Report
Stored as JSON on `topic_migration.report` and written as Markdown to `statePath("topics","migration-report.md")` (latest run,
atomic write, 0600). Per project: chosen project chat (+ runner-up and why), topics (id, title, status, done kind, human /
background message counts, attached jobs, request count), hidden-row count, units left as they are and why, model fallbacks and
reasons; then totals (units by disposition, topics by status, model calls, estimated tokens, duration, failures). No message
text in the report except topic titles and "Where it stood" (≤ 200 chars each). Readable by `topics:migration` (class-1 error:
"Couldn't read the sorting report" + `console.warn`).

### F. Wiring
`index.mjs`: create the topic store and planner once (beside the requests engine), start it with the 2-minute delay, hook the
resume step into an existing 60 s sweep, `rpc.mjs` gets `topics:migration`. Shutdown stops in-flight model calls cleanly (the
unit stays unplanned and resumes).

### G. Corpus-gate script (`scripts/topic-migration-report.mjs`, read-only on live data)
Runs the **real planner code** with: tmux list, *copies* of `delegate-jobs.json`, `routines.json`, `schedule.json`,
`handoffs.json`, the request store and the prompt-origin store (copied into a scratch dir under
`/mnt/HC_Volume_105783934/dev-cache/opencode-tmp/`), the OpenCode DB opened read-only, and a **scratch topics store** (never
`~/.manta/topics`). Flags: `--no-model` (deterministic only), `--model <provider/model>` (live writer, the cap above), `--cache
<dir>` (reuse stored model answers: zero calls), `--apply-undo` (apply the run to the scratch store, print row counts, undo it,
print counts again), `--project <slug>`. Prints the Markdown report plus a one-line JSON summary. Commit its outputs (see the
gate).

## Acceptance criteria
1. On a box upgraded to this release nothing visible changes: no new sidebar row, chat message, notification, Fleet line or
   control; the request store's `user_version` is still 4 and its file is not written by the planner (checked by a test that
   opens it read-only before and after).
2. A plan run produces exactly one disposition per in-scope unit, no message in two topics, no topic without a member, no
   placeholder title, and writes only to `topics/state.sqlite`.
3. Re-running on unchanged inputs gives the same unit keys, topic ids and report (timestamps aside) and makes zero model calls;
   changing one unit's messages re-plans only that unit.
4. A run killed after N units resumes on restart: the N saved units are reused (no model call), the rest are planned, the run
   finishes once.
5. `applyRun` then `undoRun` on the same run leaves the topic store with no rows of that run except membership rows the founder
   changed (`reason` ≠ `migration`) and their topics; the run reads `undone`.
6. Every cap of D is enforced and tested; hitting one falls back deterministically and the report says so per unit; with the
   background level Off no model call is made.
7. No writer configured, or every call fails → the deterministic plan stands (request groups as topics, the rest of each
   conversation as one topic titled by the conversation), report lists the fallbacks.
8. A corrupt or newer-version topics file → the planner logs once and stops; request tracking and every other feature work.
9. The corpus gate below passes on this box, and its committed reports are explained against the facts.
10. `npm run typecheck` and `npm test` pass on Freestyle.

## Tests to write
- `src/server/topics/store.test.mjs`: lazy open; tables + indexes; refuses a newer `user_version` and a corrupt file without
  replacing it; `applyRun` per-unit transactions (a throw inside unit k rolls back unit k only); `undoRun` keeps founder-moved
  memberships and their topics; plan-only undo; `pruneRuns(5)`; 0600 / 0700 modes. Scratch paths only.
- `src/server/topics/status.test.mjs`: the §2 order table (question beats running beats done beats open; failed last work →
  waiting; member message after `done_at` reopens; Older after outcome seen + 2 days), fixed clock.
- `src/server/topics/migration.test.mjs` (injected fakes, fixture DB via `opencodeV2DbFixture.mjs`):
  - dispositions for every role, incl. a handoff chain as one unit, a superseded job, a job with no record found through its
    parent session + time, a routine run, an agent conversation, an empty chat;
  - project resolution: project folder, Manta home with one / several / no projects, plain folder; the lookup never registers;
  - project-chat choice by most recent **human** message (a chat whose latest message is scheduled loses to one with an older
    human message);
  - background recognition by origin, by prefix, by scheduled-prompt text; background never starts a topic;
  - deterministic grouping (commit, evidence ref, attempt input, `continues`, branch) and the in-between message rule; ≤ 3
    human messages → `topic_source`;
  - placeholder titles never used; title fallbacks;
  - retroactive quiet close and `outcome_seen_at`;
  - **idempotency**: two runs → identical ids and report, second run zero writer calls; one unit changed → one re-plan;
  - **resume**: a crash injected after unit N (throwing writer / killed save) → restart reuses N units, plans the rest, one
    finished run;
  - **undo by run id**: plan → apply → a founder move simulated (a `topic_move` + `reason: "moved"` row) → undo → only the moved
    membership and its topic remain, run `undone`; undo twice is a no-op;
  - model pass: ajv rejects bad output, unknown ids dropped, duplicates → first, window split at 60, window cap 6 → "Earlier
    in …", call cap 80, token cap, daily cap, concurrency 2, budget Off → zero calls, no writer → fallback;
  - read budget exceeded → unit `failed`, retried next run, never a partial plan.
- `src/server/dbTasks` test for the new task (fixture DB): human messages only, 600-char cut, answer excerpt by `parentID`.
- `src/server/rpc` test for `topics:migration` (latest, named, none yet, store unreadable → safe sentence).
- `noWorkflowVocabulary.test.mjs` extended to `src/server/topics/`.
- `scripts/topic-migration-report.test.mjs`: the script never opens a path under `~/.manta` for writing and refuses a topics
  store path outside the scratch dir.

## Corpus gate on this box (owner checks it; commit the outputs)
Run `node scripts/topic-migration-report.mjs` on this box three times and commit the outputs to
`docs/specs/consolidated-work/phase-2-corpus-report-*.txt`:
1. `--no-model` (deterministic only);
2. `--model <the box's Summary model> --cache <dir>` (the real pass, within the cap);
3. `--cache <dir> --apply-undo` again: must show **0 model calls**, a report identical to run 2 apart from timestamps, and
   row counts after undo equal to before apply.

Expected shapes (from spec §7.9 and the phase-1 corpus report, 2026-12-10; the box moves — explain every difference from the
facts, **never tune a rule to one project**):

| Case | Expected |
|---|---|
| **Envie** (rail 25 windows: 2 chats, 22 jobs, 1 subagent) | Project chat = the chat with the most recent human message (today one of "Envie lead dispatch – runner review" / "Envie — recovered chat"; the other becomes a source of its own topics). Its ~111 requests land each in exactly one topic or in plain chat with a reason; roughly 5–30 topics, none a placeholder, none with zero human messages; the 22 jobs + 1 subagent each *attached* to a topic (list any `unattached` with its reason; more than 3 is a finding); the live job's topic `inProgress`. |
| **Manta's own folder** (manta-agents: 38 top-level sessions in Manta's home, 7 specialist conversations, 7 jobs, 1 routine run, 1 subagent) | Conversations whose work has one project move to that project (e.g. "Tenanture prospect call" → Leasebot's project, "Moving Envie to its own folder" → envie, "MantaUI Fleet redesign & dispatch retry" → manta, if still present); several projects → topics split by project; none → *left as is (§11 Q2)*. The 7 specialist conversations → *left as is (§11 Q3)*. Jobs attached, routine run stays with its routine. |
| **Leasebot** (independent case; rail 12 windows: 4 chats, 6 routine runs, 2 jobs) | 6 routine runs *stay with their routine*; 2 jobs attached; the Apartments.com chat with ~1,245 scheduled prompts → its scheduled prompts counted as **background** (≥ 1,000) and it yields **at most 3 topics**, not hundreds; project chat = the chat with the most recent human message, not the scheduled one. |
| **Whole box** | Every in-scope unit has one disposition; out-of-scope sessions only counted; model calls ≤ 80 and estimated input ≤ 500k tokens; no unit `failed` for a reason other than the read budget (each such one explained). |

## Report back
Branch and commit; the three corpus-gate outputs and your explanation of every difference from the expected shapes; model calls
and estimated tokens of run 2; the Freestyle full-check result; anything you left out or found unclear; any control you thought
was needed and didn't build.

## What the owner (@tech-lead) checks in review
1. Pin the commit; re-run `--cache <dir> --apply-undo` and `--no-model` myself on this box; compare with the committed reports.
2. Read every changed line; confirm no renderer change, no post, no session/window/record write outside `topics/state.sqlite`,
   no OpenCode read on the main thread, `statePath` only, hidden-session one-shots only.
3. Refute the spec on the data: sample 10 topics across Envie, Leasebot and Manta's folder against the conversations
   themselves (are messages of one piece of work together; are background messages kept out; is the project chat the one used
   last) — this is the gate to phase 3 in `plan.md`.
4. The cost cap: constants, enforcement order, the zero-call re-run, budget Off.
5. Idempotency, resume and undo tests actually exercise crash points and founder moves (not just happy paths).
6. Rollback safety: request store version untouched; a box running the previous release with a topics file present starts and
   tracks normally.
7. No unapproved control, no unused channel, no workflow vocabulary.
After merge (lead runs it): on this box, after the release starts, `topics:migration` returns a finished plan run within ~15
minutes of boot, `~/.manta/topics/migration-report.md` matches the corpus-gate shapes, `requests/state.sqlite` `user_version`
is 4, and nothing in the sidebar or chats changed.
