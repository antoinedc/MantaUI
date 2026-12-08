# Tracker addendum: every request is an item, and a full box queues instead of refusing — spec

Status: round 1 (after the tech-lead review `docs/superpowers/reviews/2026-12-08-tech-review-tracker-requests-and-queue.md`, all seven findings
adopted; §13 maps each to where it is addressed). For @dev (build, together with the launch-visibility task already in progress), checked by
@reviewer. No screens for @product-designer: nothing new is drawn (§8). Both product decisions were made by the user in chat on 2026-12-08; this
addendum pins them.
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
- Every request that got handed-off work has exactly one item: requests with a started task and no item, or with two items, = 0.
- Guardrails: no task started twice from one queued launch; no opening prompt sent after the user dropped the work; Needs you entries for
  queued launches ≤ 2 per week.

## 2. Appetite

**Judgement call:** one PR on top of the launch-visibility work, about 4–5 build days (one more than round 0: the admission fence, consent proof
and migration tests the review asked for). It rules out:
- any new screen, card, button or setting (the user's approved UX scope);
- queueing for work an agent starts from its own conversation, for the plain background-job tool and for routines (§3 Out);
- items for Manta's own file edits (§3 Out, decided after the review: existing data can't attribute them);
- a priority order other than first in, first out;
- Steer (a later follow-up, by the user's decision).

## 3. Scope

**In**
1. When Manta hands work to an agent or starts a background task for something the user asked for in a chat Manta leads, the request becomes one
   tracker item, already in progress, with its tasks, code versions and request linked. The user is not asked and sees no new control.
2. When a handoff is refused only because every background slot is busy, the box itself records it as a launch waiting for a slot on that item;
   the tracker's existing launch rows (the only queue) start it when a slot frees, exactly once, and its result comes back to the chat that asked
   (or that chat's verified successor). Manta tells the user in one line; no retry schedule.

**Out (later, `docs/agents/follow-ups.md`)**
- **Manta's own file edits as request work.** The review showed the request engine's answer attribution reads completed *text* parts of one
  assistant message and keeps text spans, not an edit→request association; tool-only steps can be separate messages. A turn-level edit receipt
  bound to a verified human turn is its own piece of work (one-line follow-up). Until then Manta's own edits make no item and don't close one.
- Queueing an agent's own task start, the plain background-job tool and `delegate_send`: same refusal, different callers; add once this has two
  weeks of data.
- Steer (user decision).
- A queue position shown anywhere on screen: no approved control or place for it; the Status action answers it in chat.

**Accepted limits**
- One request whose work runs in two projects → one item, in the project of its first work; later work in the other project is linked to it
  (each job keeps its own execution project) → rare; keeps "one item per request".
- Manta's own edits are not tracked (above) → a request answered only by Manta's own edits has no item; it is still visible in chat.
- Work started without a request (tracking off or untracked) gets an item of its own per handoff call → there is no request to key it on.
- First in, first out holds only among handoffs and tracker label launches waiting for a slot. A task started another way (an agent's own task,
  the background-job tool, a routine, a trial) does not wait in this order and can take a freed slot first; no finite wait is promised → those
  callers are out of scope (above).
- Existing request work from before the upgrade is not back-filled into items → new work after the upgrade only.
- A request item afterwards follows ordinary tracker rules: a task that failed and nobody continues can, after its stall deadline and two chaser
  passes, become a "stuck" question in Needs you → that is the tracker doing its job. Waiting for a slot never counts toward this (US-5).

## 4. User stories (fake models and injected I/O, never live opencode, tmux or git)

### US-1 (P1) · A request with handed-off work becomes one item, in progress
- Given the user asks in a Ronda chat Manta leads, When Manta's handoff to Dev is attached to that request, Then in the same store transaction as
  the operation an item is created in the job's execution project (Ronda): state `active`, filer the user, origin `request`, title and why from the
  request's title and objective, owner the agent handed to; the request is mapped to it (`request_item`, §6.2) and links `request` and `job` are
  written; And no sort batch becomes due, no note or question reaches the user, and it does not count toward any filing cap.
- Given the request is already mapped to an item (any state, any project), When a second handoff, a continuation or a revision of the request gets
  work, Then the work is linked to that same canonical item; a `done` item is set back to `active` (event `state-set`, actor system); And no second
  mapping or item exists.
- Given a handoff names an existing item (`item`), When the request is not yet mapped and the named item is open, active or done, Then the named
  item is adopted as the request's canonical item (mapping + `request` link, origin unchanged) and no new item is made; When the request is
  already mapped to another item, Then the work is linked to the canonical item and the named item gets the ordinary `job` link as today; no
  second mapping. A named item that is dropped or merged is not adopted (a new item is made as for no name).
- Given Manta's own turn edits files, Then no item is made or changed (§3 Out).
- Given the tracker store can't be written, When a handoff with a free slot is attached, Then the task starts exactly as today and one log line
  says the item wasn't made; the mapping and links are reconciled from the operation on the next sweep; And the handoff is never refused or
  delayed for the item.
- Given a request item, Then the sorter never receives it (no sort-due marker, and suggestions on it don't make it due); Manta acting on the user's
  words can still change it; chaser deadlines apply as to any active item, except while its only outstanding work is waiting for a slot (US-5).

### US-2 (P1) · A request item closes from durable work facts
The item's work view (§6.5) covers every job linked to it, however it was started (direct handoff, queued launch, continuation), and every launch
row of it.
- Given no linked job is running, paused, pending (launch unconfirmed) or queued, every linked job has a recorded end, each line of work (a job and
  its continuations) ends in `done`, and every linked code version is in the default branch of the repository it was made in (none counts as all),
  Then the item becomes `done`.
- Given a line of work whose latest round ended failed or stopped, Then the item stays `active` and the ordinary stall deadline applies; a later
  successful round of the SAME line resolves it, a successful parallel job of another line does not.
- Given a line of work that ended `done` with no code version, Then it counts as finished work (no-code work closes).
- Given a linked job record pruned from the job store, Then its recorded end on the item (§6.3 `work-ended`) is used; a job with neither a record
  nor a recorded end keeps the item open and is logged once.
- Given the landed check answered after the item changed (an event since it was read), Then the answer is not applied (existing `lastSeq` guard).

### US-3 (P1) · A full box queues the handoff instead of refusing it
- Given ten tasks running, When Manta hands work to Dev, Then the box commits, in ONE transaction: the handoff launch row (the only queue owner),
  its four launch ids (reusing the operation's ids where it has them), the item and mapping, and the operation moved to `queued` pointing at the
  launch row; only after that commit does the call return `status: "queued"` with the item number, the job id the task will have, its position and
  a sentence for the user; And nothing is refused, no schedule is created, and no task starts.
- Given a queued launch, When any task ends (or the 60 s sweep runs) and a slot is free, Then the admission arbiter (§7) claims the oldest eligible
  waiting row and starts it through the handoff path with the stored input and pre-minted ids, the asking chat as parent; the running card and
  result card appear in that chat as for any handoff.
- Given an operation owned by a queued launch row, Then the request reconciler never launches, resumes or re-prepares it (it skips status
  `queued` and any operation whose launch row is claimed); only the claimed row may cross admission, on the tracked and the untracked path alike.
- Given the box restarts, or the tool reply is lost, after enqueue, after delegate's reservation, or after the opening prompt was accepted but
  before the row settled, Then recovery reads the EXACT launch by its pre-minted ids and its launch evidence (§7 Recovery): confirmed work is
  adopted as started; a launch with proof it was never admitted is retried under the same ids; anything else settles as `pending` and no
  replacement ids are minted; And never two tasks. Tested for a new job and for a continuation.
- Given a queued continuation (`continueJob`), Then the launch row pre-mints the new job id, opening message id and result id, binds the existing
  child session and the exact predecessor job id; at admission the predecessor must still be the latest round of that task and finished, else the
  launch is refused (US-5); duplicate detection uses the pre-minted job id, never the shared child session id.
- Given launches A then B queued, When one slot frees, Then A starts; When a new handoff C arrives while an eligible A or B still waits, Then C is
  queued behind them even if a slot happens to be free at that instant.
- Given a queued launch whose start is refused for capacity again, Then it keeps its place (no back-off); refused for any other reason, it leaves
  the order (US-5).
- Given the tracker store can't be written when the box is full, Then the handoff is refused visibly with the existing full-box sentence and no
  `queued` reply; Given the write's outcome is unknown (a timeout), Then the box looks up the same call key before any fallback, and answers from
  what it finds.

### US-4 (P1) · The user changes their mind (drop vs admission)
- Given a queued launch, When the user says in chat they no longer want it, Then Manta drops the item (existing tracker rights for the user's
  words); in the same transaction every launch row of the item that has not been admitted is cancelled; And no task starts.
- Given the drop and the admission race (the launch is claimed and its setup is under way), Then exactly one wins at the admission fence (§7):
  if the drop wins, the opening prompt is never sent and everything the setup made (reservation, child session, worktree, window) is undone; if
  admission won first, the drop answers honestly that the task had already started, and stopping it is the existing stop action if the user asks.
  Tested with the drop on each side of the fence, during setup, and across a restart.
- Given a cancelled or superseded launch, Then neither recovery nor an ordinary retry revives it; a later explicit request to resume the work makes
  a new launch on the same item, never the cancelled one.

### US-5 (P1) · A queued launch that can't start, or waits a long time
- Given a queued launch is claimed and refused for a reason other than capacity (the agent is gone, handoffs or code changes now set to Never, the
  model is no longer approved, the project folder or repository no longer verifies, the predecessor can no longer be continued, the asking chat and
  its successors are gone, the earlier approval doesn't cover the work as it is now and the current setting can't ask, §6.6), Then the launch ends,
  the item is held with that refusal sentence (ask reason `scope`), it appears in Needs you with the existing Open conversation action, and one
  line is posted to the asking chat or its verified successor ("#14 couldn't start: <reason>"); And it is not retried.
- Given a check that can't answer right now (a store or folder that couldn't be read), Then that is not treated as a refusal: the row goes back to
  waiting with a bounded back-off (existing `release`), keeps its first-wait time, and the next eligible row is not blocked by it.
- Given an item whose oldest eligible launch has waited 2 hours for a slot, Then Needs you shows ONE informational entry for the item (§6.4) with the
  existing "stuck since" wording; it is not a hold; the launch keeps its place and still starts when a slot frees, which removes the entry; And an
  item already held for a real question shows that hold instead, never both.
- Given an item whose only outstanding work is a launch waiting for a slot, Then the chaser skips it and its stall deadline does not run while it
  waits; it never becomes "stuck" for waiting.

### US-6 (P2) · Manta's words
- Given `queued`, Then Manta tells the user in one line (e.g. "All slots are busy, so I've queued it as #14 in Ronda; it starts when one frees and
  the result comes back here") and sets no retry schedule; Given the user asks about it, Then Manta uses the Status action, which answers `queued`
  with the position for that job id.
- Given a handoff for work already queued or running that brought a different brief or a newer request revision, Then the reply says the new brief
  was not accepted (§6.1 `briefAccepted: false`) and Manta tells the user so in one line.

## 5. Requirements

- **FR-101** A request item is created or reopened at the first handed-off work attached to a request from a chat Manta leads (`agent_handoff`,
  `delegate`, `delegate_send`). Manta's own edits make none (§3 Out).
- **FR-102** One item per request across all projects and item states, enforced by schema 5's `request_item` table (primary key request id).
  Ordinary filing dedupe is unchanged. Work without a request uses an item keyed on its handoff call identity (`handoff:<call key>`), never a
  shared null key.
- **FR-103** Request items: filer the user, origin `request`, never in a sort batch, not counted in filing caps, closed by US-2.
- **FR-104** A handoff refused only by the box-wide running cap is queued by the server; the model decides nothing. Delegate's cap refusal carries
  `code: "AT_CAPACITY"` (the pinned sentence is unchanged).
- **FR-105** Handoff launches and tracker label launches waiting on capacity share one first-in-first-out order per box among ELIGIBLE rows (not
  held, not dated for later, not refused by the background budget), keyed by the time each first waited on capacity plus row order; a capacity
  refusal never backs off or moves a row back. One admission arbiter (§7) decides every participating admission, so two wakes can't admit out of
  order. Non-participating callers may still take a slot (§3).
- **FR-106** Exactly once: the dispatch row is the only owner of a queued launch. Its ids are minted (or taken over from the operation) in the
  enqueue transaction; start, recovery, dedupe and the request reconciler all name those ids; a retry happens only with proof the launch was never
  admitted, and under the same ids.
- **FR-107** Never replay a stored approval (§6.6). At admission the box re-resolves the launch as it is now (agent, effective model including an
  inherited or default one, execution folder and repository, isolation, permissions computed from the current autonomy and trust settings, plan
  mode recorded at the call, continuation predecessor, asking chat chain) and launches only if it is allowed now and, where the current setting
  needs consent, the earlier consent covers exactly this. Otherwise the existing approval card (where the current setting asks) or the US-5 path.
- **FR-108** Cancellation and admission are mutually exclusive, decided in one store transaction at the admission fence just before the opening
  prompt is sent (§7).
- **FR-109** Tracking never refuses or delays an immediate launch: an item write that fails leaves the handoff as it is today. At capacity, the
  queue write is the acknowledgement: if it fails the handoff is refused visibly (US-3).
- **FR-110** Status words are one vocabulary (§6.1) shared by the handoff reply, the Status action, the project's running list and Fleet, all read
  from the same reconciled job state; an active item never implies a running task, and a provisional (unconfirmed) job record is never shown as
  running.
- **FR-111** Results, cards and notices for a handed-off task go to the asking chat or its verified successor (the handoff `replacedBy` chain,
  resolved to its live end before the chat is called gone); never to another chat or the hidden tracker conversation. With no live chat the
  result stays on the item as an event.
- **FR-112** Upgrade is automatic: the store moves to schema 5 through its existing copy-first upgrade on first open, preserving every row and id
  (§6.2); a restore of a pre-v5 copy over newer queued work is detected and reported (§6.2). The guidance change (no retry schedules after
  `queued`) ships in `GUIDANCE.md` + `GUIDANCE.history` and the `agent_handoff` tool description through the normal update.

## 6. Contracts (pinned)

### 6.1 `agent_handoff` return and status words (additive; class 2, raw body to the AI tool)
`status` is the one field every job launch uses (launch-visibility task adopts this table as written).
```text
{ ok: true,  status: "queued",          jobId, agentName, item: Item, position: number, message: string }  // durably waiting for a slot
{ ok: true,  status: "pending",         jobId, agentName, item?: Item, uncertain: true }                  // admission under way / not confirmed; settles later
{ ok: true,  status: "started",         jobId, agentName, item?: Item }                                   // confirmed
{ ok: false, status: "already_running", jobId, error, item?: Item, briefAccepted: false }                 // a CONFIRMED live job of the same work
{ ok: false, status: "refused",         error, code?: string }                                            // nothing new accepted; sentence unchanged
Item = { id: "itm_…", number: number, project: string | null }
```
- **Same work** = same verified agent + resolved execution project + request id (no request: the call identity). The check is shared by direct
  admission and queued claims.
- **Exact retry** (same call key) returns the stored reply for that call, whatever it was.
- **Same work, different intent** (another call bringing a different brief, revision or continuation): if the existing work is queued or pending
  the reply is that existing `queued` / `pending` with `briefAccepted: false`; if it is a confirmed live job, `already_running` with
  `briefAccepted: false`. `message` / `error` says in one sentence that the new brief was not taken. Nothing new is written.
- **Status action** for a job id answers one of `queued` (with `position`, `since`), `pending`, `started`/running, or a terminal outcome:
  `done`, `failed`, `stopped`, `cancelled` (dropped before admission), `never_started` (refused at admission, with the reason). Stop, pause and
  resume answer their own outcomes (launch-visibility task); they never return launch statuses.
- `message` is the sentence for the user (no ids beyond "#14").

### 6.2 Schema 5 (request store; copy-first, one transaction)
```text
item          + origin TEXT NOT NULL DEFAULT 'filed'         -- 'filed' | 'request' | 'handoff'
request_item  (request_id TEXT PRIMARY KEY, item_id TEXT NOT NULL, mapped_at INTEGER NOT NULL, via TEXT NOT NULL)  -- via: 'created'|'adopted'
dispatch      rebuilt, every existing column, rowid and index kept (incl. the unique job_id index):
              label_id NULL, round NULL (both NOT NULL when kind='label')
              + kind TEXT NOT NULL DEFAULT 'label'           -- 'label' | 'handoff'
              + queued_at INTEGER NULL                       -- first capacity wait; FIFO key with rowid; NULL otherwise
              + admitted_at INTEGER NULL                     -- set by the admission fence (§7); a row with it set can't be cancelled
              + cancelled_at INTEGER NULL                    -- set by a drop before admission; terminal, never revived
              + launch TEXT NULL                             -- json, kind='handoff' only (below)
              + call_key TEXT NULL UNIQUE                    -- sessionID:messageID:callID of the handoff call
              + predecessor_job_id TEXT NULL                 -- continuation only; session_id is then the existing child
              UNIQUE(item_id,label_id,round) kept for kind='label'
operation     + status 'queued' allowed; + dispatch_id TEXT NULL  -- the launch row that owns it
launch  = { agent, agentVersion, title, brief, briefHash, requestRevision, project, repoRoot, model: string|null, isolation,
            continueJob: string|null, chatSessionId, operationId: string|null, planMode: boolean, consent: Consent|null }
Consent = { id, issuedAt, mode: "auto"|"tell"|"ask-approved"|"trust-bypass", covers: { agent, agentVersion, briefHash, requestRevision,
            parentChain, project, repoRoot, model, isolation, writer: boolean, grantsHash, predecessor } }   -- proof only, never applied (§6.6)
item_link     kinds unchanged; historical `request` links stay as evidence, never used to find the canonical item
```
**Migration.** Runs on first open of a v4 (or older, through the existing steps) store after the existing consistent copy is taken. Existing rows
migrate as `kind='label'`, `queued_at` NULL (schema 4 can't tell a capacity wait from a back-off, so existing rows keep their current due order
until their first observed capacity refusal sets `queued_at`). Preserved exactly: dispatch ids, state, rowid (ties), `next_at`, `attempts`,
`claimed_at`, `background`, `note`, handler and all four launch ids (job, session, message, completion message). `request_item` starts empty: no
back-fill (§3). A failed copy or a failed rebuild leaves the v4 store untouched and the box on v4 (logged); integrity check after rebuild and
after reopen. Tests: populated v4 with waiting, claimed, launched and ended rows; a direct upgrade from schema 2 and 3; failed copy; failed
rebuild; reopen.

**Restore detection.** Old binaries already refuse a higher schema; going back is a forward fix, not a rollback. The first v5 open writes
`~/.manta/requests/schema5.json` `{ firstOpenedAt }` and, after each commit that adds, admits or ends a handoff row, the ids of handoff rows
not yet admitted. A v5 box that opens a store below v5 while that file exists re-runs the migration and reports the handoff rows the file lists
that the store lacks: one log line per row and one tracker note for Manta ("N queued launches were lost when the store was restored: …") through
the existing notes channel; nothing is re-created. The recovery note in `src/server/requests/README.md` says: export the queued rows before
restoring a pre-v5 copy.

### 6.3 Events
No new kinds except `work-ended`. Queueing writes `commented` ("waiting for a free slot"); admission writes `work-started`; a refusal at start
writes `held`; a cancellation writes `commented` ("the queued launch was cancelled"); reopening writes `state-set`. `work-ended
{ jobId, predecessorJobId, status, codeVersions }` is written for EVERY job linked to a request item when it ends (from the job-end path for all
jobs, not only tracker-stamped ones), idempotent per job id. `work-started` and `work-ended` reset the deadline as today; waiting does not.

### 6.4 Fleet and Needs you (existing wire)
A queued launch counts its item in `FleetProject.items.active`; the summary writer's item facts may say "waiting for a free slot". Running rows,
the project's running list and Fleet's Running count only confirmed jobs (FR-110). `NeedsYou.itemWaits` gets at most ONE entry per item whose
oldest eligible launch has waited ≥ 2 h for a slot: `reason: "stuck"`, `since: queued_at` of that launch, empty `text` (the screen words it),
keyed by item id; not stored as a hold; left out when the item is held (the hold shows); gone on start, cancel or refusal of that launch.

### 6.5 The item's work view (server, read model)
`workOf(itemId)` → every linked job (job links + launch rows) with its state from the reconciled job store, or its `work-ended` event when the
record is gone; grouped into lines of work by `predecessorJobId`; plus each code version with the repository it was made in. US-2's close rule
reads only this. The Status action and Fleet use the same reconciled job state.

### 6.6 Consent proof (never a reusable grant)
- A consent is issued by the server only when the existing handoff path decided the launch was allowed (auto, tell, an approved card, or trust
  bypass) and is stored on the launch row as proof of what was allowed, never as rules to apply.
- At admission the box recomputes the permission set from the current settings; the stored ruleset is never sent.
- The launch may proceed when the current setting allows it without asking, or when it asks and the stored consent's `covers` equals the launch as
  re-resolved now (same agent version, brief hash, request revision, parent chain, project and repository, effective model, isolation, grants,
  predecessor) and the consent mode is still acceptable under the current setting.
- It may never proceed when: the setting is now Never; the consent was read-only and the launch now writes; anything in `covers` changed; or the
  consent came from auto/tell/trust-bypass and the setting now asks. Then: if the current setting asks, the existing approval card is raised in the
  asking chat (the tracker launch's existing `approvalSessionID` path) and the row stays claimed for its answer; a decline or Never goes to US-5.
- The verified call and plan mode recorded at queue time are evidence; the old call does not have to be running, and plan mode at the call stays
  binding (a plan-mode call never becomes a writer).

## 7. Technical approach (high level)
- **Queue owner.** The tracker's dispatch row (kind `handoff`) is the only queue. `launchHandoff` turns an `AT_CAPACITY` result, or an arbiter
  answer of "eligible rows are waiting", into one enqueue transaction (US-3); the request journal's operation goes to `queued` with `dispatch_id`
  and the reconciler skips it. When the row is admitted the operation follows the existing transitions (`launching` → `started`/`unknown`); a
  cancelled or refused row moves it to `never_started` with the reason.
- **Admission arbiter.** One in-process lock that every participating admission goes through (tracker label rows, handoff rows, and a direct
  handoff's "may I take a slot now?"). It lists eligible capacity-waiting rows by `queued_at, rowid` (index on the eligible head, not a full scan),
  claims the head with the existing `claimRow`, and stops at the first true cap refusal. Woken by slot release and the 60 s sweep; it never wakes a
  model or reads chat context.
- **Admission fence.** After the launch's asynchronous setup and immediately before the opening prompt is sent, one store transaction checks the
  row is still claimed by this job id, not cancelled, and its item still wanted, then sets `admitted_at`. The drop transaction sets `cancelled_at`
  only where `admitted_at` is NULL. Whichever commits first wins; a launch that loses undoes its reservation, child session, worktree and window.
  This replaces relying on delegate's earlier still-wanted check alone.
- **Recovery** (boot + sweep) for claimed rows: read the job store by the exact job id AND the launch evidence. A provisional reservation is not
  proof of a start. `admitted_at` set with an accepted opening prompt → adopt as started. No reservation, no child session and no `admitted_at`
  → proven not admitted → back to waiting under the same ids. Anything else → `pending`, settled by the launch-visibility settle logic; no new ids
  are ever minted.
- **Result routing:** the stored `chatSessionId` is resolved through the handoff `replacedBy` chain at delivery time (FR-111).
- **Lead brief and `GUIDANCE.md`:** on `queued`, say it in one line; never schedule a retry for a full box; on `briefAccepted: false`, say the
  new brief wasn't taken.

## 8. Libraries considered and design
No new component: the queue is the tracker's existing launch rows; no library row. No screens to draw: chat uses the existing tool row and task
cards, Fleet the existing counts and summary, Needs you the existing "stuck" entry and Open conversation action.

## 9. Measurement (two weeks, read-only on `~/.manta/requests/state.sqlite` and the server log)
(a) `[delegate]` cap refusals of `agent_handoff` with no `dispatch` row of kind `handoff` for the same call key → expect 0;
(b) schedules created in led chats within 5 min of a handoff → expect 0;
(c) requests with a started operation and no `request_item` row, or with `request` links to two items created after the upgrade → expect 0;
(d) handoff rows with two jobs, or a job started after `cancelled_at` → expect 0; items with a ≥ 2 h slot wait per week → ≤ 2, else report;
(e) capacity refusals and failed queue writes counted separately; a refusal is never counted as accepted work.

## 10. Risks
1. **Starting work with no live call.** Mitigated by §6.6 (proof, not grant; recomputed permissions), the admission fence and the re-checks of
   FR-107; @reviewer treats the start path as security-relevant.
2. **Two owners for one launch** (queue vs request reconciler vs recovery). Mitigated by FR-106 (one owner, ids fixed at enqueue, retry only
   with proof) and the crash-point tests of US-3.
3. **Slot starvation.** Other callers can take freed slots; the two-hour notice tells the user, nothing is promised (§3).
4. **Item noise in Fleet counts.** Every request with handed-off work now counts as in progress; intended.

## 11. Open questions (none blocking)
1. **Wait before Needs you: 2 hours.** Recommendation: keep; revisit with (d).
2. **Queue the other launch callers** and **Manta's own edits as request work**: recommendation: follow-ups after two weeks of data.
3. **Status spelling.** Recommendation: the launch-visibility task adopts §6.1 as written (it has no status field on main yet).

## 12. Hand-off (for @dev and @reviewer)
**Goal:** every request Manta hands off is one in-progress tracker item; a handoff refused by a full box is queued by the server and started
exactly once, first in first out among eligible waiters, with its result in the asking chat.
**Must keep:** no new control or screen; the model decides nothing about filing or queueing; tracking never refuses or delays an immediate
launch; one owner and one launch per queued row; no stored approval applied; drop and admission mutually exclusive; no workflow vocabulary;
upgrades automatic; Steer and Manta's own edits out.
**Acceptance criteria:** US-1…US-6 and FR-101…FR-112, each a test with fake models, injected I/O, injected races and crash points, and migration
fixtures (never a live box).
**Accepted limits:** §3.
**Checks:** typecheck and test suites run on the remote VMs (`fs-run.sh`), never on the dev box.

## 13. Tech review round 1 — how each finding is addressed
| # | Finding | Decision | Where |
|---|---|---|---|
| 1 | One durable owner for enqueue, retry and uncertain launch | **Addressed.** The dispatch row is the only queue owner; ids and ownership committed before `queued`; reconciler skips queue-owned operations; retry only with proof of non-admission under the same ids; continuations pre-mint and bind the exact predecessor | US-3, FR-106, §6.2, §7 Queue owner / Recovery |
| 2 | Store proof of approval, not a reusable grant | **Addressed.** No stored approval replayed; permissions recomputed at admission; consent covers one immutable launch; changed or insufficient → existing approval card or US-5 | FR-107, §6.6, US-5 |
| 3 | Define the drop/admission winner | **Addressed.** One fence transaction before the opening prompt; drop wins → nothing sent, setup undone; admission won → said honestly, existing stop; no revival | US-4, FR-108, §7 Admission fence |
| 4 | One duplicate/status contract and one read model | **Addressed.** Status table with `queued`/`pending`/`started`/`already_running`/`refused` and terminal outcomes; `briefAccepted: false`; shared reconciled read; provisional records never running; results only to the asking chat or its verified successor | §6.1, FR-110, FR-111, §6.4, US-6 |
| 5 | Pin identity and prove schema 5 migration | **Addressed.** `request_item` (one item per request, all projects and states); named-item adoption rule; no back-fill; preserved rows and ids listed with tests; restore of a pre-v5 copy detected and reported | US-1, FR-102, §6.2 |
| 6 | Edit evidence and closing from durable facts | **Addressed by decision:** Manta's own edits are out of v1 (follow-up); closing uses a work view over all linked jobs with recorded ends, lines of work, per-repository code versions | §3, US-2, §6.3, §6.5 |
| 7 | FIFO among eligible waiters; two-hour entry must not hold | **Addressed.** One arbiter, FIFO among eligible rows; capacity waits excluded from the chaser; one informational entry per item, never a hold; other launch paths can still take slots | FR-105, US-5, §6.4, §7 Admission arbiter, §3 |
