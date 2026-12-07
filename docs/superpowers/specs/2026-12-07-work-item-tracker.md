# Work-item tracker, first version — spec

Status: draft for @product-designer (the Fleet and agent-page lines) and @dev (build), checked by @reviewer. Round 0. Every product decision
below was agreed with the user in chat on 2026-12-06/07; this spec pins them, it does not reopen them. Genuine gaps are in §11.
Builds on: request tracking (`docs/superpowers/specs/2026-12-03-request-centric-fleet-pilot.md`, `src/server/requests/`), Fleet projects overview
(`2026-11-29-fleet-projects-overview.md`), Fleet redesign (`2026-11-28-fleet-redesign.md`), agent chat tasks (`2026-11-28-agent-chat-tasks.md`),
routines (`2026-10-30-routines-design.md`), learned preferences (Architect v2 PR D). Respects the decision "No hard-coded workflow": only Manta, the
Architect and Dev are built in; the tracker knows items, states, labels, duties and handlers, never a role name.
Not read: the wiki decision pages named in the brief (this job had no access to the knowledge folder). The rules above are taken from the brief and
the repo's `AGENTS.md`; @reviewer should check §4 against those pages.

## 1. Problem

**Story.** The user asks Manta for a change in Ronda. Dev builds it and stops; nobody asks the reviewer; the branch sits for two days until the user
notices in Fleet and re-explains what to do next. A reviewer's finding ("also fix the empty state") lives only in a result card. A "check signup
conversion in a week" becomes a routine that runs forever. Today work moves only when the user pushes it: there is no shared place where work is
filed, owned, routed and chased, so a delivery lead, PM or tech lead agent has nothing to watch and nothing to act on.

**Who has it.** The user running several projects with a team of agents (this box has twelve agent folders and several projects).

**How we'll know it worked** (measure for two weeks after release; the lead turns it into a scheduled check, §8.4):
- Outcome: items that stall get moved without the user. Query the tracker store: of items whose stall deadline expired, the share that got a new
  event (other than the chaser's own wake) within 24 h after the chaser ran. Target ≥ 60 %. No baseline exists (nothing is tracked today).
- Failure signal: the user reassigning an owner or reopening a Dropped item. Target: under 1 in 10 items sorted.
- Guardrails: Needs you item-waits ≤ 5 per project per week; tracker duty tasks ≤ 15 % of background spend (existing usage ledger).

## 2. Appetite

**Judgement call:** two PRs, about 9–12 build days. PR A (box: store, tools, duties, events, dispatcher, permissions, guidance) ~7–9 days; PR B
(Fleet counts and item line, Needs you type, agent-page line) ~2–3 days. It rules out:
- any list or board screen, filters, sorting UI, drag and drop;
- custom states or labels, and anything learned from use;
- a model watching items: every wake comes from a fact (an event or an expired deadline);
- the chaser steering or stopping agents;
- sync with GitHub or Linear.

## 3. Scope

**In (v1):** items per project; four fixed states; the seven labels; three duties (sort, chase, handle a label) assigned per project; six agent
tools; automatic links between labels; stall deadlines; follow-ups and dated items; routines filing items; the "Tracker duties" agent field; Fleet
counts, item line and one Needs you type; the agent page line.

**Out (later, listed in `docs/agents/follow-ups.md`):** Jev/TypeSafe decisions (shadow mode first, facts only, never code); custom states and labels,
described or learned; the chaser steering or stopping agents; a batched decision digest; any board or list UI; GitHub/Linear sync; a post-ship
"did it work?" label for the data analyst.

**Accepted limits**
- An item belongs to one project for life → moving it means drop + refile → rare, and keeps every link valid.
- "Ships" means the build's branch is in the project's default branch (the Fleet branch verdict `landed`), not deployed → the box has no general
  notion of a release (Fleet overview §13.2 made the same call).
- An item whose work has no code (a spec, a check) is closed by the sorter or the user, not automatically → nothing on the box proves it shipped.
- A stall is noticed up to 60 s late (the sweep) → deadlines are hours.
- Deadlines are fixed (24 h Active, 48 h unsorted Open) → no setting in v1, by decision.

## 4. Concepts (the tracker's own words; none of them is shown to the user)

| Concept | v1 |
|---|---|
| **Item** | title, why, filer, owner, state, priority, labels, parent, not-before, links. One project, or none (then Manta places it). |
| **States** | `open` → `active` → `done` / `dropped`. Fixed. |
| **Priority** | `urgent`, `high`, `normal`, `low`; `null` until sorted (a filer's suggestion is kept apart). |
| **Label** | "waiting on X". v1 set: needs spec, needs design, needs tech check, needs claims check, needs build, needs review, ready to ship. |
| **Duty** | `sort`, `chase`, `handle:<label>`. Assigned per project to agents. |
| **Project tracker data** | the duty assignments and the label list of one project (the brief's "workflow data"; the user never sees the word). |

**Expected first fill on this box** (an acceptance example, not code): needs spec → @product-manager, needs design → @product-designer, needs tech
check → @tech-lead, needs claims check → @gtm-strategist, needs build → @dev (or @seo-content where its seat fits), needs review → @reviewer,
ready to ship → Manta only. Nothing in code maps a label to an agent: each agent's "Tracker duties" field (§7.6), else its description, decides.

## 5. User stories (each testable on its own; all tests use fake models and injected I/O, never live opencode)

### US-1 (P1) · Any agent or routine run files an item
- Given Dev's task in Ronda, When it calls `tracker_file` with a title and why, Then the item is stored `open`, project Ronda, filer `dev`, priority
  `null`, its suggested labels/priority kept as suggestions, and the project's sorter is woken once; And no label is applied by the filer.
- Given that task already filed 3 items, When it files a 4th, Then it is refused with "This task already filed 3 items; put the rest in your
  report"; And nothing is stored.
- Given a routine run as @delivery-lead, which is Ronda's sorter, When it calls `tracker_label`, Then it is refused (`NOT_ALLOWED`, "A routine run
  can file and suggest, not sort"); And it can still file, suggest and read.
- Given a chat or task with no project (Manta's home), When an item is filed without `project`, Then it is stored with no project and Manta's
  placing is woken (it sets the project, or asks the user, §US-8).

### US-2 (P1) · The sorter sorts
- Given a new item in Ronda and @delivery-lead holding `sort` there, When the event fires, Then Manta starts one sorter task for @delivery-lead with
  that item; the sorter sets priority, owner and labels, merges a duplicate into the older item (the duplicate becomes `dropped`, "merged into
  #12"), or drops noise with a one-line reason.
- Given a sorter task already running for Ronda, When three more events arrive, Then no second sorter task starts; the events are handed to the
  running one as one follow-up round when it ends.
- Given `tracker_set` with `state: "dropped"` and no reason, Then it is refused ("Say why in one line").

### US-3 (P1) · A label moves work to its handler, and only Manta launches it
- Given an item gets `needs build` and Dev handles it in Ronda, When the label lands, Then Manta starts a Dev task linked to the item, the item turns
  `active`, and Fleet's row for that task shows the item; And no agent tool can start a task.
- Given a Dev build linked to the item is running, When anything asks for a second build on it, Then it is refused (`ITEM_BUSY`, "A build is
  already running for this item").
- Given the build ends with a new code version, Then `needs build` is removed and `needs review` added (with a note naming the version).
- Given the review handler removes `needs review` with outcome `pass`, Then `ready to ship` is added; with outcome `changes`, `needs build` is added
  again with the findings attached; on the second `changes`, the item goes to Needs you ("Two review rounds still have blocking findings") instead.
- Given `ready to ship`, Then Manta asks to merge per the user's autonomy settings (unchanged); When the branch lands, the item becomes `done` and the
  label is removed; And the tracker never merges.
- Given a label whose handler has no seat in the project, Then it is not offered (refused with "No one in this project handles needs design"),
  unless the item already carries it, in which case the item goes to Needs you ("No one handles needs design here").

### US-4 (P1) · Stalls wake the chaser, from facts only
- Given an `active` item with no event for 24 h (or an unsorted `open` item for 48 h), When the sweep sees the expired deadline, Then Ronda's chaser
  is woken for that one item; the chaser may comment or suggest the next handoff to Manta; And it cannot stop or message the working task.
- Given any event on an item (§7.2), Then its deadline restarts.
- Given a `low` item, Then its deadline never wakes anyone.
- Given the chaser ran for an item and nothing changed, Then it is not woken again for that item until a new deadline expires (one wake per
  deadline).

### US-5 (P1) · Follow-ups and dated items
- Given a review task files "check signup conversion" with `parent: 12` and `notBefore` in 7 days, Then the item is hidden from reads and wakes
  nobody until that date; on the date it appears in `open` and wakes the sorter.
- Given item 12 has open follow-ups, When its work ships, Then it becomes `done`; the follow-ups are unaffected.
- Given a one-off "check in N days" in any guidance Manta follows, Then it becomes a dated item, not a routine; recurring checks stay routines.

### US-6 (P1) · Duties are filled on first use and can be changed in chat
- Given the first item in a project, When Manta fills the duties, Then it uses each seated agent's "Tracker duties" field, else its description;
  tells the user in one line (e.g. "In Ronda's tracker: @delivery-lead sorts and chases, @reviewer handles needs review, …"); And a duty no seated
  agent can take goes to Manta (sort, chase) or, for a label, leaves it with no handler.
- Given two agents claim `sort` in one project, Then Manta asks the user once and assigns nothing until answered (Manta sorts meanwhile).
- Given the user says "let @tech-lead chase Ronda", Then Manta changes it and confirms in one line.
- Given the user reassigns an item's owner from A to B for the same project and label a second time within 30 days, Then a learned preference is
  proposed ("In Ronda, items labelled needs design go to @B"), released by the existing "learn a preference" level, with Undo.
- Given an agent is removed, Then its duties return to Manta and the user is told in one line.
- The agent page shows one line, e.g. "In the tracker: sorts new items and chases stuck ones." (Ronda: …, per project when they differ.)

### US-7 (P1) · Fleet is driven by items
- Projects view: each project shows "N open · N active"; a project with nothing `active` is Quiet; the summary writer gets the project's items and
  mentions due follow-ups. Agents view: a running row that serves an item shows its title. An older box (no field) changes nothing.
- Needs you shows "item waiting on your OK" with its reason; the reasons are exactly: scope, priority, user-visible change, no handler, two review
  rounds, no project, duty conflict. It disappears when the user answers in chat (Manta clears it with user rights).

### US-8 (P2) · The user works the tracker through chat
- Given the user in a led chat says "what's in the Ronda backlog?", Then Manta reads the items (`tracker_read`) and answers; "drop 14, it's done"
  drops it with the user's words as reason. The user can do everything (§7.4).
- Given an item with no project, Then Manta places it, or asks the user in its next reply in that chat (or Needs you reason "no project" when no
  chat is waiting).

### US-9 (P2) · Routines and the tracker
- A routine run files items for actionable findings and its report links them; the sorter merges repeats. Routine memory keeps baselines, not
  open-issue lists (guidance change). A routine's notification is unchanged; an item reaches Needs you only when it needs the user's OK.

## 6. Requirements

- **FR-001** Items, events and project tracker data are stored on the box, survive restarts, and are never replaced by an empty store when the store
  can't be read (every tool refuses with "The tracker couldn't read its store", Fleet omits the tracker fields).
- **FR-002** States change only by: a job linked to the item starting (`open`→`active`; sorter, chaser and placing tasks don't count); the linked
  branch landing while the item is `ready to ship` (→`done`); `tracker_set` within §7.4.
- **FR-003** Only the box's dispatcher (part of Manta, no model call) starts duty tasks, as a handoff from Manta (`startedFrom: "tracker"`), through
  the existing handoff path, so autonomy, seats, learned rules, the knowledge pin and the box-wide running cap apply unchanged.
- **FR-004** Wakes: a new item or a suggestion → the sorter; a label added → its handler; an expired deadline → the chaser; a due dated item → the
  sorter; an unplaced item → Manta's placing. At most one running sorter task per project and one chaser task per item; events during a run are
  given to it as one follow-up round.
- **FR-005** Permissions are checked on the box from the verified caller (§7.4), never from an agent's name or a model's claim.
- **FR-006** A job files at most 3 items (per job id, across its rounds); a routine run at most 3 per run [NEEDS CLARIFICATION: the cap was agreed
  for jobs; applying it to routine runs is assumed].
- **FR-007** Links reuse request tracking and the job store by id; the tracker copies no transcript, evidence body or file.
- **FR-008** Every user-visible line is plain language, no "category", "workflow", "config", state codes or ids beyond "#12".
- **FR-009** Upgrade: the store is created on first use; existing agents without the new field use their description; the guidance and the Dev
  template's field reach existing boxes through the normal update (guidance sync; template rollout). No manual step.

## 7. Contracts (pinned; PR A and PR B build against these)

### 7.1 Item (wire and store)
```ts
type ItemState = "open" | "active" | "done" | "dropped";
type Priority = "urgent" | "high" | "normal" | "low";
interface TrackerItem {
  id: number;                       // per box, shown as "#12"
  project: string | null;           // registry slug; null = not placed yet
  title: string;                    // 1–120 chars
  why: string;                      // 1–500 chars
  filer: { kind: "user" | "agent" | "routine"; agent?: string; jobId?: string; routineRunId?: string };
  owner: string | null;             // agent slug, or "manta"
  state: ItemState;
  priority: Priority | null;
  suggested: { priority?: Priority; labels?: string[] };   // filers' suggestions, latest wins
  labels: string[];                 // label keys, ≤ 7
  parent: number | null;
  mergedInto: number | null;
  dropReason: string | null;        // required when dropped, ≤ 200 chars
  notBefore: number | null;         // epoch ms; hidden while now < notBefore
  waitingOnYou: { reason: WaitReason; text: string; since: number } | null;
  reviewRounds: number;             // count of "changes" outcomes, §7.5
  links: Array<{ kind: "job"; jobId: string } | { kind: "request"; projectSlug: string; requestId: string }
             | { kind: "evidence"; evidenceId: string } | { kind: "routine-run"; runId: string }>;
  deadlineAt: number | null;        // null when done/dropped/low/hidden
  createdAt: number; updatedAt: number;
}
type WaitReason = "scope" | "priority" | "user-visible" | "no-handler" | "review-rounds" | "no-project" | "duty-conflict";
```
Store: `~/.manta/tracker/state.sqlite` (node:sqlite, `user_version` schema check, lazy creation, corrupt or newer → refuse, same rules as the request
store). Tables: `item`, `item_event` (append-only: the item's history), `project_tracker` (§7.5), `wake` (pending/running wakes).

### 7.2 Events (each resets the deadline; each is one `item_event` row)
`created`, `suggested`, `labelled` (add/remove, by whom, note), `set` (priority/owner/state/merge/drop), `commented`, `job-started`, `job-ended`
(outcome), `code-version` (from request evidence `revision`, or a job ended with commits not in the default branch), `review` (outcome), `question`
(a linked task asked the user), `waiting-on-you` / `answered`, `due` (not-before reached), `landed`. Deadlines: `active` 24 h, `open` with
`priority: null` 48 h, `open` sorted → none, `low` → none.

### 7.3 Tools (plugin `docs/opencode-plugins-v2/manta/tools/tracker.ts`, thin registrars over `POST /api/tracker/<op>`)
| Tool | Input | Who |
|---|---|---|
| `tracker_file` | `{title, why, project?, parent?, notBefore?: "YYYY-MM-DD", suggestLabels?: string[], suggestPriority?: Priority, link?: {jobId}}` | any caller |
| `tracker_read` | `{project?, item?, state?: ItemState[], includeHidden?: boolean, cursor?}` → ≤ 50 items/page | any caller (own project; user: all) |
| `tracker_suggest` | `{item, labels?: string[], priority?, note?}` (one of them) | any caller; wakes the sorter |
| `tracker_comment` | `{item, text}` (≤ 1000 chars) | any caller with rights on the item's project |
| `tracker_label` | `{item, add?: string[], remove?: string[], note: string, outcome?: "pass" \| "changes" \| "done", findings?: string[]}` | sorter: any; handler: remove its own label only; user: any |
| `tracker_set` | `{item, priority?, owner?, state?: "open" \| "done" \| "dropped", reason?, mergeInto?, waitingOnYou?: {reason, text} \| null}` | sorter, user; Manta for `ready to ship` and placing |
The plugin passes `sessionID`, `messageID`, `callID`; the box binds the caller with the existing live-call check (`verifyInvocation`). Errors
are **class 2** (AI-tool raw bodies, BET-1460 marker): `{ok:false, error, code}` with codes `NOT_ALLOWED`, `ITEM_BUSY`, `FILE_CAP`,
`NO_HANDLER`, `NOT_FOUND`, `INVALID`, `UNAVAILABLE`. Every refusal sentence says what to do instead.

### 7.4 Who the caller is, and what it may do
The box resolves the caller, first match wins:
1. **You:** the lead's tool call in a led chat whose turn answers a positively human-origin message (request tracking's origin fact).
2. **Duty:** a task the dispatcher started, carrying `trackerDuty: {project, duty, item?, label?}`; rights only for that project (and item).
3. **Filer:** any other task, routine run (always, whoever it runs as), agent conversation or led-chat turn with a project; else refused
   ("Only Manta and its agents can use the tracker").

| | file | read | suggest | comment | label add | label remove | set priority/owner/state | merge/drop | waitingOnYou |
|---|---|---|---|---|---|---|---|---|---|
| You | ✓ | all | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | clear |
| Sorter | ✓ | project | ✓ | ✓ | any | any | ✓ | ✓ | set |
| Handler of X | ✓ | project | ✓ | ✓ | ✗ (suggest) | X only, note required | ✗ | ✗ | set |
| Chaser | ✓ | project | ✓ | ✓ | ✗ | ✗ | ✗ | ✗ | set |
| Filer | ✓ (cap 3) | project | ✓ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ |
Manta holds the sorter's rights in a project where it fills `sort`, and alone may act on `ready to ship`. Sorters can't create labels.

### 7.5 Project tracker data
```ts
interface ProjectTracker {
  project: string;
  duties: { sort: string; chase: string; handles: Record<string, string[]> };   // agent slugs or "manta"; label key → handlers
  labels: Array<{ key: string; text: string; rules: Array<{ on: "code-version" | "pass" | "changes" | "landed"; add?: string; done?: true;
                  maxRounds?: number }> }>;
  filledAt: number; told: boolean;   // told: the one-line read-back was delivered
}
```
v1 label rules (data, shipped as the default set): `needs build` on `code-version` → add `needs review`; `needs review` on `pass` → add
`ready to ship`, on `changes` → add `needs build` with `maxRounds: 2` (the 2nd `changes` sets `waitingOnYou: review-rounds` instead);
`ready to ship` on `landed` → `done`. Other labels: the handler removes its label (`outcome: "done"`) and suggests the next. A label change by the
Architect (new label, together with its handler and instruction change) or by Manta at the user's words (rename/remove) is written here; no other
caller can change this record.

### 7.6 "Tracker duties" agent field
Frontmatter key `tracker_duties` (optional, one line, ≤ 200 chars), comma-separated tokens: `sort`, `chase`, `handle <label text>`.
Example: `tracker_duties: sort, chase` · `tracker_duties: handle needs review`. Unknown tokens refuse the agent change ("Tracker duties can be sort,
chase or handle <label>"). Settable through the existing agent change flow (`agent_change`, Architect drafts, Settings: `settingsSet` gains the field).
The shipped Dev template gains `tracker_duties: handle needs build`.

### 7.7 Fleet and Needs you wire (additive; absent = older box)
`FleetProject` gains `items?: {open: number; active: number; dueFollowUps: number}`. A running row (`agents:tasks`) gains
`item?: {id: number; title: string}`. `NeedsYou` gains `itemWaits?: Array<{id; project; title; reason: WaitReason; text; since}>`, counted in
`count`. The summary writer's data gains a numbered item block (`I1…`, ≤ 15: title, state, labels, owner, due date), inside its existing cap.

## 8. Technical approach (high level)

### 8.1 Parts touched
New `src/server/tracker/` (store, permissions, dispatcher, sweep; injected I/O like `routines.mjs`); `agents.mjs` (caller binding, handoff gains
`item`, duty filling, `tracker_duties` field, agent-page line, Fleet fields); `delegate.mjs` records `trackerItem`/`trackerDuty` on jobs and emits
job start/end to the tracker; request engine evidence `revision`/`review` feeds events; the existing 60 s sweep checks deadlines and dates; `routines`
run guidance; `GUIDANCE.md` ("we'll check later" one-offs become dated items; recurring stay routines) with `GUIDANCE.history` regenerated; renderer
Fleet project section, running row, Needs you card, agent page line.

### 8.2 Duty tasks
A duty task is a normal handoff from Manta to the duty-holder with a short tracker brief (the item(s), the project's labels and the agent's duty),
so it counts in Fleet, in background spend and in the running cap. A duty Manta holds itself runs as Manta's own task. A duty task the box can't
start (cap, budget, launch refusal) stays a pending wake and is retried by the sweep; after 3 refusals the item shows `waitingOnYou` [see Q2].

### 8.3 Upgrade path
Nothing on an existing box changes until the first item is filed: store created on first use, project data filled then. Plugin tools ship with
the plugin (V2-only list). Guidance and the Dev template arrive through the normal update.

### 8.4 Measurement (for the lead's scheduled check)
Two weeks after release, read-only on the tracker store: (a) items with a `chaser` wake whose next non-chaser event came within 24 h ÷ items with a
chaser wake (target ≥ 60 %); (b) items with ≥ 1 user owner change or reopen ÷ items sorted (target < 10 %); (c) `waiting-on-you` events per project
per week (≤ 5); (d) spend of jobs with `startedFrom: "tracker"` ÷ all background spend from the usage ledger (≤ 15 %). Above a guardrail → report
to the user with the items behind it.

## 9. Libraries considered (numbers fetched 2026-12-07: deps.dev and npm downloads API, last week 2026-11-30–12-06)

| Need | Chosen | Considered | Why rejected |
|---|---|---|---|
| States and transitions | Own table of 4 states + guard checks (§7.4) | xstate 5.33.5 (2026-12-06, MIT, 9.38 M/wk, 2.3 MB unpacked per library entry of 2026-12-03, 4 days old); robot3 1.4.0 (2026-10-05, BSD-2, 2.37 M/wk) | Four fixed states with permission guards are a lookup; a statechart adds a model the store must still persist and check. robot3 fits size-wise but adds nothing the guards don't. |
| Stall deadlines, dated items | Deadline column + the existing 60 s sweep | croner 11.1.0 (2026-12-05, MIT, 17.7 M/wk; already a dependency at ^10); bullmq 6.7.13 (2026-12-06, MIT, 14.9 M/wk, needs Redis or Postgres); agenda 6.2.8 (2026-11-13, MIT, 244 k/wk, needs a database backend) | Deadlines must survive restarts and move on every event; an in-memory timer (croner) would need the same table to rebuild after restart. bullmq/agenda need a server the box doesn't run. |
| Storage | node:sqlite (built into the box's Node 24), same pattern as request tracking | JSON store + async-mutex (used by routines/delegate) | Items are queried by project, state and deadline; the JSON stores' parse-per-read cost was the 2026-12-03 main-thread problem. |
| Work links, code versions, reviews | Request tracking (ids only) | A copy inside the tracker | Duplicates evidence and drifts; the brief requires reuse. |
| Tool input validation | ajv 8.20.0 (already a dependency) | — | Already used by request tracking. |
| Fleet UI | Existing Fleet components | Any list/board library | No list screen in v1. |

Native platform notes for PR B (modern-web-guidance, searched 2026-12-07): `accessibility` (the counts and Needs you reason are text, not colour
alone; item updates announced through the page's existing status region), `dynamic-sort` (Needs you and project order changing on refresh must not
move focus), `skeleton` (no new loading layout; reuse Fleet's).

## 10. Risks and rabbit holes
1. **Wake storms and cost.** A busy project could start many sorter/chaser tasks. Mitigation: one sorter per project, one chaser per item, low
   items wake nobody, guardrail (d). Settle before build: run the dispatcher against a replay of last week's jobs in a test and count wakes.
2. **"You" rights through Manta.** If the human-origin fact is wrong, Manta could drop or merge on its own. Mitigation: rights only for a turn
   answering a positively human message; every `set` records the source message id; @reviewer treats this check as security-relevant.
3. **Agents not following the brief** (handlers not removing labels, sorters over-dropping). Mitigation: items stall and the chaser fires; dropped
   items stay readable; metric (b).

## 11. Open questions
1. **Where the one-line notes go** (duty read-back, removed agent, duty conflict, "no project"). *Not blocking.* Recommend: Manta says it at the
   start of its next reply in a led chat of that project (a one-shot line in the lead brief); if none happens within a day, only the conflict and
   "no project" cases become Needs you item-waits. No new surface.
2. **Duty tasks vs the background budget.** *Blocking for PR A.* Recommend: duty tasks count against the existing background budget like any
   background work; when the budget refuses, the wake waits and the item is untouched (no Needs you spam); Fleet's summary may say "tracker paused
   by budget".
3. **The Needs you card's action.** *Blocking for PR B (UX rule: no unapproved control).* Recommend: reuse the existing "Open conversation"
   button pattern, opening the project's most recent led chat (or a new Manta chat in that project) with nothing pre-typed; answering is done in
   chat. Needs the user's OK.
4. **Fleet status when tasks run with no item.** *Not blocking.* "Nothing Active → Quiet" would call a project Quiet while unlinked tasks run in
   it. Recommend: a running row still counts as In progress until most work carries an item; revisit after two weeks with metric data.
5. **Follow-up cap for routine runs** (FR-006). *Not blocking.* Recommend: same cap of 3 per run; the rest stays in the run's report.
6. **Label list changes in v1.** *Not blocking.* Recommend: build Manta's rename/remove at the user's words and let the Architect's change carry a
   new label; no other path.

## 12. Hand-off (for @product-designer, @dev and @reviewer)
**Goal:** a per-project work tracker that agents and the user fill, Manta routes from facts, and Fleet reflects, without a list screen.
**Must keep:** no role names in code; only the dispatcher starts tasks; permissions from the verified caller; no unapproved control (§11 Q3 waits on
the user); autonomy for merge/deploy unchanged; request tracking reused, not copied; upgrades automatic.
**Acceptance criteria:** US-1…US-9 and FR-001…FR-009, each as a test with fake models and injected I/O (no live opencode, tmux or git).
**Accepted limits:** §3.
**@product-designer draws:** the project section's counts line; the running row's item line; the Needs you "item waiting on your OK" card (one per
reason); the agent page's tracker line. Folder `docs/screens/tracker/`.
**Checks:** typecheck and test suites run on the remote VMs (`fs-run.sh` / `ronda-verify.sh`-style), never on the dev box.
