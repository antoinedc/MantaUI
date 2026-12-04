# Request pilot backend — not the combined shipped feature

> **Correction 2026-12-04 (founder): no hard-coded workflow; only the manta, architect and dev agents are built in.**
> Request tracking has no stages (design / develop / review / deploy / verify), no guess that an agent is a reviewer from its name,
> and no per-step required inputs. It records facts: a job's committed code version (only when the job left a new one), its
> finished state, and a review verdict an agent reports through `request_observe` on the exact revision it was given (allowed from
> any bound attempt; the reviewer must be a different agent than the revision's author). Schema 2 dropped the `stage` columns;
> an existing store migrates on open and keeps every other column. Spec:
> `docs/superpowers/specs/2026-12-03-request-centric-fleet-pilot.md`.

This directory implements request persistence and the **live A bookkeeping backend** for
`docs/superpowers/specs/2026-12-03-request-centric-fleet-pilot.md`.
The box advertises `answers:true` when its store is available, but not
`delivery:true` without a registered delivery adapter. Private viewing remains
unsupported until its adapter is installed. This is not a matched, installed
founder A/B candidate; do not merge or release it as the combined pilot.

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
the most recent ask about the named `project` → the most recent ask → an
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
or changed `resumeOperationId`, and a different input under a replayed call key.
An identical replay returns the first result.

Classification failures are logged and retried after 5 s, 30 s, 2 min, 5 min,
given up after five attempts (an ask becomes "no request"; an answer or consent
check is skipped), and never hold up later messages. The same per-message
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
fresh boundary, and notification events suppressed meanwhile stay suppressed.
There is no `requests:enroll` channel and no client UI for any of this.

## Clarification and notification consent

An ambiguous source receives an immutable, server-issued intake selector, not
a guessed request ID. A later positively human clarification may select only
an unresolved selector in its enrollment. Resolution commits once with its
request/revision and both exact source spans; original-source dispatch binding,
scoped context and retained detail follow that edge without rewriting accepted
extraction JSON. A repeat/new-source attempt to resolve it again refuses.
Tracking remains partial until the outstanding ambiguity is actually resolved.
Notification ambiguity is also retained as an unresolved intake, not discarded
as a casual follow-up. Its later clarification can resolve consent without
changing the requested output's numeric revision. Both the original instruction
and current clarification are independently assessed; quoted/hypothetical
originals and original work-change requests cannot become notification consent.

`delivery.listTargets({sessionId,projectSlug})` is an optional **trusted**
registration seam returning `{targetId,name,environment:"test"}[]`. No targets
means no completion-consent nomination can be accepted. This does not install
or change B, fixture authorization, delivery projections or notification routing.

Intent extraction can only nominate an exact current-human notification span.
A separate, tool-less assessment reads the whole source and selected ask/target
before it can become a policy. Both outputs are persisted before application;
quoted examples, hypotheticals, ambiguous referents and mismatched targets are
not consent. Explicit same-rule reuse additionally requires an enabled policy
for that exact current request revision and nominated target. A new ask revision
does not select an older policy. Notification-only follow-ups can opt in without
incrementing the ask revision, and cannot be used as execution-dispatch sources.

`store.notifyPolicy(ref,requestRevision)` and detail expose only the current
policy `{enabled,sourceSpan,requestRevision,targetId,condition:"verified"}`.
For clarified consent, `sourceSpan` is the original notification instruction and
the additional `clarificationSpan` identifies the delivered disambiguation.
Older source evidence remains retained. B must still check enrollment on,
current target, permissions, actual verification and the durable outbox before
sending anything. This backend never sends a completion notification itself.

### Recorded semantic qualification

`fixtures/semantic.cases.mjs` contains synthetic worked-example labels defined
before recording. `semantic.test.mjs` requires two complete independent OpenAI
recordings, exact packet/prompt hashes, schema version and contract source hash.
It replays parser/domain decisions **offline**, including ambiguity, intended
revisions, clarification, receipt bundles and independent consent assessment.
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
boolean. Delivery adapter methods are `supported`,
`onClassification({sessionId,source,intents})`, `observe(body)` and
`targetView(input)`. The classification hook is advisory and must dedupe
using the issued source/request identities. Delivery integration must sweep
durable sources/operations on reconnect: a crash after classification commits
can precede this callback. It is not a launch or recovery authority.

These are registration seams, **not installed modules**. Integration must
register the independently implemented workers in `index.mjs`; narrowly
wire the validated viewer-ticket auth exemption/no-CORS/redaction there;
add delivery projection/notification fields from trusted observations; and
register project-scoped targets and consume the verified consent policy before
advertising combined delivery support. No viewer route is auth-exempt now.

## Implemented here

- Lazy, separate SQLite metadata store through `statePath`, private directory
  and file modes, short transactions, no OpenCode DB writes or job-store reads.
- Enrollment/successor identity, reserved vs delivered positive-human intake,
  exact UTF-16 intent spans, stable request IDs and numeric human revisions.
- Pending source binding (store level; live dispatch no longer parks on it, see above), persisted operation/attempt/child/prompt/result IDs,
  conflicting-input refusal, unresolved-operation exclusion and unknown states.
- Durable evidence journal and explicit reference edges. Agent context is
  limited to an enrolled chain, or one bound attempt plus its input closure;
  sibling request/attempt output is not inferred from parenthood or recency.
- Review/finding reference checks, independent clean-tree identity checks and
  explicit C2 resolutions of findings actually supplied to the fix.
- Signed, scoped evidence cursors invalidated by a changed watermark; retained
  reads with tracking off; no automatic metadata pruning.

`store.test.mjs` exercises these interfaces using isolated temporary files.
The review/fix/re-review test is a **store-level simulation**, not proof that
a resumed model autonomously calls the real tools or launches those jobs.

## Authority boundary

Do not expose `enroll`, `reserveHuman`, `delivered`, `classify`,
`reserveOperation`, `transitionOperation` or `recordEvidence` directly to a
model, renderer or generic HTTP endpoint. They accept facts from the
authenticated engine/collectors, not facts they independently establish.
In particular, `recordEvidence` is not a trusted runner, snapshot collector,
review tool-call verifier or deployment gate. Storing a build/deployment/
verification record currently makes **no** "working" projection.

Legacy store helpers (`list`, `detail`, `evidencePage`) remain internal.
Public `readList`, `readDetail`, `readHistory`, `readEvidence` use the v1 wire
shape, pinned watermark/signed cursors and one attempt/evidence sequence.
The schema version is a development version, not an installed release manifest.
Integration tests exercise ordinary RPC/admission seams and the real V2
sender/timeline mapper with isolated stores and scripted attribution. Separate
recorded semantic qualification remains distinct from installed desktop UAT.

## Required continuation before combined acceptance

1. Register the trusted target enumeration with the sibling fixture adapter;
   validate the installed configured writer against the recorded qualification
   model (or qualify that writer separately). Global writer settings are not
   changed here. Unknown target/ambiguous consent remains unconfirmed.
2. Actual dispatch invocation matching and durable replay lookup **before consume** in all
   instrumented dispatch paths. Plugin tools, twins, inventory and guidance.
3. Delegate's matching durable reservation **before worktree effects**, same
   preallocated launch IDs, strict two-store recovery, permission checks,
   revision-based worktree start and immutable snapshot/terminal collectors.
4. Receipt snapshots for actual file/page invocations, safe authenticated
   resolve/content/download routes, HTTPS private tickets and isolated desktop
   viewer/navigation enforcement. No CSP widening or token in the iframe URL.
5. Evidence-backed delivery reducer and independent trusted fixture helper,
   exact-build human confirmation, C1 review barrier, all pinned checks,
   target-generation/lease receipts, notification outbox and uncertainty.
6. V5 Fleet/chat request surfaces, honest capability states (no enrollment control exists),
   shared connection-generation fencing, retained details/history and feedback.
7. Packaged candidate diagnostics, automatic upgrade/install tests, real
   runtime/desktop security gates and one matched candidate for founder A/B.

Founder UAT must use ordinary flows and desktop reconnect only. Forced
crashes, pruning, corrupt stores and missed-hint injection remain isolated
from the founder's shared server/jobs, on the same eventual candidate build.
