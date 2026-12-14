# Consolidated work: one chat per project, topics, quiet background — technical spec

Status: spec for build, 2026-12-10. Author: Tech Lead. Not built.
Design source (approved by the founder, "Yes, this is good. Let's try it."): `docs/screens/consolidated-work/rules.md`,
`decisions.md` (rounds 1–4), `mockup-r4.html`. Phased plan: `plan.md`. First brief: `phase-1-dev-brief.md`.
Where this spec and `rules.md` disagree on behaviour the founder sees, `rules.md` wins, **except for the founder's later
overrides recorded in §11** (no "Handled quietly" list, no "Keep as chat", no "Make this a topic", no "Undo the sorting"
button); this file decides how it is built.

No control beyond the approved design and §11 may be built. The only correction the founder has over topics is
**Move to topic…** with Undo.

---

## 0. In one page

- **What exists already and is reused, not rebuilt.** The box already records the right unit: request tracking
  (`src/server/requests/`) stores every human ask, the work done for it (job, agent, start, end), code versions and agents'
  reports. The session tree (`sessionStatus.mjs`) already knows which session is a job, a subagent or a chat. Every prompt
  already passes one chokepoint (`postPrompt` in `opencode.mjs`) that records who wrote it (`promptOrigins.mjs`). Handoffs
  already continue a long conversation in a fresh session. The design is mostly **a new grouping layer (topics) over these
  facts, plus filters on what the sidebar draws.**
- **Topic = a new, small record that groups requests and messages.** It does not replace request records. A message
  belongs to at most one topic (or to none = plain chat). Requests, jobs and outcomes follow their message.
- **The project chat = one conversation lineage per project** (a handoff chain). Old conversations are never merged into it:
  they become the *sources* of topics, readable through the existing read-only "earlier part" view.
- **The migration only adds rows.** It never edits or deletes an OpenCode session, a message, a request, a job, a routine
  run or a tmux window. Undoing it means deleting the rows it added (they all carry its run id).
- **Background messages** get a source tag at the prompt chokepoint (phase 1, record only), and are then routed to a small
  per-project triage session instead of the project chat (phase 4).

## 1. Measured on this box (read-only, 2026-12-10)

Copies of the stores were read; the OpenCode DB was opened read-only. Numbers drive the cost sheet (§9) and the acceptance
criteria of each phase.

| Fact | Value | Source |
|---|---|---|
| Sidebar windows | 128 over 15 workspaces (manta-agents 39, envie 26, Leasebot 13, manta 10, cantina 9, …) | `tmux list-windows -a` |
| …of which background jobs (record still in the job store) | 45 (26 done, 12 failed, 2 stopped, 5 running) | `delegate-jobs.json` |
| …of which sessions with an OpenCode parent (jobs whose record was pruned, `@explore` subagents) | 8 | `session_v2.parent_id` |
| …of which routine runs | 10 | `routines.json` runs |
| …of which specialist agents' conversations | 7 (3 of them empty) | folder under `~/.manta/agents/<slug>/home` (and the retired agents folder) |
| …of which Manta's own conversations outside any project | 23 (Manta's home folder) | folder `~/.manta/agents/manta/home` |
| …of which ordinary chats in a project folder | 34 (+1 terminal) | the rest |
| Empty conversations (no message at all) | 5 | `session_message` count |
| OpenCode sessions in total | 20,072 (13,873 top-level, 5,764 children, 437 internal) — most are API-driven benchmark runs never shown in the sidebar | `session_v2` |
| Messages in the 128 windowed sessions | 18,248; reading their per-type counts took 0.9 s | `session_message` |
| User-type messages in the conversations a person leads | 1,613 + 481 recognisable background ones (peer / webhook prefixes); one Leasebot chat alone has 1,245 scheduled prompts | `session_message` |
| Request tracking coverage | started 2026-12-04; 40 enrolled conversations, 253 requests (Envie 111, outside-project 97, ronda 26) | `requests/state.sqlite` (schema 4) |
| Conversations in the sidebar with request records | 22 of 66 led conversations; the rest predate tracking | same |
| Requests linked to each other by facts (shared commit, evidence references, attempt inputs) | 253 requests → 238 groups: facts alone barely group them | same |
| Who-wrote-it records | 2,190 `user`, 10,373 `unknown`, **0** schedule/webhook/peer/plugin: no background sender passes its origin today | `knowledge/state.sqlite` `prompt_origin` |
| Job records kept | 70 (7 days / 50 finished) — older jobs survive only as OpenCode child sessions | `delegate-jobs.json` |
| Recurring follow-ups | 27 scheduled prompts | `schedule.json` |

Two consequences shape the design:

1. **Request records cover six days.** A migration that relied on them alone would leave two thirds of the conversations
   unsorted. Old history needs the session facts (parent, folder, job launches) first and a model pass for the rest.
2. **Requests are too fine-grained to be topics.** Extraction makes one request per ask ("Owner review #35 round 2",
   "Cross-family check #49"); one piece of work spans several. Topics must group requests, and the grouping is a judgement
   (Manta's, live; the model pass, in the migration).

## 2. Data model (box)

All new tables live in the request store file (`statePath("requests","state.sqlite")`) as **schema 5, additive only**,
created with the same copy-first upgrade as schema 3 and 4 (`requests/schema4.mjs`: a dated backup before the first
schema-5 write; refuse to write if the backup can't be made). Same file because every status read joins requests,
operations and attempts. No column of an existing table changes meaning.

```
topic            id TEXT PK                    -- "top_" + hex; migration ids are deterministic (§7.4)
                 project_slug TEXT NOT NULL    -- registry slug (the request store's slug; `box-…` = outside any project)
                 thread_key TEXT NOT NULL      -- the project chat it belongs to (project_thread.key)
                 title TEXT NOT NULL, title_source TEXT  -- manta | user | generated | migration | request
                 created_at, updated_at INTEGER
                 created_by TEXT NOT NULL      -- manta | handoff | promotion | user | migration
                 started_from TEXT             -- background source ref when work began from one (rules §6)
                 done_at INTEGER, done_kind TEXT  -- done | stopped | quiet  (null = not done)
                 outcome_seen_at INTEGER       -- first time the outcome was on screen (clears Done after 2 days)
                 run_id TEXT                   -- migration run that created it (null otherwise)
topic_message    session_id, message_id PK(session_id,message_id)
                 topic_id TEXT NOT NULL, reason TEXT NOT NULL  -- chip | answer | manta | promotion | moved | handoff | migration | source
                 at INTEGER, run_id TEXT
topic_move       seq PK, session_id, message_id, from_topic, to_topic, at, by   -- journal for Undo (a move and its undo)
topic_source     session_id PK, topic_id, run_id     -- an old conversation that is wholly one topic (§7.3)
topic_outcome    topic_id PK, asked TEXT, conclusion TEXT, started_at, ended_at, links TEXT(json), posted_message_id TEXT, source TEXT
topic_link       topic_id, kind (pr|url|file), url, label, source (forge|report|receipt), observed_at  PK(topic_id,url)
project_thread   key TEXT PK                   -- oldest session of the lineage (same convention as the session tree's row key)
                 project_slug TEXT UNIQUE, live_session_id TEXT, created_by (migration|first-send), last_seen_at INTEGER
live_card        id PK, topic_id, schedule_job_id UNIQUE, watched TEXT, status_line TEXT, checked_at, next_at,
                 message_id TEXT (the card's current place), history TEXT(json, capped), ended_at    -- phase 4
background_item  id PK, session_id, message_id, origin, source_ref, topic_id NULL, action (quiet|card|tell|ask),
                 summary TEXT, at INTEGER     -- phase 4; box-only log, never rendered (§6)
topic_migration  run_id PK, version, mode (plan|apply|undone), started_at, finished_at, report TEXT(json)
topic_migration_unit  run_id, unit_key PK(run_id,unit_key), state (planned|applied|skipped|failed), plan TEXT(json),
                 input_hash TEXT, error TEXT
```

**Derived, never stored.**
- A **request's topic** = the topic of its source message (`request.source_span.userMessageId`).
- A **job's topic** = its operation's request's topic; for a job with no operation record, the topic of the human message
  that preceded its launch in the parent session (`job.parentSessionID` + `createdAt`).
- An **assistant message's topic** = the topic of the user message it answers (V2 timeline `parentID`, already mapped in
  `src/shared/opencodeV2.mjs`).
- A **topic's status** (rules §1), computed on read from facts, in this order:
  1. *Waiting on you*: an open question or permission in a session of the topic (project chat turn of the topic, or one of
     its job sessions), or a tracker hold on an item linked to it, or its last piece of work ended failed / blocked /
     stopped by the box and nothing has run since (rules §4 "a failed agent → waiting on you").
  2. *In progress*: a running or queued job / subagent of the topic, a running Manta turn answering one of its messages, or
     an active live card.
  3. *Done*: `done_at` set and no member message newer than `done_at`.
  4. *Open*: otherwise.
- **Done → Older**: `outcome_seen_at + 2 days`.

No status word is stored, so a crash between "job ended" and "Manta marked it" can never leave a stale "In progress". The
words are facts only (no review / phase vocabulary; `requests/noWorkflowVocabulary.test.mjs` is extended to scan the topic
module).

## 3. Server and API

New module `src/server/topics/` (engine + store + routes), created once in `index.mjs` beside the requests engine and
handed to `rpc.mjs`. Reads that touch OpenCode history go through `dbOffload` with a time budget (repo rule).

**RPC (renderer, class-1 errors: safe sentences):**

| Channel | Does |
|---|---|
| `topics:thread {project}` | the project chat: live session id, lineage, topics with status / counts, `sinceYouWereHere` boundary |
| `topics:list {project, include: active|done|older}` | All topics panel |
| `topics:membership {sessionId}` | `{messageId → topicId}` for the transcript filter and topic cards (only messages of that session) |
| `topics:move {sessionId, messageId, toTopicId|null}` | Move to topic… (with `undoToken`) |
| `topics:undo-move {undoToken}` | Undo |
| `topics:seen {project, outcomeIds?, at}` | last seen of the thread + outcomes first seen |
| `topics:migration {}` | the latest migration run and its report (§7.7) |

The send path gains one optional field: `opencode:prompt {…, topicId}`. The topic is recorded in `beforePrompt` (the same
chokepoint request tracking uses), **before** the prompt is sent, so a crash can't lose it. A question-card answer carries the
topic of the question's turn on the box side; the client sends nothing extra.

**Bus hints:** `topics.updated {project}` (coalesced to 1 s) — the renderer re-reads, as Fleet does.

**Session tree roles (phase 1).** Every node the tree sends gets `role` and `live` (§5.1). One pure function
`sessionRole(facts)` decides, from facts the box already holds; no client logic guesses.

**PR links (decision asked in the brief).** Chosen source: **branch → pull-request lookup through the existing forge
adapter**, plus URLs quoted in agents' reports as secondary "links from reports".
- Why the lookup: the box already records each job's `branch` and repository and already talks to GitHub / GitLab
  (`src/server/forge/github.mjs` lists pulls for a repo; GitHub's list call filters by `head=<owner>:<branch>`). It is a
  fact, it works for every agent including ones that never write a report, and it fits "tracking records facts, never a
  workflow". A report field would depend on every agent's instructions naming a field; the product doesn't own agents'
  instructions (`no-team-specific-defaults`), and 79 of 253 requests here have no work at all.
- Deploys: the box has no deploy record (a deploy is a project's own tag push). The outcome card shows URLs an agent wrote in
  its report (`request_report` evidence), labelled as such, never interpreted as "deployed".
- No forge connected, or the branch was never pushed → no PR link, nothing faked. Lookup once per finished job with a
  branch, cached in `topic_link`, re-asked at most every 10 minutes while the topic is not Done (so a PR opened after the job
  shows up). At 5 finished jobs/hour box-wide that is ~5–30 calls/hour; GitHub's authenticated limit is far above that
  (exact limit unverified here; any limit hit only delays a link).

## 4. Lead (Manta) behaviour

Manta stays the only decider of topic starts and Done (rules §3–4). It gets four tools, bound like `agent_handoff`
(`bindChat`, led project chat only, verified against the live call):

| Tool | Effect | Box checks |
|---|---|---|
| `topic_start {title, messageIds?}` | makes a topic from the message being answered; `messageIds` = earlier plain-chat messages for a promotion (rules §3.4) | ids are plain-chat messages of this thread, at most the last 8 human messages; the message being answered has no topic yet |
| `topic_suggest {topicId}` | the "Looks related to … · Move it there" line under Manta's reply | topic is in this project; nothing moves |
| `topic_done {topicId, conclusion, kind: done|stopped}` | marks Done, writes `topic_outcome`, posts the outcome card | refused while work runs or is queued, or a question waits, or a live card runs (rules §4.2); the refusal says which |
| `topic_title {topicId, title}` | renames | — |

**Deterministic floor (the box, not the model):** when `agent_handoff`, `agent_start_task`, `delegate` or `schedule_create`
(recurring) runs in a turn whose message has no topic, the box makes one (`created_by: handoff`, title = the job's title) and
attaches the message. So work is never untracked if Manta forgets the tool (rules §3.1).

**Context for Manta.** The manta plugin already appends the lead brief per request. It additionally appends, uncached, one
line per turn: the topic of the message being answered (title, status, open work, and for a topic whose history is in an
old conversation, a short resume packet: its outcome / "where it stood" and the last 3 exchanges, ≤ 2 KB, plus that
session id so Manta can read more with the existing box-read tool). The lead brief gains the topic rules of `rules.md` §3–4
in plain words.

**Done after work ends.** A job's end already reaches Manta as a turn (the background result). Manta judges and calls
`topic_done`. The box never marks Done by itself, except:
- **Quiet close** (rules §4 edge case): the 60 s sweep finds topics Open with no member message and no work for 3 days and not
  waiting; one cheap-writer one-shot (hidden session, the auto-rename rule) writes "Where it stood"; the box records
  `done_kind: quiet` and posts the card. Never for a topic waiting on the founder.
- **The founder closes it in words**: Manta calls `topic_done {kind: stopped}`.

**Outcome card.** A box-authored message part in the project chat (same mechanism as the background-result part: a V2
synthetic, `delivery: queue`, id minted and stored before posting, retried until delivered). Content: asked (the topic's
first human quote), conclusion, how long, links (§3). Migrated topics never post a card into the chat (§7.5).

## 5. Renderer

All front-end work starts with the modern-web-guidance skill; the guides named in `decisions.md` rounds 2–4 apply (`accordion`,
`menu`, `single-line-overflow`, `same-document-transitions`, `accessibility`). Existing components are reused (composer,
question card, background-result card, read-only previous-session view, right-slot owner `setRightPanel`).

### 5.1 Sidebar (phase 1)
- Draw roots whose `role` is `chat` or `terminal` only. `job`, `subagent`, `routineRun` and `agentConversation` never get a
  root row.
- A chat with running or paused jobs/subagents beneath it shows one folded line **"Agent work · N"** (native `<details>`,
  closed by default; N = running + paused). Opened: title, agent, elapsed, model, Open. Ended work is not listed.
- The session currently open in the main pane keeps its row in its usual nested place while it is open (so selection and ⌘
  navigation keep working); it leaves when the founder navigates away and it is not running.
- An empty conversation (no message at all, not the open one, created more than an hour ago) gets no row.
- Agents: the agent rows lose their conversation disclosure and "New conversation"; the "Conversations" row and page go.
  Profiles stay under the Team section.
- Phase 3: a workspace whose conversations were migrated shows **one row: the project chat**. Conversations outside any
  project stay unchanged (§11 Q2).

### 5.2 Fleet (phase 1)
Keep the title, first paragraph and Working now. Remove the second (request-outcome) paragraph, both "Work items" lines and
More details.

### 5.3 Project chat (phase 3)
Topic chips above the composer (`aria-pressed` toggles, waiting first, max 4 then "+N", widen on hover/focus), focus filter
over the transcript (`topics:membership`, filtering Virtuoso's data, never re-rendering memoized rows with new props), topic
card where the ask was made with Agent work inside, outcome cards, "Since you were here" divider, All topics panel (right
slot, closed by default, appears only when something is Done/Older or more than 4 are active), ⋯ → Move to topic… with Undo,
"Looks related … · Move it there". A topic whose history is in an old conversation shows, at the top of its focus, a fold
"Earlier, in *old title*" that opens the existing read-only view of that session.

### 5.4 Background (phase 4)
Live card (one copy, moves to the end only on a status change, `<details>` history, one polite
live-region announcement per change).

## 6. Background messages (phase 1 tag, phase 4 routing)

**Phase 1, record only.** Every sender passes its origin and a source reference to the delivery engine, which passes them to
`postPrompt`, which records them: `schedule` (job id), `webhook` (hook id), `plugin` (cap job id), `peer` (sender session),
`routine` (a routine moved into a chat), plus a new `tracker` origin for the tracker's question posts. `prompt_origin` gains a
nullable `source_ref` column (additive). Nothing the founder sees changes. Shipping this first means the migration and phase 4
have weeks of exact origins instead of guessing from text.

**Phase 4, routing (decided, §11 Q5).** A background prompt for a project chat is delivered to a **per-project
triage session** (internal, hidden, Manta, same tools and folder) instead of the project chat. Its prompt carries the message,
its source, and the brief of the topic it belongs to (a schedule job created from a topic turn carries `topicId`; a webhook /
hook carries none). Manta answers with one of four tools — `bg_quiet {summary}`, `bg_card {status, news: bool}`,
`bg_tell {text}` (posts one short Manta message in the topic), or the existing question tool (asks in the topic, shows in
Needs you). Defer-while-busy stays (the triage session has its own busy state; it never interrupts the founder's turn).
- **Quiet means invisible** (founder override): a message Manta keeps quiet is not shown anywhere in the app — no list, no
  fold, no count. Every outcome is still written as a `background_item` row, kept **box-side only** for debugging and so
  Manta can answer "did anything come in about X?" through its box-read tool; no renderer channel returns these rows.
  Retention: 30 days or 5,000 rows, whichever first. The migration does not use them (it reads `prompt_origin`).
- Why not keep them in the project chat and just hide them: each check-in would be a full turn on the project chat's
  context (§9: ~15x the tokens), would interleave hidden turns into the founder's conversation, and would make Manta's
  context grow with noise — the 2026-09-30 incident (20 identical 250k-token turns) came from exactly this.
- Cost of the choice: a check-in no longer sees the conversation, only the topic brief and its own prompt. Prompts written
  "check the PR tomorrow" need the brief; the box adds it. Rule: a recurring schedule created inside a topic gets the topic
  brief appended at fire time.
- One-off reminders the founder asked for ("remind me at 5") are `bg_tell` by rule of the lead brief.

## 7. The migration

### 7.1 What it must achieve
On the first start of the release that ships phase 3, every conversation the founder can see today lands in the new model:
in its project's one chat as topics (active, Done or Older), its agent work nested under the right topic, finished work with
an outcome — and nothing is lost, deleted or rewritten.

### 7.2 Scope (what is read)
- **In scope (units):** every session that is a sidebar row today (tmux windows and the tree's window-less rows), every
  conversation of the agents' homes, and every session named by a request, job or routine-run record of the last 90 days.
  Measured: ~128 windows, ~200 sessions in all.
- **Out of scope:** the ~13,000 API-driven sessions nobody sees in the sidebar (benchmarks, probes). They stay exactly as
  they are, still searchable with ⌘F.
- **Read only:** OpenCode history (read-only handle, worker thread), the job, routine, schedule, handoff and request stores,
  tmux. **Written:** only the schema-5 tables of §2.

### 7.3 The rules, in order (each unit = one conversation lineage: a handoff chain is one unit)

1. **Classify the unit** with the phase-1 `sessionRole`: job / subagent → step 5; routine run → step 6; specialist agent
   conversation → left as is (readable from the profile, §11 Q3); empty → nothing (no row, nothing written); chat → step 2.
2. **Project.** The project of a chat = the registry slug of its folder (the request scope resolver). For a conversation in
   Manta's own folder: the projects of the work it started (`job.project`, operations' requests) — one project → that
   project; several → its topics are split by the project of their work (step 4); none → stays where it is (§11 Q2).
3. **The project chat.** Per project, the conversation with the most recent human message becomes the project chat
   (`project_thread`, live session = the live end of its handoff chain) (§11 Q4). No new session is created by the migration;
   a project with none gets one on the first send.
4. **Topics inside a conversation.**
   - *Deterministic first.* Request records of the unit are grouped by facts (shared commit, evidence references, attempt
     inputs, a job's `continues` chain, the same branch). Each group is a topic candidate; its member messages = the request
     source messages + every human message between them until the next candidate starts.
   - *Model pass where needed* (§7.6): for the human messages not covered by a request (history before 4 December) and to
     merge candidate groups that are one piece of work (the measured facts leave 238 groups for 253 requests). Output: topics
     with title, the message ids that belong to each, and "plain chat" for the rest.
   - *A conversation that is wholly one subject* (the model says so, or it has ≤ 3 human messages): one `topic_source` row, no
     per-message rows (cheaper, and any later message from another device joins it).
   - *Placeholder titles* ("New session", "I'm ready to generate thread titles.", "session", "Manta") are never used as topic
     titles: the request title or the model's title wins.
5. **Jobs and subagents** are not topics. They are found under the topic of the message that launched them (derived, §2).
   An old job with no record left: its OpenCode parent session + start time → the preceding human message → its topic.
6. **Routine runs** stay with their routine (Routines page, Needs you). Not in any chat (rules §6).
7. **Status after migration** comes from facts (§2) like any topic. Running work → In progress; an open question → Waiting on
   you; otherwise **Done if quiet for 3 days or more** (the quiet-close rule applied retroactively, `done_kind: quiet`,
   "Where it stood" from the model pass or, without one, the last assistant answer's first paragraph), else Open.
   `outcome_seen_at` is set to the migration time for topics that ended more than 2 days before it, so they go straight to
   Older and the chips start calm.

### 7.4 Idempotency and re-running
- Unit keys and topic ids are deterministic: `hash(project, root session, first member message id)`. A re-run computes the
  same ids and upserts.
- Each unit is applied in **its own transaction** (plan row → topic rows → membership rows → `applied`). A crash leaves
  units either applied or not; the next boot / 60 s sweep resumes the `planned` ones.
- Model answers are cached by input hash in `topic_migration_unit.plan`; a re-run never calls the model again for an
  unchanged unit.
- **The founder's own actions win.** The migration never overwrites a membership row whose `reason` is not `migration`, and
  never undoes a move the founder made.
- A unit with something live at apply time (a running turn, a pending question) is applied anyway — status is computed from
  facts — but the project-chat choice (step 3) is never switched while the founder has that window open; it waits for the
  next sweep.
- A new release can bump `version`; a run of a newer version plans again and applies only units whose plan changed and that
  the founder hasn't touched.

### 7.5 What it never does
Delete, rename, move or edit an OpenCode session or message; post anything into a chat (no outcome cards for migrated
topics — they live on the topic record and show in All topics / focus); close or kill a tmux window (hiding is the sidebar
filter); change a request, job, routine or handoff record; touch sessions outside the scope.

### 7.6 The model pass (one-time, bounded)
- **Only where facts don't decide:** units with more than 3 human messages not covered by request records, plus units whose
  request groups need merging. Estimated on this box: ≤ 60 calls.
- Input per call: the conversation title; numbered human messages, each cut to 600 characters, with the origin tag where
  known and a one-line excerpt of the answer; the candidate groups (request titles, job titles, branches). Messages recognised
  as background (prompt origin, peer / webhook prefixes, text equal to a scheduled prompt) are listed as such and never start
  a topic.
- Output (JSON, ajv-validated, bounded: ≤ 12 topics per unit, titles ≤ 80 chars): `topics[{title, messageIds[], whereItStood,
  conclusionOrNull}]`, `plainChat[messageIds]`. Ids not in the input are dropped; a message in two topics → the first.
- Writer: the configured cheap writer through the hidden-session rule for Anthropic / OpenAI one-shots; 2 calls at a time;
  usage booked like background work but **not refused by the background budget** (the update must finish).
- No model available or every call fails → the deterministic result stands: request groups as topics, and the rest of each
  conversation as one topic titled by the conversation (cleaned of placeholders). The report says which units fell back.

### 7.7 Dry run, report, undo
- **Phase 2 ships the plan mode only.** It runs at boot after the upgrade, writes `topic_migration` (mode `plan`) and the
  units' plans, applies nothing, and changes nothing the founder sees. The report (per project: the chosen project chat,
  topics with status and message counts, hidden rows, units left as they are and why, model fallbacks) is readable through
  `topics:migration` and as a Markdown file beside the store. We tune the grouping on this box's report before phase 3.
- **Phase 3 applies** the latest plan automatically on update (re-planned if the data moved); the founder approves
  nothing (§11 Q1, decided). Manta can show the report on request; there is no screen or control for it.
- **Undo** = delete every schema-5 row with that `run_id` whose membership wasn't changed by the founder, then mark the run
  `undone`. The sidebar falls back to the phase-1 view of those conversations. A box-side function, used by tests and
  recovery and an operator (us), **not a button**: the founder did not approve an "Undo the sorting" control.
- **Rollback of the release:** the schema-5 tables are ignored by older code (additive); the copy-first backup restores schema 4
  if ever needed.

### 7.8 Performance on this box
Per unit: one indexed read of the messages (the 128 windowed sessions read in under 1 s for counts; full texts estimated a few
seconds), all in the db worker with a time budget; writes ≈ one row per human message (≤ ~2,000) + topics (≤ ~400) in short
per-unit transactions. The model pass is the long pole: ≤ 60 calls, 2 at a time, ~5–20 s each → 3–10 minutes, in the
background; the app is usable throughout and unsorted conversations simply stay in the phase-1 sidebar until their unit lands.

### 7.9 Examples from this box (expected plan, to check against the phase-2 report)
- **Envie** (26 windows): "Envie lead dispatch" becomes the project chat; its 17 requests + earlier history grouped into
  topics (map filters, menu reading, address quotes, iOS list bugs, …); "Envie — recovered chat" becomes the source of its own
  topics; 23 job windows and 1 orphan child disappear from the sidebar and appear as Agent work under their topics. Sidebar:
  1 row.
- **Manta's own folder** (23 conversations): split by the project of their work — e.g. "Tenanture prospect call" → Leasebot,
  "Moving Envie to its own folder" → Envie, "MantaUI Fleet redesign & dispatch retry" → mantaui; conversations with no project
  work stay as they are pending Q2.
- **Leasebot, independent case** (13 windows): 5 routine-run windows leave (Routines page), 3 job windows leave (one running →
  Agent work), the Apartments.com chat with 1,245 scheduled prompts becomes one topic whose scheduled messages are marked
  background, not topics.

## 8. Risks

| Risk | Likelihood · damage | Mitigation |
|---|---|---|
| One long project chat grows Manta's context and cost | High · medium | Existing handoffs; phase 4 takes background turns out of it; topic resume packets instead of loading old sessions |
| Manta files a message in the wrong topic or makes needless topics | Medium · low | The selected chip is a certain target; Move to topic… with Undo; a needless topic closes itself after 3 quiet days |
| Migration grouping is poor on long mixed chats | Medium · medium | Plan-only phase first, tuned on this box's report; deterministic ids; founder's moves win; undo by run id |
| A hidden session holds something the founder needs (a question, running work) | Low · high | Never hide running / needs-input sessions; their status rolls up to the topic chip and Needs you |
| iOS still shows old conversations (desktop-only design) | Certain · low | Messages sent there join the topic of that conversation (`topic_source`); nothing breaks |
| Two writers of "what is an ask" (request extraction and Manta's topics) | Certain · low | Topics group requests, never edit them; later, extraction in project chats can be reconsidered (not in scope) |
| Phase 4 check-ins lose conversation context | Medium · medium | Topic brief appended at fire time; Manta can read the project chat with the box-read tool |
| Origin records expire after 90 days | Certain · low | Phase 4 writes its own `background_item` log; the migration runs within the window |
| Schema-5 upgrade on a corrupt or full disk | Low · high | Copy-first backup pattern of schema 3/4; refuse to write without the backup; tracking keeps working |

## 9. Cost and scale sheet

Unit = one founder message (live), one background delivery (phase 4), one box update (migration). Today ≈ 15 projects, ~100
founder messages/day (estimate from 2,190 `user` origins in 23 days), 27 recurring follow-ups. Prices are not used for
decisions; token counts are. Provider prices and seat quotas: **unverified**, not needed for the choices below.

| Resource | Per unit | Today | 10x | 100x | First to bite |
|---|---|---|---|---|---|
| Manta topic decision | in-turn tool call, ~150 output tokens, no extra call | ~15k tokens/day | 150k | 1.5M | no |
| Where-it-stood one-shot | cheap writer, ~1.5k in / 100 out, only for quiet closes | ~2 calls/day | 20 | 200 | no |
| PR lookup | 1 forge GET per finished job, cached, ≤ every 10 min until Done | ~30/h | 300/h | 3,000/h | GitHub rate limit near 100x (limit unverified) — degrades to "no link yet" |
| Background check-in, today's design (turn on the project chat) | ~150k context tokens (mostly cache reads) | 27 jobs × up to 48/day | — | — | seat quota; the reason for phase 4 |
| Background check-in, phase 4 triage session | ~5–10k tokens | same count, ~15x fewer tokens | | | no |
| Membership rows | 1 per founder / background message | ~150/day | 1.5k | 15k/day; indexed by (session,message) | no |
| Migration reads | ~200 sessions, ~18k messages | once | | | db worker budget |
| Migration model pass | ≤ 60 calls; input ≤ ~250k tokens (1,613 human messages capped at 600 chars, plus groups), output ≤ 30k | once | — | — | the configured writer's quota; falls back to deterministic |

## 10. What is decided here (and why)

1. **Topic is a new grouping record, not the request record itself.** Requests are per-ask facts made by extraction and are
   too fine (§1); topics are Manta's/founder's grouping. Additive, keeps the tracking engine and its tests untouched.
2. **The project chat is one lineage; old conversations are sources, never merged.** OpenCode has no way to move messages
   between sessions, and merging would put hundreds of old turns into Manta's context.
3. **Migration = additive rows only, deterministic first, model only where needed, plan before apply.**
4. **PR links by branch lookup**; report URLs as secondary.
5. **Origins recorded in phase 1**, routing in phase 4 through a triage session (§11 Q5).
6. **Sidebar roles decided on the box, displayed by the client**, so iOS or Fleet can reuse them later.

## 11. Decisions (answered by the founder, 2026-12-10)

The founder agreed with every recommendation below, except the "Undo the sorting" button in 1.

1. **Sorting on update:** runs **automatically** on update; nothing to approve. **No "Undo the sorting" button** (no new
   controls); undo by run id stays an internal / operator path (§7.7).
2. **Chats outside any project** (23 Manta conversations in its own folder with no project work, plus ~10 chats in plain
   folders like vcto/misc): **left as they are** for now.
3. **Old conversations with specialist agents** (7): **readable from the agent's profile**, no way to start new ones.
4. **A project's one chat:** **the conversation used last** (Manta keeps its memory of it).
5. **Background check-ins** (phase 4): **a small separate Manta session per project**, with the topic's brief.

**Founder overrides of round 4** ("we don't need to show the handled quietly messages. Don't show keep as chats and make this
as a topic"):
- No "Handled quietly" list: quiet messages are not shown anywhere (§6).
- No "Keep as chat" and no "Make this a topic": topics start only by Manta's call, the third-round promotion and the handoff
  safety net (§4). The founder's only correction is Move to topic… with Undo.

**Approved and unchanged from rounds 3–4:** promotion on the third round, Done without confirmation (writing reopens), quiet
close after 3 days (never while waiting on you), the live card moving only on news, no "Mark done" button.

## 12. Amendments (Tech Lead, phase-2 brief, 2026-12-10)

These override the sections named; `phase-2-dev-brief.md` has the details.

1. **§2 storage:** the topic tables live in their own file, `statePath("topics","state.sqlite")` (`user_version` 1), not as
   schema 5 of the request store. The request store refuses to open above its own version, so a schema bump would switch request
   tracking off on any box that rolls back; its transactions also bump the request revision and wake every watcher, and the
   migration's writes would contend with tracking's single writer. No copy-first backup is needed (nothing is rewritten). §7.7's
   "rollback restores schema 4" no longer applies: an older release simply ignores the new file.
2. **§3 RPC:** phase 2 ships only `topics:migration`; the other channels ship in phase 3 with their screens.
3. **§7.6 in phase 2:** the plan-only model pass respects the founder's background-work level (batch work) and a hard cap
   (80 calls, ~500k estimated input tokens per run, 100 calls a day). Whether the phase-3 apply run may bypass the level is
   decided in the phase-3 brief.
4. **§7.7:** `applyRun` / `undoRun` are built and tested in phase 2 but called only by tests and the corpus-gate script; the
   boot path plans only. Plans are re-run at most once a day or on a planner version change; the sweep only resumes.

## 13. Amendments (Tech Lead, phase-3 and phase-4 briefs, 2026-12-10)

These override the sections named; `phase-3-4-contract.md` and the briefs `phase-3a/3b/3c/4a/4b-dev-brief.md` have the details.

1. **§3 RPC:** every `topics:*` channel takes a **session id**, not a project slug; the box resolves the project and its project
   chat. Payloads are pinned in the contract. Two more parts (`topic-outcome`; in phase 4 `live-card`, `topic-note`) carry ids only
   and draw from the channels. Bus hint `topics.updated {sessionIds}`.
2. **§7.6 / §12.3, apply run and the background level:** the apply run makes no model call; it applies the latest finished plan.
   The planner keeps the phase-2 rules (respects the level, hard caps, deterministic fallback). Nothing bypasses the founder's level.
3. **§2 storage, phase 3:** new tables are additive in `topics/state.sqlite` with `CREATE TABLE IF NOT EXISTS` and **no**
   `user_version` bump, so a box rolled back to phase 2 keeps working. Phase 4's tables (`background_item`, `live_card`, a durable
   `triage_queue`) live in their own `background/state.sqlite`, so phase 4 can be built in parallel with phases 2–3.
4. **§7.4, the project chat:** once chosen (first apply, or the first human send in a project with none) it is never re-chosen by a
   re-plan; it follows only its own handoff chain. Replaces "never switched while the window is open".
5. **§6 phase 4, the triage session:** a fresh hidden Manta session per background delivery, serialized per project (≤ 2 box-wide,
   durable queue ≤ 50 per project), with the target chat's tools and folder. A long-lived session would grow one turn per check-in.
   Routed origins: schedule (prompt), webhook, plugin, peer, tracker, aimed at a led chat in a project folder; a routine moved into a
   chat, agent conversations, jobs and chats outside projects keep today's path. Every failure falls back to today's delivery — a
   background message is never lost.
6. **§6, a decision for the founder:** the triage session does not ask in its own hidden session; `bg_ask` sends one queued prompt
   into the project chat (origin `background-ask`, with the topic) and Manta asks there with the existing question tool.
7. **§5.3, controls:** the approved list is in the 3b brief. "Looks related to …" carries only **Move it there** (no "Keep here").
8. **Release:** no release between the 3a and 3b merges (3a alone hides migrated conversations); 4a and 4b ship together.
9. **§7.4, the migration is applied once** (owner review of 3a): after a plan run has been applied the box resumes that run's unapplied units and nothing else, and the planner starts no new run. Re-applying untouched units after a planner change is a follow-up.
10. **§7.3, a workspace root is not a project:** a registered folder that holds other registered projects is outside any project; its chats stay ordinary rows and it never gets a project chat.
