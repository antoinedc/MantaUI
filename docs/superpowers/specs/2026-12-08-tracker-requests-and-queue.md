# Tracker addendum: every request is an item, and a full box queues instead of refusing — spec

Status: round 0, for @dev (build, together with the launch-visibility task already in progress), checked by @reviewer. No screens for
@product-designer: nothing new is drawn (§8). Both product decisions were made by the user in chat on 2026-12-08; this addendum pins them.
Builds on: work-item tracker v1 (`2026-12-07-work-item-tracker.md`, shipped as PR1 + PR2), request tracking without a workflow
(`2026-12-05-request-tracking-without-workflow.md`), dispatch retries (`2026-12-05-dispatch-retries.md`; its "Not covered: there is no queue"
paragraph is what this addendum replaces), and the in-progress launch-visibility task (unconfirmed launches settle, same-work dedupe, the
"running in this project" list, Fleet reconciling stale "running", a clear status for every job action and a Status action).

The tracker spec's no-hard-coded-workflow rule holds unchanged: nothing here reads an agent's name, a label name or a step order, and
`noWorkflowVocabulary.test.mjs` keeps scanning the tracker code.

## 1. Problem

**Story 1.** The user asks Manta in the Ronda chat to change a sign-up message. Manta hands it to Dev. The tracker shows Ronda's backlog (things
agents filed) but not this: work the user asked for lives only in Fleet's running rows and the chat. "What's in progress in Ronda?" has two
answers depending on where you look, and the launch-visibility list being built ("running in this project") and the tracker disagree.

**Story 2.** All ten background slots are busy. The user asks for a change; the handoff is refused with "too many background jobs running". Manta
sets a 10-minute retry schedule in the chat, or the user waits and asks again. The work exists only as a chat promise; a missed retry loses it.

**Who has it.** The user running several projects with a team of agents on one box (ten-slot cap).

**How we'll know it worked** (measure for two weeks after release; the lead turns §9 into a scheduled check):
- Every handoff refused because the box was full is queued: refused-for-capacity handoffs that were not queued = 0.
- Retry schedules created by Manta after a full box: 0 (baseline: the lead sets one every time today).
- Every request that got work has exactly one item: requests with a started task and no item, or with two items, = 0.
- Guardrail: no task started twice from one queued launch; Needs you entries for queued launches ≤ 2 per week.

## 2. Appetite

**Judgement call:** one PR on top of the launch-visibility work, about 3–4 build days. It rules out:
- any new screen, card, button or setting (the user's approved UX scope);
- queueing for work an agent starts from its own conversation, for the plain background-job tool and for routines (§3 Out);
- a priority order other than first in, first out;
- Steer (a later follow-up, by the user's decision).

## 3. Scope

**In**
1. When Manta starts work on something the user asked for in a chat Manta leads (by handing it to an agent, by starting a background task, or by
   changing files itself), the request becomes one tracker item in the project, already in progress, with its tasks, code versions and request
   linked. The user is not asked and sees no new control.
2. When a handoff is refused only because every background slot is busy, the box itself records it on that item as a launch waiting for a slot;
   the tracker's existing launch queue starts it when a slot frees, exactly once, and its result comes back to the chat that asked. Manta tells
   the user in one line; no retry schedule.

**Out (later, `docs/agents/follow-ups.md`)**
- Queueing an agent's own task start, the plain background-job tool and `delegate_send`: same refusal, different callers; add once this has two
  weeks of data (one-line follow-up).
- Steer (user decision).
- A queue position shown anywhere on screen: no approved control or place for it; the Status action answers it in chat.

**Accepted limits**
- One request whose work runs in two projects → one item, in the project of its first work; later work in the other project is linked to it →
  rare; keeps "one item per request".
- Manta's own work is seen only through file edits (edit, write and patch tools) in a project folder; work done only through shell commands, or in a
  chat with no project, makes no item → the box can't judge a shell command; such work is rare and still visible in chat.
- Work started without a request (tracking off or untracked) gets an item of its own per handoff → there is no request to key it on.
- Only handoffs queue in FIFO order; a task started another way can take a freed slot first → those callers are out of scope (above).
- A request item afterwards follows ordinary tracker rules: a task that failed and nobody continues can, after its stall deadline and two chaser
  passes, become a "stuck" question in Needs you → that is the tracker doing its job, not a new kind of question.

## 4. User stories (fake models and injected I/O, never live opencode, tmux or git)

### US-1 (P1) · A request with work becomes one item, in progress
- Given the user asks in a Ronda chat Manta leads, When Manta's handoff to Dev is attached to that request, Then in the same store transaction as
  the operation an item is created in Ronda: state `active`, filer the user, origin `request`, title and why from the request's title and
  objective, owner the agent handed to, links `request` and `job`; And no sort batch becomes due, no note or question reaches the user, and it does
  not count toward any filing cap.
- Given that request already has an item (any state), When a second handoff, a `continueJob` round or a revision of the request gets work, Then the
  work is linked to the same item; a `done` item is set back to `active` (event `state-set`, actor system); And no second item exists.
- Given Manta's own turn answering that request completes an edit, write or patch tool call on a file inside a registered project folder, Then the
  same item rule applies with owner `manta`; And a turn that only read files or ran shell commands makes no item.
- Given a handoff that names an existing item (`item`), Then it is linked to that item as today and no request item is created for it.
- Given the tracker store can't be written, When a handoff is attached, Then the task starts exactly as today and one log line says the item
  wasn't made; And the handoff is never refused or delayed for the item.
- Given a request item, Then the sorter never receives it (no sort-due marker, and suggestions on it don't make it due); Manta acting on the user's
  words can still change it; chaser deadlines apply as to any active item.

### US-2 (P1) · A request item closes from facts
- Given every linked task has ended, none is running or queued, the last one ended `done`, and every linked code version is in the project's
  default branch (none counts as all), Then the item becomes `done` (existing shipped sweep, extended to request items).
- Given the last linked task ended failed or stopped, Then the item stays `active` and the ordinary stall deadline applies.
- Given only Manta's own work is linked, When the answering turn ends with nothing running or queued, Then the item becomes `done`.

### US-3 (P1) · A full box queues the handoff instead of refusing it
- Given ten tasks running, When Manta hands work to Dev, Then the call returns `status: "queued"` with the item number, the job id the task will
  have, its position and a sentence for the user; a queued-launch row is written in the same transaction as (or onto) the request item; And
  nothing is refused, no schedule is created, and no task starts.
- Given a queued launch, When any task ends (or the 60 s sweep runs) and a slot is free, Then the dispatcher starts the oldest waiting launch with
  the stored agent, brief, title, project, model and `continueJob`, the pre-minted ids, and the asking chat as parent; the request's operation is
  reopened by the existing compare-and-swap; the task's running card and result card appear in that chat as for any handoff.
- Given the box restarts while a launch is queued or being claimed, Then it is started once or found already started by its pre-minted job id;
  And never twice.
- Given launches A then B queued, When one slot frees, Then A starts; When a new handoff C arrives while A or B still waits, Then C is queued
  behind them even if a slot happens to be free at that instant.
- Given a queued launch whose start is refused for capacity again, Then it keeps its place (no back-off); refused for any other reason, it leaves
  the order (US-5).
- Given a writer handoff with permissions on, When the user approved the card and the launch was then refused for capacity, Then the approved
  permissions are stored with the queued launch and the user is not asked again when it starts.
- Given the same agent, project and request already queued (or running), When Manta hands it off again, Then the existing launch is returned
  (`queued`, or `already_running` from the launch-visibility work) and nothing new is written.
- Given the tracker store can't be written when the box is full, Then the handoff is refused exactly as today (the existing full-box sentence).

### US-4 (P1) · The user changes their mind
- Given a queued launch, When the user says in chat they no longer want it, Then Manta drops the item (existing tracker rights for the user's
  words); its waiting launch ends; And nothing starts. If the drop lands while the launch is being admitted, the existing "still wanted" check
  ends it before any task exists.

### US-5 (P1) · A queued launch that can't start, or waits too long
- Given a queued launch, When it is started and refused for a reason other than capacity (the agent is gone, handoffs or code changes now set to
  Never, the model is no longer approved, the project folder no longer verifies, the `continueJob` task can no longer be continued, the chat is
  gone), Then the launch ends, the item is held with that refusal sentence (ask reason `scope`), it appears in Needs you with the existing Open
  conversation action, and one line is posted to the asking chat ("#14 couldn't start: <reason>"); And it is not retried.
- Given a launch has waited 2 hours, Then Needs you shows one entry for it with the existing "stuck since" wording; the launch keeps its place and
  still starts when a slot frees, which removes the entry; And nothing is held or dropped by this.

### US-6 (P2) · Manta's words
- Given `queued`, Then Manta tells the user in one line (e.g. "All slots are busy, so I've queued it as #14 in Ronda; it starts when one frees and
  the result comes back here") and sets no retry schedule; Given the user asks about it, Then Manta uses the Status action, which answers `queued`
  with the position for that job id.

## 5. Requirements

- **FR-101** A request item is created or reopened at the first work attached to a request from a chat Manta leads (`agent_handoff`, `delegate`,
  `delegate_send`) or at the first completed file-changing tool call of Manta's own turn attributed to the request, in a registered project.
- **FR-102** One item per request, enforced by the store: dedupe key `request:<requestId>`; work without a request uses `handoff:<call key>`.
- **FR-103** Request items: filer the user, origin `request`, never in a sort batch, not counted in filing caps, closed by US-2.
- **FR-104** A handoff refused only by the box-wide running cap is queued by the server; the model decides nothing. Delegate's cap refusal carries
  `code: "AT_CAPACITY"` (the pinned sentence is unchanged).
- **FR-105** Queued launches and tracker label launches waiting on capacity share one first-in-first-out order per box, by the time they first
  waited; a capacity refusal never backs off or moves a row back. While any capacity-waiting row exists, a new handoff queues behind it.
- **FR-106** Exactly once: a queued launch's job, session and message ids are minted when it is queued; start, recovery and the dedupe check all
  name that job id (the existing dispatcher rules).
- **FR-107** At start the box re-checks what can change without a live call (agent exists, autonomy, model approval, project folder,
  `continueJob`, the still-wanted check); it does not re-check the caller binding, led-chat and plan-mode checks made when it was queued.
- **FR-108** Tracking never refuses or delays a launch: an item or queue write that fails leaves the handoff as it is today.
- **FR-109** Upgrade is automatic: the store moves to schema 5 through its existing copy-first upgrade on first open; the guidance change (no retry
  schedules after `queued`) ships in `GUIDANCE.md` + `GUIDANCE.history` and the `agent_handoff` tool description through the normal update.

## 6. Contracts (pinned)

### 6.1 `agent_handoff` return (additive; class 2, raw body to the AI tool)
`status` is the one field every job action uses (launch-visibility task); this addendum adds `queued` and `item`.
```text
{ ok: true,  status: "started",         jobId, agentName, item?: Item }
{ ok: true,  status: "pending",         jobId, agentName, item?: Item, uncertain: true }   // launch not confirmed yet; settles later
{ ok: true,  status: "queued",          jobId, agentName, item: Item, position: number, message: string }
{ ok: false, status: "already_running", jobId, error, item?: Item }                         // same agent, project and request already going or queued
{ ok: false, status: "refused",         error, code?: string }                              // every other refusal, sentence unchanged
Item = { id: "itm_…", number: number, project: string | null }
```
`jobId` on `queued` is the id the task will have; the Status action answers `{ status: "queued", position, since }` for it until it starts.
`message` is the sentence for the user (no ids beyond "#14").

### 6.2 Schema 5 (request store; copy-first, one transaction)
```text
item       + origin TEXT NOT NULL DEFAULT 'filed'          -- 'filed' | 'request' | 'handoff'
dispatch   rebuilt: label_id NULL, round NULL (both NOT NULL when kind='label'),
           + kind TEXT NOT NULL DEFAULT 'label'            -- 'label' | 'handoff'
           + queued_at INTEGER NULL                        -- first time it waited on capacity; FIFO key; NULL otherwise
           + launch TEXT NULL                              -- json, kind='handoff' only (below)
           + call_key TEXT NULL UNIQUE                     -- sessionID:messageID:callID of the handoff call
           UNIQUE(item_id,label_id,round) kept for kind='label'
launch = { agent, title, brief, project: string|null, model: string|null, continueJob: string|null,
           chatSessionId, operationId: string|null, writer: boolean, permission: object|null }   -- permission: the approved ruleset, if asked
item_link  kinds unchanged ('request', 'job', …); a request item always has its 'request' link
```
Existing rows migrate as `kind='label'`, `queued_at` NULL. `handler` holds the agent slug for handoff rows.

### 6.3 Events
No new kinds. Queueing writes `commented` ("waiting for a free slot"); the start writes `work-started`; a refusal at start writes `held`; reopening
writes `state-set`. `work-started` resets the deadline as today; waiting does not.

### 6.4 Fleet and Needs you (existing wire)
A queued launch counts its item in `FleetProject.items.active`; the summary writer's item facts may say "waiting for a free slot"; running rows
appear only once started. `NeedsYou.itemWaits` gets one entry per launch waiting ≥ 2 h: `reason: "stuck"`, `since: queued_at`, empty `text` (the
screen words it); not stored as a hold.

## 7. Technical approach (high level)
- Request item: in `delivery.dispatch` where the operation is attached (same store file, same transaction); Manta's own edits through the
  existing answer attribution of assistant messages to requests (its tool-call ids are already captured). [NEEDS CLARIFICATION: @dev to confirm the
  answer attribution covers the turn holding the tool call; if not, Manta's-own-work items come in a follow-up and handoffs ship alone.]
- Queue: `launchHandoff` turns an `AT_CAPACITY` result (or a non-empty capacity queue) into a handoff dispatch row; the dispatcher's claim,
  still-wanted admit hook, `started`, `release` and `recover` take both kinds; a handoff row launches through the handoff path with the stored input,
  pre-minted ids and stored permissions, the chat as parent and the normal result delivery (not the hidden tracker conversation).
- Lead brief and `GUIDANCE.md`: on `queued`, say it in one line; never schedule a retry for a full box.

## 8. Libraries considered and design
No new component: the queue is the tracker's existing launch rows; no library row. No screens to draw: chat uses the existing tool row and task
cards, Fleet the existing counts and summary, Needs you the existing "stuck" entry and Open conversation action.

## 9. Measurement (two weeks, read-only on `~/.manta/requests/state.sqlite` and the server log)
(a) `[delegate]` cap refusals of `agent_handoff` with no `dispatch` row of kind `handoff` for the same call key → expect 0;
(b) schedules created in led chats within 5 min of a handoff → expect 0;
(c) requests with a started operation and no `item_link` of kind `request`, or with two → expect 0;
(d) handoff rows that reached `launched` twice or two jobs per row → expect 0; rows waiting > 2 h per week → ≤ 2, else report.

## 10. Risks
1. **Starting work with no live call.** A queued launch starts later from the server alone. Mitigated by FR-107 (re-check everything that can
   change), the stored approval only for that one task, and the still-wanted check; @reviewer treats the start path as security-relevant.
2. **Two items for one request** through a race between a handoff and Manta's own edit. The store's unique dedupe key makes the second write a link.
3. **Item noise in Fleet counts.** Every request with work now counts as in progress; intended, and it is what makes the "running in this project"
   list and the tracker agree.

## 11. Open questions (none blocking)
1. **Wait before Needs you: 2 hours, non-blocking.** Recommendation: 2 h (half a default task ceiling); revisit with (d).
2. **Queue the other launch callers** (an agent's own task, the background-job tool): recommendation: follow-up after two weeks of data.
3. **Status spelling.** `already_running` / `pending` must match what the launch-visibility task returns; recommendation: that task adopts §6.1
   as written (it has no status field on main yet).

## 12. Hand-off (for @dev and @reviewer)
**Goal:** every request Manta works on is one in-progress tracker item; a handoff refused by a full box is queued by the server and started
exactly once, first in first out, with its result in the asking chat.
**Must keep:** no new control or screen; the model decides nothing about filing or queueing; tracking never refuses or delays a launch; one launch
per queued row; no workflow vocabulary; upgrades automatic; Steer out.
**Acceptance criteria:** US-1…US-6 and FR-101…FR-109, each a test with fake models and injected I/O.
**Accepted limits:** §3.
**Checks:** typecheck and test suites run on the remote VMs (`fs-run.sh`), never on the dev box.
