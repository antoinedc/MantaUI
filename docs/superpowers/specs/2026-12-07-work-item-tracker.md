# Work-item tracker, first version — spec

Status: round 1, for @product-designer (Fleet, Needs you and agent-page lines) and @dev (build), checked by @reviewer. Round 0 was reviewed by
@tech-lead (`docs/reviews/2026-12-07-tech-review-work-item-tracker.md` on branch `tech-review-work-item-tracker-v1`, verdict "request changes");
this round adopts its findings and the user's final decisions of 2026-12-07. Product decisions were agreed with the user in chat; this spec pins
them.
Builds on: request tracking (`2026-12-03-request-centric-fleet-pilot.md`) and its amendment **"Request tracking without a built-in workflow"**
(`2026-12-05-request-tracking-without-workflow.md`, store schema 3), Fleet projects overview (`2026-11-29`), Fleet redesign (`2026-11-28`), agent
chat tasks (`2026-11-28`), background work budget (`2026-11-17`), routines, learned preferences (Architect v2 PR D).

**Decision this spec obeys (no-hard-coded-workflow, 2026-12-05).** Only Manta, the Architect and Dev are built in. No workflow, step order or role
is hard-coded or guessed from an agent's name; there is no review concept, verdict vocabulary or fixed phase in tracking. Tracking records facts,
never refuses or holds up a launch, and records a code version only when a job left a different committed version. The existing vocabulary test
(`src/server/requests/noWorkflowVocabulary.test.mjs`) covers the tracker code too. **Consequence here:** the product knows labels, duties,
handlers and generic events only. The seven labels and their links are this box's data, written by Manta when it sets the tracker up.

## 1. Problem

**Story.** The user asks Manta for a change in Ronda. Dev builds it and stops; nobody asks the next agent; the branch sits for two days until the
user notices in Fleet and re-explains what to do next. A finding raised by one agent lives only in a result card. A "check signup conversion in a
week" becomes a routine that runs forever. Work moves only when the user pushes it: there is no shared place where work is filed, owned, routed
and chased, so a delivery lead, PM or tech lead agent has nothing to watch and nothing to act on.

**Who has it.** The user running several projects with a team of agents (this box has twelve agent folders and several projects).

**How we'll know it worked** (measure for two weeks after release; the lead turns §8.5 into a scheduled check):
- Outcome: of items whose stall deadline expired, the share that got a progress event within 24 h after the chaser pass. Target ≥ 60 %. No
  baseline (nothing is tracked today).
- Failure signal: the user changing an owner or reopening a dropped item. Target under 1 in 10 sorted items.
- Guardrails: Needs you item entries ≤ 5 per project per week; sorter and chaser calls stay inside the background budget (no refused-then-lost
  item: every refused wake is still waiting).

## 2. Appetite

**Judgement call:** two PRs, about 10–13 build days. PR A (box: schema 4, item and label engine, dispatcher and launch queue, sorter/chaser
batch, tools, guidance) ~8–10 days; PR B (Fleet counts and item line, Needs you entry, agent-page line) ~2–3 days. It rules out:
- any list or board screen, filters or sorting UI;
- any verdict, label name or step order in product code (labels and links are data);
- a model watching items: wakes come from events and expired deadlines; the sorter and chaser are one cheap call per project batch;
- the chaser steering or stopping agents;
- sync with GitHub or Linear.

## 3. Scope

**In (v1):** items per project; four state categories; labels and link rules as per-project data, **seeded on this box** with the seven agreed
labels and their default handlers (**v1 seed; dynamic labels come in v2**); duties (sort, chase, handle a label) assigned per project; the
"Tracker duties" agent field (what an agent can take); batched sorter and chaser calls; a launch queue with exactly-once launches; stall
deadlines; follow-ups and dated items; routines filing items; Fleet counts, item line, one Needs you entry kind; the agent-page line.

**Out (later, in `docs/agents/follow-ups.md`):** Jev/TypeSafe decisions (shadow mode first, facts only, never code; the event log is ready for it);
custom states and labels, described or learned (v2: labels are already rows, states already map to a category); the chaser steering or stopping
agents; a batched decision digest; any board or list UI; GitHub/Linear sync; a post-ship "did it work?" label for the data analyst.

**Accepted limits**
- An item belongs to one project for life → moving it is drop + refile → rare; keeps every link valid.
- "Shipped" means every code version linked to the item is in the project's default branch (the Fleet branch check), not deployed → the box has no
  general notion of a release.
- An item with no code (a spec, a check) is closed by the sorter or the user → nothing on the box proves it is finished.
- Deadlines are fixed (24 h active, 48 h unsorted open) → no setting in v1, by decision.
- The sorter's one-shot sees titles, why-lines, labels and notes, not code → it routes; reading code is a handler's job.

## 4. Concepts (internal words; none is shown to the user)

| Concept | v1 |
|---|---|
| **Item** | title, why, filer, owner, state category, priority, labels, parent, not-before, dedupe key, links. One project, or none (Manta places it). |
| **State category** | `open` → `active` → `done` / `dropped`. Fixed in v1; a v2 custom state maps to one of these. |
| **Priority** | `urgent`, `high`, `normal`, `low`; `null` until sorted (filers only suggest). |
| **Label** | a row of the project: name, handlers, allowed next labels, one-at-a-time flag. "Waiting on X". |
| **Link rule** | data of three generic kinds only: *code version recorded while label L is open → close L, add M*; *handler of L finishes → it names the next label from L's allowed list*; *a label added the 3rd time on one item → hold, Needs you*. |
| **Duty** | `sort`, `chase`, `handle <label>`, assigned per project (who does it). The agent field says what an agent **can** take. |

**This box's seed** (data written by Manta when it first sets up a project's tracker, from the labels agreed with the user; none of it is in
product code):

| Label | Default handler | Allowed next | One at a time |
|---|---|---|---|
| needs spec | @product-manager | needs design, needs tech check, needs claims check, needs build | no |
| needs design | @product-designer | needs tech check, needs build | no |
| needs tech check | @tech-lead | needs spec, needs build | no |
| needs claims check | @gtm-strategist | needs build | no |
| needs build | @dev (or another owner, e.g. @seo-content) | — (rule: code version recorded → needs review) | **yes** |
| needs review | @reviewer | ready to ship, needs build | no |
| ready to ship | Manta only | — | no |

Seed link rules: *code version recorded while "needs build" is open → close it, add "needs review"*. The handler of "needs review" names
"ready to ship" or "needs build" itself; the box reads only which allowed label it named, never its words. A label offered only where its handler
has a seat.

## 5. User stories (each testable alone; fake models and injected I/O, never live opencode, tmux or git)

### US-1 (P1) · Any agent or routine run files an item
- Given Dev's task in Ronda, When it calls `tracker_file`, Then the item is stored `open`, priority `null`, suggestions kept apart, a `created`
  event is written, and Ronda's sort batch is due; And the filer applies no label.
- Given an open item with the same dedupe key in Ronda, When a routine re-files it, Then no new item is made: the item's "seen again" count rises,
  the run is linked, and its deadline does **not** restart.
- Given a job that already filed 3 items, When it files a 4th, Then it is refused (`FILE_CAP`, "This task already filed 3 items;
  put the rest in your report"); And nothing is stored. A routine run has no per-run limit (amended 2026-12-08: a Ronda run's 4th item was
  refused); it still counts towards the project's 30 a day.
- Given a routine run as @delivery-lead, Ronda's sorter, When it calls `tracker_label`, Then it is refused (`NOT_ALLOWED`, "A routine run can file
  and suggest, not sort"); filing, suggesting and reading still work.
- Given a chat or task with no project, When an item is filed without `project`, Then it is stored unplaced and Manta places it, or asks (US-8).

### US-2 (P1) · Sorting and chasing are one cheap call per project
- Given four unsorted items in Ronda, When the sort batch runs (debounced 10 min after the first due event), Then **one** tool-less call on the
  cheap writer, with the sorter agent's instructions, the project's labels, owners and priorities as closed lists, returns a choice per item;
  the box checks each against the lists and the sorter's rights, then applies it as the sorter (priority, owner, labels, merge into an older item,
  drop with a one-line reason, or "ask the user" → Needs you).
- Given the call returns an unknown label, owner or a drop without a reason, Then that item's choice is discarded, the item stays unsorted, and the
  rest apply.
- Given the background budget is used up, When a batch is due, Then it waits quietly and runs when the budget allows; And no item is dropped,
  nothing is shown to the user for it.
- Given stalled items in Ronda, When the chase batch runs, Then one call per project covers them all and may, per item, add a comment, suggest a
  next label (which wakes the sort batch) or ask the user; And it cannot launch, stop or message a task.
- A full agent job starts only for real work: a handler launched by a label.

### US-3 (P1) · Labels launch handlers, exactly once, and only through Manta's dispatcher
Label names below are this box's seed data, used as examples; the tests build the same cases from labels with neutral names (L1, L2…).
- Given "needs build" is added, When the label commits, Then in the same transaction a launch row keyed by (item, label, round) with pre-minted
  job, session and message ids is written; the dispatcher launches Dev under Ronda's hidden tracker conversation; the item turns `active`.
- Given the box restarts between commit and launch, When it starts, Then it finds the launch row, finds or not the job by its pre-minted id, and
  adopts it or launches it once; And never a second job.
- Given the same label is added twice concurrently (a rule and the sorter), Then the second is a no-op event; one launch.
- Given 10 jobs already run box-wide, When a launch is refused by the cap, Then the row stays `waiting` and is retried after the next job ends or
  on the 60 s sweep; And it is never dropped.
- Given "needs build" (one at a time) has a running handler, When the item also gets "needs build" again or a second one-at-a-time label, Then that
  launch waits until the first ends. Given "needs spec", "needs design", "needs tech check" and "needs claims check" at once, Then all four run in
  parallel.
- Given Dev's job leaves a different committed version, Then a `code-version` event is recorded and the seed rule closes "needs build" and adds
  "needs review" (one new launch).
- Given the reviewer's job calls `tracker_label` closing "needs review" with `next: "needs build"` and a note, Then "needs build" is added (round 2)
  with the note attached; with `next: "ready to ship"`, that label is added; with a label not in the allowed list, refused (`INVALID`, naming the
  allowed ones).
- Given "needs build" would be added a 3rd time on one item, Then it is not added: the item is held and goes to Needs you ("needs build came back
  a third time"); And nothing launches.
- Given a handler's job ends without closing its label, Then one automatic relaunch happens only if it ended stalled, lost or out of time; if it
  ended done, the item is held (Needs you: "@dev finished without saying what comes next").
- Given "ready to ship", Then Manta asks to merge per the user's autonomy settings (unchanged); when all linked code versions are in the default
  branch and no label is open, the item becomes `done`; And the tracker never merges.
- Given a label whose handler has no seat in the project, Then it is not offered (`NO_HANDLER`); if an item already carries it, Needs you once per
  project and label.

### US-4 (P1) · Stalls are found from facts and capped
- Only progress events restart an item's deadline: state, label or owner change, work started or ended, a code version, a handler's report.
  Comments, re-files, suggestions and chaser passes do not.
- Given an `active` item with no progress for 24 h, or an unsorted `open` item for 48 h, Then it joins the project's next chase batch.
- Given a `low` item, Then its deadline wakes nothing.
- Given the chaser has covered an item twice with no progress between, Then it is not chased again: Needs you ("#14 has been stuck since
  Tuesday").

### US-5 (P1) · Follow-ups and dated items
- Given a job files "check signup conversion" with `parent` and a `notBefore` in 7 days, Then it is hidden from reads and wakes nothing until
  that date; then it is `open` and due for sorting.
- Given an item with open follow-ups ships, Then it becomes `done`; the follow-ups are unaffected.
- Given a one-off "check in N days" in Manta's guidance, Then it becomes a dated item, not a routine; recurring checks stay routines.

### US-6 (P1) · Duties set up on first use, changed in chat
- Given the first item in a project, Then Manta writes the project's labels and duties from the seed and each seated agent's "Tracker duties"
  field (else its description), and says it in one line at the start of its next reply in a chat of that project.
- Two agents can take `sort` in one project → Manta asks once in that line; Manta sorts meanwhile.
- "Let @tech-lead chase Ronda" → Manta changes the duty and confirms in one line.
- The user moving an item's owner from A to B for the same project and label a second time within 30 days → a learned preference is proposed,
  released by the existing "learn a preference" level, with Undo.
- An agent removed → its duties return to Manta; one line, same channel.
- The agent page shows one line, e.g. "In the tracker: sorts new items and chases stuck ones."

### US-7 (P1) · Fleet is driven by items, and stays bounded
- Projects view: "N open · N active" per project; a project with nothing `active` **and no running task** is Quiet (§11 Q4); the summary writer
  gets the top items (due follow-ups, high priority, held) as facts within its existing cap and 15-minute throttle. Item changes raise the
  existing, coalesced Fleet hint; no per-item event.
- Agents view: a running row that serves an item shows its title.
- Needs you: one new entry kind, "item waiting on your OK", with its reason and the existing **Open conversation** action (opens the project's
  most recent Manta chat, else a new Manta chat in that project). No new control. At most one "no handler" entry per project and label.
- An older box (fields absent) changes nothing.

### US-8 (P2) · The user works the tracker through chat
- "What's in the Ronda backlog?" → Manta reads and answers. "Drop 14, it's done" → dropped with the user's words. The user can do everything.
- An unplaced item → Manta places it, or asks at the start of its next reply in a chat; if none within a day, a Needs you entry ("no project").

### US-9 (P2) · Routines and the tracker
- A routine run files items for actionable findings, its report links them, the sorter merges repeats (dedupe, US-1). Routine memory keeps
  baselines, not open-issue lists (guidance). A routine notifies per its own setting; an item reaches Needs you only when it needs the user's OK.

## 6. Requirements

- **FR-001** Items, labels, duties, launch rows and events live in the request-tracking store (schema 4), created through its existing
  copy-first upgrade in one transaction; an unreadable store is never replaced by an empty one (tools refuse with "The tracker couldn't read its
  store", Fleet omits the tracker fields).
- **FR-002** Product code contains no label name, verdict, step order or agent name; the vocabulary test scans the tracker code. Labels, handlers,
  allowed next labels and link rules are project data.
- **FR-003** A label add, its event and its launch row commit in one transaction keyed by (item, label, round); launch ids are minted before the
  launch; boot reconciles launch rows with the job store by id. Exactly one job per row.
- **FR-004** Launches refused by the running cap or the budget wait and are retried (next job end, 60 s sweep); never dropped. At most one running
  handler of a one-at-a-time label per item; other labels' handlers run in parallel.
- **FR-005** Parallel handlers don't conflict: each closes only its own label, writes only its own note and its own files (its own worktree branch,
  or none for read-only agents); only a one-at-a-time label's handler may produce the item's code version. Label changes on one item are
  serialised by the store's write transaction.
- **FR-006** Tracker-started jobs have one hidden, internal tracker conversation per project as parent (never "led", never tracked as a human
  request); their results become item events; decisions go to Needs you.
- **FR-007** Sorter and chaser: one batched, tool-less cheap call per project per pass, charged to the background budget, debounced 10 min. A
  handler for an item that traces to a human request is ordinary work; one for an item filed only by agents or routines is background work.
- **FR-008** Permissions come from the verified caller (§7.4), never from an agent's name or a model's claim.
- **FR-009** Filing caps: 3 per job (across its rounds), none per routine run (amended 2026-12-08), 30 per project per day; over the cap → refused, into the report.
- **FR-010** Deadlines and `notBefore` are stored on the item with an index; one timer for the earliest, re-armed at boot and after each write;
  the 60 s sweep is the backstop. Only progress events reset.
- **FR-011** Tracking never refuses or holds up a launch it did not start: a handoff from the user or Manta that names an item is recorded and
  linked, whatever runs.
- **FR-012** Upgrade: schema 4 rides the box update; projects get tracker data on first use; agents without the new field use their description;
  guidance (`GUIDANCE.md` + `GUIDANCE.history`) and the Dev template's field arrive through the normal update. No manual step.
- **FR-013** User-visible lines are plain language: no "category", "workflow", "config", ids beyond "#12".

## 7. Contracts (pinned)

### 7.1 Schema 4 (request store, `~/.manta/requests/state.sqlite`)
```text
item(id TEXT PK 'itm_<uuid>', project_slug TEXT NULL, number INTEGER,        -- number: "#12", per project
     title TEXT(1–120), why TEXT(1–500), filer_kind TEXT('user'|'agent'|'routine'), filer_id TEXT,
     owner TEXT NULL, state_category TEXT('open'|'active'|'done'|'dropped'), priority TEXT NULL,
     suggested TEXT(json), parent_id TEXT NULL, merged_into TEXT NULL, drop_reason TEXT NULL,
     not_before INTEGER NULL, dedupe_key TEXT NOT NULL, seen_again INTEGER, chase_count INTEGER,
     held TEXT(json) NULL,                                                    -- {reason,text,since}
     deadline_at INTEGER NULL, created_at, updated_at)
  UNIQUE(project_slug, dedupe_key) WHERE state_category IN ('open','active'); INDEX(deadline_at); INDEX(not_before)
label(id TEXT PK, project_slug, name, handlers TEXT(json slugs|'manta'), next TEXT(json label ids), one_at_a_time INTEGER)
label_rule(id, project_slug, kind TEXT('code-version'), while_label_id, add_label_id)
item_label(item_id, label_id, round INTEGER, added_at, removed_at NULL, note TEXT NULL)
  UNIQUE(item_id, label_id) WHERE removed_at IS NULL
item_link(item_id, kind TEXT('request'|'operation'|'attempt'|'evidence'|'job'|'routine-run'), ref TEXT, PRIMARY KEY(item_id,kind,ref))
item_event(seq INTEGER PK AUTOINCREMENT, item_id, kind, actor TEXT(json {kind,id,jobId?}), cause_seq INTEGER NULL, data TEXT(json), at)
dispatch(id, item_id, label_id, round, state TEXT('waiting'|'claimed'|'launched'|'ended'), job_id, session_id, message_id,
         attempts INTEGER, next_at INTEGER, UNIQUE(item_id,label_id,round))
duty(project_slug, duty TEXT('sort'|'chase'|'handle'), label_id NULL, agent_slug)
tracker_session(project_slug PK, session_id)
```
`operation` gains a producer kind for system launches; its `enrollment_id` and `source_span` become nullable (a table rebuild inside the same
copy-first step). Item ↔ request and item ↔ job are many-to-many through `item_link`.

### 7.2 Events (`item_event.kind`)
Progress (reset the deadline): `created`, `label-added`, `label-removed` (with `next`), `state-set`, `owner-set`, `work-started`, `work-ended`
(outcome), `code-version` (from request tracking's fact), `handler-report`. Not progress: `suggested`, `commented`, `seen-again`, `chased`,
`held`, `answered`, `due`, `merged`, `shipped`. Every event names its actor and, when another event caused it, `cause_seq`. Deadlines: `active`
24 h; `open` with `priority: null` 48 h; sorted `open`, `low`, `done`, `dropped`, hidden → none.

### 7.3 Tools (plugin `docs/opencode-plugins-v2/manta/tools/tracker.ts`, thin registrars over `POST /api/tracker/<op>`)
| Tool | Input | Who |
|---|---|---|
| `tracker_file` | `{title, why, project?, parent?, notBefore?: "YYYY-MM-DD", dedupeKey?, suggestLabels?, suggestPriority?}` | any caller (cap §FR-009) |
| `tracker_read` | `{project?, item?, state?: string[], includeHidden?, cursor?}` → ≤ 50 items/page | any caller (own project; user: all) |
| `tracker_suggest` | `{item, labels?, priority?, note?}` | any caller; makes the sort batch due |
| `tracker_comment` | `{item, text ≤ 1000}` | any caller except filers |
| `tracker_label` | `{item, add?: string[], remove?: string[], next?: string, note: string}` | sorter/user: any; handler: remove its own label + `next` from the allowed list |
| `tracker_set` | `{item, priority?, owner?, state?: "open"\|"done"\|"dropped", reason?, mergeInto?, ask?: {reason, text} \| null}` | sorter, user; Manta for placing |
The plugin passes `sessionID`, `messageID`, `callID`; the box binds the caller with the live-call check. The sorter and chaser one-shots don't use
tools: their JSON output is applied by the box through the same functions with the sorter's or chaser's rights. Errors are **class 2** (AI-tool
raw bodies, BET-1460 marker): `{ok:false, error, code}`, codes `NOT_ALLOWED`, `FILE_CAP`, `NO_HANDLER`, `NOT_FOUND`, `INVALID`, `UNAVAILABLE`;
each sentence says what to do instead.

**Ask reasons** (`held.reason`): `scope`, `priority`, `user-visible`, `no-handler`, `label-repeat`, `no-next-label`, `stuck`, `no-project`,
`duty-conflict`.

### 7.4 Caller and rights
First match wins: (1) **You** — the lead's call in a led chat whose turn answers a positively human-origin message; (2) **Duty** — a job the
dispatcher started, carrying `{project, duty, item, label}`, rights for that item only; (3) **Filer** — any other job, routine run (always,
whoever it runs as), agent conversation or led-chat turn with a project; else refused.

| | file | read | suggest | comment | label add | label remove | priority/owner/state | merge/drop | ask the user |
|---|---|---|---|---|---|---|---|---|---|
| You | ✓ | all | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | answer/clear |
| Sorter (batch output) | — | project | — | ✓ | any | any | ✓ | ✓ | ✓ |
| Chaser (batch output) | — | project | ✓ | ✓ | ✗ | ✗ | ✗ | ✗ | ✓ |
| Handler of L | ✓ | project | ✓ | ✓ | only via `next` | L only, note required | ✗ | ✗ | ✓ |
| Filer | ✓ (cap) | project | ✓ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ |
Manta holds the sorter's rights where it fills `sort`, and alone acts on a label whose handler is "manta". Only Manta (at the user's words) and
the Architect (a new label with its handler and instruction change) write label rows.

### 7.5 "Tracker duties" agent field (capability, not assignment)
Frontmatter `tracker_duties` (optional, one line ≤ 200 chars): comma-separated `sort`, `chase`, `handle <label name>`. Unknown tokens refuse
the agent change. Set through the existing agent change flow and Settings; the Dev template gains `tracker_duties: handle needs build`. The
per-project `duty` rows decide who actually does it.

### 7.6 Fleet and Needs you wire (additive; absent = older box)
`FleetProject.items?: {open, active, dueFollowUps}`; running row `item?: {number, title}`; `NeedsYou.itemWaits?: Array<{itemId, number, project,
title, reason, text, since}>` counted in `count`. The summary writer's data gains ≤ 10 item facts (`I1…`) inside its existing cap.

## 8. Technical approach (high level)

### 8.1 Parts touched
Request store (schema 4 + migration); new tracker engine beside it (label engine, dispatcher, sweep; injected I/O); `delegate.mjs` (accepts a
pre-minted launch from the dispatcher, reports job start/end; no other change to the cap); `agents.mjs` (caller binding, duty setup,
`tracker_duties` field, the one-line notes via the lead brief, agent-page line, Fleet fields); the cheap-writer runner for the batches
(background class); `routines` run guidance; `GUIDANCE.md`; renderer Fleet project line, running row, Needs you entry (existing card and its
Open conversation action), agent page.

### 8.2 Launch path
Label add → one transaction (event, `item_label` round, `dispatch` row with pre-minted ids, producer key `tracker:<item>:<label>:<round>`) →
dispatcher claims → writes the delegate reservation with those ids → launches under the project's tracker conversation → `work-started`. Boot:
join `dispatch` and the job store by id (found → adopt; not found and never sent → launch). Cap or budget refusal → `waiting` with `next_at`.

### 8.3 Batches
Sort: due on `created`, `suggested`, `due` (dated), `seen-again` never. Chase: due when deadlines expire. Each pass: ≤ 10 items per call (more
items → several calls in the same pass), closed lists, output JSON validated with ajv; refused by the budget → wait.

### 8.4 Upgrade path
Schema 4 is applied by the store's existing copy-first upgrade on the first open after the update. Nothing else changes until the first item;
the seed is written per project at that moment.

### 8.5 Measurement (for the lead's scheduled check)
Two weeks after release, read-only on the request store: (a) items with a `chased` event followed by a progress event within 24 h ÷ items
chased (≥ 60 %); (b) items with a user `owner-set` or reopen ÷ items sorted (< 10 %); (c) `held` events per project per week (≤ 5); (d) `dispatch`
rows `waiting` older than 24 h (expect 0; any → report).

## 9. Libraries considered (numbers fetched 2026-12-07: deps.dev and npm downloads API, week 2026-11-30–12-06)

| Need | Chosen | Considered | Why rejected |
|---|---|---|---|
| States and label rules | Plain rows and three generic rule kinds | xstate 5.33.5 (MIT, 9.38 M/wk); robot3 1.4.0 (BSD-2, 2.37 M/wk) | A statechart is the fixed workflow the decision removes. |
| Deadlines, dated items | Deadline column + one timer for the earliest + 60 s sweep | croner 11.1.0 (MIT, 17.7 M/wk; already a dependency at ^10); bullmq 6.7.13 (MIT, 14.9 M/wk, needs Redis or Postgres); agenda 6.2.8 (MIT, 244 k/wk, needs a database backend) | The row must be the truth across restarts; croner would rebuild from the same table; the others need a server the box doesn't run. |
| Storage, exactly-once | Request store (node:sqlite, schema 4) | A separate store | Loses the single transaction between label, event and launch row. |
| Validation of tool input and batch output | ajv 8.20.0 (already used) | — | — |
| Fleet UI | Existing Fleet and Needs you components | Any list library | No list screen. |

Web UI for PR B (modern-web-guidance, searched 2026-12-07): `accessibility` (counts and reasons as text, not colour alone; updates through the
page's existing status region), `dynamic-sort` (entries re-ordering on refresh must not move focus), `skeleton` (reuse Fleet's loading layout).

## 10. Risks and rabbit holes
1. **Launch storms.** A seed rule plus a burst of labels could fill the 10-job cap. Mitigation: the queue (FR-004), one-at-a-time labels, the
   third-time hold.
2. **"You" rights through Manta.** If the human-origin fact is wrong, Manta could drop or merge on its own. Rights only for a turn answering a
   positively human message; every change records its source message id; @reviewer treats this check as security-relevant.
3. **Handlers that don't name a next label.** Caught by the "finished without saying what comes next" hold and by deadlines; seed instructions
   for each handler must say to call `tracker_label` (Architect's job, via the normal agent change flow).

## 11. Decided questions (round 1)
1. **One-line notes** (duty read-back, removed agent, duty conflict, no project): Manta says them at the start of its next reply in a chat of that
   project; after a day with no chat, only "duty conflict" and "no project" become Needs you entries. *Decided as recommended.*
2. **Background budget:** sorter and chaser run as batched cheap calls on the background budget; when it's used up, the wake waits quietly.
   *Decided by the user.*
3. **Needs you action:** the existing Open conversation action; no new control. *Decided by the user.*
4. **Running tasks without an item:** a running row still makes a project In progress; Quiet = nothing active and nothing running. Revisit after
   two weeks of data. *Decided as recommended.*
5. **Cap for routine runs:** 3 per run (also the tech lead's number). *Decided.*
6. **Label list changes:** Manta renames or removes at the user's words; the Architect adds a label with its handler. *Decided as recommended.*
7. **Labels and links:** per-project data, seeded; handlers name the next label from an allowed list; no verdict in the box. *Decided by the user.*
8. **"After 2 rounds":** the same label added a third time on one item → hold, Needs you. *Decided by the user.*
9. **Tracker duties field:** kept as capability; assignment per project. *Decided by the user* (the tech lead had suggested dropping it).
10. **Parallel handlers:** allowed; one at a time only for labels flagged so (seed: needs build). *Decided by the user.*

**Still open (not blocking):** the dedupe key when a filer gives none is "normalised title + filer" (tech lead); two filers phrasing the same
bug differently stay two items until the sorter merges them. Accepted for v1 unless the user wants a model-based match.

## 12. Hand-off (for @product-designer, @dev and @reviewer)
**Goal:** a per-project work tracker that agents and the user fill, Manta's box routes from facts and data, and Fleet reflects, with no list screen.
**Must keep:** no label name, verdict, step order or agent name in product code (the vocabulary test must pass and scan the tracker code); only the
dispatcher starts tasks; exactly one launch per (item, label, round); nothing dropped at the cap or the budget; tracking never blocks a launch it
didn't start; permissions from the verified caller; no new control; autonomy for merge/deploy unchanged; upgrades automatic.
**Acceptance criteria:** US-1…US-9 and FR-001…FR-013, each a test with fake models and injected I/O.
**Accepted limits:** §3.
**@product-designer draws** (`docs/screens/tracker/`): the project's counts line; the running row's item line; the Needs you entry for each ask
reason, using the existing card; the agent page's tracker line.
**Checks:** typecheck and test suites run on the remote VMs (`fs-run.sh`), never on the dev box.
