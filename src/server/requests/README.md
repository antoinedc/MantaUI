# Request tracking — plain facts, no built-in workflow

Tracking records what happened and nothing about what should happen next. Spec:
`docs/superpowers/specs/2026-12-05-request-tracking-without-workflow.md` (over the pilot contract
`2026-12-03-request-centric-fleet-pilot.md`). The user's own agents and instructions decide the process; tracking has no review concept,
verdicts, roles, phases or required follow-ups, and **no code path here may read an agent's name, a role or a fixed list of report words**
(`delivery.test.mjs`, `liveBinding.test.mjs` B4 and `noWorkflowVocabulary.test.mjs` hold that).

The facts (schema 3, `store.mjs`):

| Fact | Recorded when |
|---|---|
| request, revisions, answers and files | classification of human messages (unchanged) |
| work | a launch attaches to a request: which agent, started / finished / failed / couldn't confirm it started |
| code version | work ends and its checkout holds a commit it did not start with. A job that ended on the commit it began on (a plan, a read, a report) records none |
| ended with uncommitted changes | work ends with uncommitted changes or a moved HEAD but no new commit; blocks nothing |
| report | an agent calls `request_report`: free text, an optional label in its own words, optionally the code version and earlier reports it is about |
| `legacy` | records an older version wrote (build, deployment, check plan, verification): kept read-only |

**A code version is a pinned commit, not a copy of the files** (`snapshots.mjs`). Recording one adds a ref `refs/manta/snapshots/<hash>` in the
source repository, so the commit outlives the job's worktree and branch; nothing is copied. Work that starts from a code version gets a
temporary worktree under `<snapshots root>/checkouts/` (`prepare`), removed when that job ends or its launch never started (`maintain`, run at
boot and with the reconcile poller). The ended job's chat stays usable, so before its checkout is removed the session is moved to the folder the
job started from and the removal waits until the session reports it is there; if that fails the checkout stays and the next pass retries. A launch
that names a code version that is no longer available is refused with the reason; it is never started untracked.
Older snapshot directories (receipts that name a `directory` and have no `ref`) are left in place: nothing at boot, in retention or in `maintain` moves,
pins, removes or edits one, and their receipts keep validating and preparing from the directory as before. A pin is dropped 90 days after the work that made it ended, once no
operation of its request is still going and the request is known (an operation still waiting to bind counts as going for every request); a
repository that can't be opened keeps its pins untouched; the receipt is marked `pruned` only after the ref is confirmed gone. The decision and
the mark that stops new launches from using the pin are one synchronous step, so a launch is either reserved first (the pin stays) or refused.

`request_report` (`delivery.report`, `POST /api/requests/report`, class 2) works for tracked work about its own request and for Manta's lead
(any tracked conversation it leads) naming a request by id. It stores the words and label as given and two facts the box computes at that
moment for tracked work: it began on the named code version, and its checkout is still what it began as. No verdict, finding list, resolved
state, author/reporter comparison or next step. The retired `request_observe` route answers `invalid_input` for one release.

Reads: `RequestRow.work` = `{running[{attemptId,agent,startedAt}], finishedCount, latestCodeVersion, latestReport, unknownStart}`;
`RequestRow.delivery` is always `null`; `requests:evidence` pages the journal (work and the kinds above); `request_context.eligible` =
`{codeVersions, attempts, reports, evidence}`; capabilities `features = {answers, delivery:false, work}`.
Completion notification is not tracking's: the model notifies through Manta's normal notification tool.

Schema 3 migration (`schema3.mjs`, automatic on first open, one transaction, idempotent): a one-time safety copy
`state.sqlite.pre-v3-<date>` is made first (a consistent `VACUUM INTO`; it needs the store's size + 64 MiB free). If it can't be made nothing is
rewritten and tracking reports `tracking_unavailable` (Fleet: "Couldn't load requests. Try again"; chat is unaffected). A step that fails
rolls back and is tried again on the next open: that try reuses the existing copy of the same step (same tag, any day) when it holds the store's
current schema and `meta.revision`, so a migration that keeps failing never adds a second full copy (and needs no free space for one). The copy (and the later
`pre-v<N>` ones) is deleted by `../migrationCopyGc.mjs` once the date in its name is over 60 days old (at start, then daily; logged, no setting). Then: `revision` →
`code-version`; `review` → `report` (its verdict word is only the label, the resolved findings become `refersTo`); `finding` → `report`
labelled "finding"; `terminal` → `work-ended`; the "no code version" milestone → `ended-uncommitted`; build / deployment / check-plan /
verification / other milestones → `legacy` with the original record; derived delivery phases dropped; the notification outbox and policy rows stay as read-only history.
Evidence ids are kept in place. No row is lost; only the fixed labels go.

This directory implements request persistence and the live bookkeeping backend. The box advertises `answers:true` when its store is available.

## Runtime and integration ownership

`index.mjs` creates one engine, installs it at the real OpenCode prompt
chokepoint, passes it to the existing RPC map, observes canonical events before
the mapped event pump, and repairs on OpenCode reconnect and a bounded 60 s
sweep. Handoff's verified successor callback extends the enrollment chain.
`opencode:prompt` reserves a stable message ID before ordinary admission;
positive origin and acceptance are distinct from canonical delivery.
Attribution never blocks a subsequent ordinary send or launches a job.

## Tracking never blocks a launch

`agent_handoff`, `agent_start_task`, `delegate` and `delegate_send` go through
`delivery.dispatch`, which is **never** a gate: no source span is needed, nothing
is refused or parked for tracking, and a launch never waits for classification
(spec §4.4). `store.attachTarget` picks the request, first match wins: the
caller's valid source (its latest revision if it moved on) → the named request →
(when a `project` is named) the ask of the message the launching turn answers, if
that message is classified with exactly one non-follow-up intent (an unresolved
uncertain span counts), which the named project then labels unless it already has an
explicit label → the most recent ask about the named `project` → the most recent ask → an
**implicit request** from the latest delivered human message (reused for later
launches from it; classification's first `new` ask for that message adopts it,
same ID; one later read as a revision or follow-up stays a separate entry) →
**untracked**. Untracked means the work starts with its tracking fields
dropped; the reason goes to the log (`[requests] <tool> launched untracked`),
onto the job record (`requestUntracked.reason`) and into the reply
(`tracking.state: "untracked"`). There is no stage: a launch is work attached
to a request, nothing more. A reservation or tracked preparation that
fails before the launch boundary also falls back to untracked; an unconfirmed
launch past it stays `START_UNKNOWN` and is never relaunched.

Still refused, because none of it is tracking: the launch path's own
permission/ownership checks (incl. `continueJob`), resuming an unknown, foreign
or changed-intent `resumeOperationId`, and a different input under a replayed call key.
An identical replay returns the first result.

`resumeOperationId` retries an operation of the same conversation and runs its
**stored** input (a reworded brief or title is ignored; a different agent, project,
model or tool is refused). A launch that provably never started (refused before the
launch boundary, e.g. a full box) is reopened under the same operation and attempt (with a fresh job, session and
message id: a launch the box released keeps its record, session and worktree under
the old ones) by one compare-and-swap and runs again, tracked, or untracked if tracking is off or can't
carry it; anything started or unconfirmed is never relaunched. Spec:
`docs/superpowers/specs/2026-12-05-dispatch-retries.md`.

Classification failures are logged and retried after 5 s, 30 s, 2 min, 5 min,
given up after five attempts (an ask becomes "no request"; an answer
check is skipped), and never hold up later messages. A model call has 60 s. Offsets that don't match their quote are
recomputed from the verbatim quote (`locateQuotes`); a quote that isn't in the source is still refused. Each "attribution failed"
log line ends with the question's size, the model, its seconds and `quote not in the text` when that is why. From
the third attempt an ask is offered only the 5 most recently active requests, so a
slow writer can still read it. Once per server start, unfinished extractions with
more than two attempts used go back to two. A retry with no accepted
output asks a freshly built question, so an older ask never revises a request a
newer one has revised. A failed message holds back only the answers that finished
after it, until it is read or given up: an answer's saved list is fixed for good.

A conversation's size never stops tracking. A message or answer of time T is offered
the 20 most recently updated requests whose current source message is not newer than T
(never a later one) and the 20 open clarifications asked most recently by T; a saved
answer list is reused as stored. Only the last 50 delivered human messages are read,
and an answer never asked about that finished before them is left alone. Over 64 KB the
least recently active requests are dropped, then the oldest clarifications; a message
or answer too large on its own is given up at once and logged. A pass lets other
work on the server run between two answers.

The same per-message
intent call labels each `new`/`revise` ask with one known project or none
(`request_label`, per request, independent of the conversation's project; an
explicit handoff project wins and inference never overwrites it; unknown slugs
are dropped). The label is never a gate. Answer attribution never uses the
newest or only request as identity.

`engine.mjs` owns automatic tracking scope, chronological intake/extraction, completed and
unfinished source snapshots, answer bundles and receipt association.
`routes.mjs` owns authenticated `requests:*` RPC validation and model-only
context/observation routing; the existing box auth gate is unchanged.
`src/shared/requests.ts` and optional methods in `src/shared/api.ts` define
the shared client read contracts. Client transport/rendering is separate.

All model input/output is AJV-validated and bounded. Model packets use the
configured cheap writer and existing provider signing, not project-summary
refresh or a delegate. A successful answer freezes its candidate context;
receipt ordering and source/input hashes are stable across reopens. Original
producer identity is retained. Canonical assistant tool-call IDs plus a
verified consumed-human segment, not a mapper parent ID or latest filename,
make an ordinary receipt eligible for attribution. Unfinished assistant IDs
are explicitly reread after the chronological scan has passed them.

## Automatic tracking (no enrollment call)

Nothing enrolls a conversation. The first positively human message of an
ordinary led conversation calls `engine.track(sessionId)` from `beforePrompt`
(the real prompt chokepoint). `scope.mjs` `createScopeResolver` decides the
scope on the box: `agents.conversationKind` must say `human` (Manta's lead chats,
and an agent's own conversation; live jobs, routine runs in
flight, subagents and other internal sessions are `machine` and stay untracked), then the session's own folder from
OpenCode goes through the project registry (`identify`) to one slug — a folder
outside any repository is the registry's `box` pseudo-project, which holds
personal chats. No client input decides scope. An unreadable fact throws a safe
`tracking_unavailable`: the send still succeeds and the conversation read reports
tracking `error`. The ask is recovered, not dropped: `beforePrompt` first writes a
durable `request_scope_pending` marker (the earliest boundary per conversation),
and `reconnect()` (boot, OpenCode reconnect, the 60 s sweep), `requests:retry` and
the next ask all retry the scope. `store.enroll` consumes the marker and starts at
its boundary, so the ask is read from the conversation itself — exactly once,
across restarts, with no new ask and no guessed project. Earlier history is never
read. The scope
lookup never holds a send for more than `trackWaitMs` (2 s): past that the
message goes out and tracking starts when the scope resolves, from the same
boundary (the moment before that message), so that first ask is not lost.

`store.enroll` remains the internal scope record (idempotent per conversation,
persisted across restart). Its `enabled:false` path is only reachable for a
conversation left off by the removed control: `track` turns it back on with a
fresh boundary.
There is no `requests:enroll` channel and no client UI for any of this.

## Clarification

An ambiguous source receives an immutable, server-issued intake selector, not a guessed request ID. A later positively human clarification may
select only an unresolved selector in its enrollment and must select work (`new` / `revise`). Resolution commits once with its request/revision
and both exact source spans; original-source dispatch binding, scoped context and retained detail follow that edge without rewriting accepted
extraction JSON. A repeat/new-source attempt to resolve it again refuses. Tracking remains partial until the outstanding ambiguity is resolved.

### Recorded semantic qualification

`fixtures/semantic.cases.mjs` contains synthetic worked-example labels defined
before recording. `semantic.test.mjs` requires two complete independent OpenAI
recordings, exact packet/prompt hashes, schema version and contract source hash.
It replays parser/domain decisions **offline**, including ambiguity, intended
revisions, clarification and receipt bundles.
It never calls a live provider and never receives credentials.

`scripts/opencode-v2/record-request-extraction.mjs --record --model <connected-OpenAI-model> --out <file>`
is an explicit, local-only network driver. Bundle it on Freestyle, then run that
small driver on the signed-in box through existing `generateTextStrict` seat
signing and tool-less hidden sessions. There are at most two concurrent calls,
each with the runtime's 20 s deadline. Do not copy credentials to a VM. A prompt,
schema or model qualification change requires fresh recordings and label review;
never change expected labels just to accept a model's answer. Recordings prove
the named model/corpus, not every configured writer or installed desktop UAT.

### Registration seams for independent workers

The engine returned by `createRequestsEngine` exposes:

- `registerAdapters({artifacts?,delivery?})`: installs in-process trusted
  adapters. There is deliberately no HTTP/model registration endpoint.
- `registerReceipt(receipt)`: trusted capture only, **after** the artifact
  worker independently verifies the actual tool call/inputs and commits its
  immutable bytes. Producer keys and hashes are immutable; bound attempt
  ownership is checked again. It schedules ordinary answer association.
- `receiptForRequest({request,receiptId,requestRevision,historical?})`:
  membership/current-revision lookup for authenticated resolve/content.
  The artifact worker still checks expiry, bytes/hash, ticket/auth epoch,
  safe filenames and authorization. This read is not a viewer ticket.
- `store`: internal trusted collectors may use existing operation/evidence
  APIs; never expose those write APIs to unverified tool input.
- `adapter(name)`: unavailable adapters refuse with safe `503`, not fake
  success. `stop()` cancels bookkeeping retry timers for isolated tests.

Artifact adapter methods are `viewerCapabilities()`,
`viewerStatus({request,viewId})` and `handle(req,res,url,service)`. Its handler
owns only `/api/requests/*` resolve/content/view routes, returning a handled
boolean. The delivery adapter (`registration.mjs`) is `{supported, report(body), reconnect()}`: a report for the model-only route, and a
repair pass over launches a restart left unknown. It is never a launch or recovery authority of its own.

## Implemented here

- Lazy, separate SQLite metadata store through `statePath`, private directory
  and file modes, short transactions, no OpenCode DB writes or job-store reads.
- Enrollment/successor identity, reserved vs delivered positive-human intake,
  exact UTF-16 intent spans, stable request IDs and numeric human revisions.
- Persisted operation/attempt/child/prompt/result IDs, conflicting-input refusal for a replayed call, and unknown launch states.
  There is no per-agent or per-round slot: a new verified call is new work on the request.
- Durable evidence journal and explicit reference edges. Agent context is
  limited to an enrolled chain, or one bound attempt plus its input closure;
  sibling request/attempt output is not inferred from parenthood or recency.
- Signed, scoped evidence cursors invalidated by a changed watermark; retained
  reads with tracking off; no automatic metadata pruning.

`store.test.mjs`, `delivery.test.mjs` and `liveBinding.test.mjs` (script B: real handoff, delegate and git worktrees, scripted OpenCode)
exercise these interfaces using isolated temporary files.

## Authority boundary

Do not expose `enroll`, `reserveHuman`, `delivered`, `classify`,
`reserveOperation`, `transitionOperation` or `recordEvidence` directly to a
model, renderer or generic HTTP endpoint. They accept facts from the
authenticated engine/collectors, not facts they independently establish.
`request_report` is the one model-facing write; it verifies the actual live call and its caller first.

Public `readList`, `readDetail`, `readHistory`, `readEvidence` use the v1 wire
shape, pinned watermark/signed cursors and one attempt/evidence sequence.
Recorded semantic qualification remains distinct from installed desktop UAT.
