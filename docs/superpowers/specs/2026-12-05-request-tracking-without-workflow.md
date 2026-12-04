# Request tracking without a built-in workflow — spec

Status: amendment to the request-centric Fleet pilot, for @product-designer, @dev and @reviewer. First round; not reviewed yet. Spec only, no code.

Builds on:
- `docs/superpowers/specs/2026-12-03-request-centric-fleet-pilot.md` (the pilot contract; this document **replaces** the parts listed in §7 below).
- PR #1831 (in review when this was written): removes the fixed stages (design / develop / review / deploy / verify) and the "an agent with review in its name is a reviewer" guess. This amendment assumes it lands first and goes the rest of the way.
- The standing rule in the repo `AGENTS.md`: no control or workflow step the user did not approve.

The user's words (2026-12-04/05):
- "when a user set up manta, the only thing that are hardcoded are the architect, dev and manta agents. the rest is his to setup. when talking with manta his model will decide how to setup the workflow"
- "the concept of review should not be hardcoded either"
- On Fleet's working / reviewing / fixing / ready / deployed / verified: "if it's inferred it's fine, if there is a fixed workflow somewhere, remove it"
- The design → spec → build → review → ship workflow is wanted on the user's own box **as a Manta user**: their lead instructions and their own agents, never product code.

## 1. Problem

**Story.** A user sets up Manta with the three built-in agents and adds their own team: on the founder's box that is a product designer, a product manager and a reviewer, and their delivery rules tell Manta to spec, build, review and ship. Another user has no reviewer at all and lets Dev check its own work; a third has a "QA" agent and a "release" agent. Request tracking today only makes sense for the first user: it knows one process. A report counts only if it is a *review* with a verdict of *approved* or *changes required*; the reviewer must not be the code's author; a finding is only closed by a later approved review that names it; and Fleet tells every request's story through one fixed list (working, reviewing, fixing, ready, deploying, deployed but not checked, checking, checked). A user whose team works differently gets requests that read "working" forever, or "reviewing" when nothing is being reviewed (the reviewer's third finding on PR #1831), and their agents' own reports have nowhere to go unless they pretend to be a review.

**Who has it.** Every user whose team or process is not exactly the founder's: today that is everyone except the founder's box, and the founder too whenever Manta's model picks a different flow for a request (a spec-only request, a research request, a fix that skips review).

**What they do today.** Read the conversation and the task results to find out what happened; Fleet's headline for the request is often wrong.

**How we'll know it worked.**
- Outcome: for the same sequence of real facts (work started and finished, code versions, reports), Fleet shows the same request whatever the agents are called and whatever order they ran in. Checked by a test that renames every agent and reorders rounds and compares the read (AC-6). Baseline today: renaming the reviewer agent changes what Fleet says (it stops reading its report as a review).
- Guardrails that must not get worse: ordinary chat and launches (tracking still never blocks), script A of the pilot (two ordinary asks, latest mockup, CSV with its finding), no lost stored data apart from the fixed labels named in §5.

## 2. Appetite

**Judgement call:** one PR after #1831, about **4–6 engineering days**, plus **1 designer day** to redraw the request row and Details without the phase headline. Most of the work is deletion.

That rules out:
- any new control, setting, or "set up your workflow" step (none was approved; Manta's model and the user's own instructions already decide the workflow);
- a per-request model call to write a status line (§4.5);
- a replacement deploy / check / verify mechanism; tracking simply records what agents and the user report;
- changing how launches attach to requests (pilot §4.4 stays as merged).

## 3. Scope

**In**
- Tracking records plain facts with no process meaning (§4.1).
- One neutral way for any agent to report on its work: free-form text, optionally a short label in its own words, optionally the code version it is about (§4.2).
- Fleet and chat show a request's facts and a timeline, with no phase list (§4.4).
- Removing the review concept, the evidence kinds tied to a process, the fixed delivery phases, the pilot fixture and its scripted flow, and the gates that test them (§4.6, §7).
- Converting what existing boxes already stored, automatically, through the update (§5).

**Out (no-gos)**
- Inferring anything from an agent's name or role: no reviewer, author, builder or tester exists in tracking. Reason: the user's rule; names are the user's own setup.
- Required follow-ups ("a report that says changes are needed must be followed by a fix"): tracking never asks for the next step. Reason: the workflow is the model's and the user's.
- A fixed list of labels for reports, even an optional one. Reason: a fixed list is a built-in workflow in disguise.
- Teaching agents to report through injected per-launch instructions. The tool's own description is all the product says; whether and when to report is in the user's agent and lead instructions. Reason: the old design inserted review instructions into every bound launch, which is product-owned process.
- Native iOS request UI (unchanged from the pilot).

**Accepted limits**
- A user whose agents never report gets requests that show only work started/finished and code versions, no reports. Acceptable: those are true facts, and adding a report is the user's choice (their agent instructions).
- An agent's label is shown verbatim, so two agents may say "LGTM" and "approved" for the same thing. Acceptable: the label is the agent's words, not a status tracking understands.
- Old data keeps the words it was stored with (an old review shows its verdict as its label). Acceptable: it is history, and nothing reads it as a verdict any more.
- No "this request is done" signal in tracking (§6 Q1 decides whether a notification needs one). Acceptable for the pilot: the user and Manta's model already say when something is done, in the chat.

## 4. What tracking does instead

### 4.1 Facts tracking records (FR-101)

Only these, each with who/what produced it and when, and nothing that implies a next step:

| Fact | What it is | Where it comes from |
|---|---|---|
| Request | An ask, its numeric revisions, its title and its project label | Unchanged: classification of human messages (pilot §4.2–4.3) |
| Answer and files | Text and files matched to a request | Unchanged (pilot §5.3, §6) |
| Work | One piece of work attached to a request: which agent ran it (the agent's name, as a plain fact), started / finished / failed / stopped / couldn't confirm it started, the job and conversation it ran in, and the code version it started from when the launch named one | The launch and the job ending (pilot §4.4, unchanged attach order) |
| Untracked work | A launch that started without a request, and why | Unchanged (pilot §4.4 point 6) |
| Code version | A commit the work actually produced: repository, commit, tree, and the work that made it | Recorded when **any** attached work ends and its checkout has a commit that was not there when it started. No new commit → no code version (fixes the "plan-only task makes a code version" finding on #1831). Uncommitted changes → a plain fact "ended with uncommitted changes", nothing blocked |
| Report | Free text an agent wrote about its work, optionally a short label in its own words, optionally the code version it is about and other reports it refers to | The neutral report tool (§4.2) |

Tracking never derives anything from these facts except counts and "latest" (newest by time). In particular: no fact unlocks, blocks, closes or supersedes another, apart from the existing rule that a new human revision of a request makes the older answers outdated (pilot §6.1, unchanged).

### 4.2 The neutral report (FR-102)

The pilot's `request_observe` tool (kinds review / finding / fixture-run) is replaced by one tool, `request_report`, available to the same sessions:

- **Who may call it:** a tracked piece of work, about its own request; and Manta leading a tracked conversation, about a request of that conversation (named by id, as `request_context` lists them). The caller is verified exactly as today (live call, session, message). Nothing about the caller's name or role is checked.
- **Input** (strict schema, required fields first): `text` (1–8 KiB, required), `label` (optional, 1–40 characters, the agent's own words, plain text), `requestId` (required for the lead; ignored and taken from the work for a tracked task), `codeVersionId` (optional; must be a code version of the same request), `refersTo` (optional, ≤10 ids of earlier reports of the same request).
- **What is recorded:** the report, the work or conversation it came from, the time, and two plain facts the server computes: whether the reporting work started from the named code version, and whether that work left the checkout unchanged. They are shown as facts ("Started from abc123 · checkout unchanged"), never as a pass or fail.
- **What is not there:** no verdict, no finding list, no "resolved" state, no author/reporter comparison, no required follow-up, no refusal because of what came before. Reporting twice is allowed (two reports). Reporting after the work ended is refused only because the call can no longer be verified (as today).
- **Replies:** success `{v:1,ok:true,reportId}`; refusal `{v:1,ok:false,code,error,retryable}` with codes `invalid_input` (schema, unknown code version or report, text too long), `not_found` (request not in the caller's scope), `NOT_BOUND` (the call can't be verified), `tracking_unavailable` (store down). The route `POST /api/requests/report` is **AI-only, class 2** (its body goes back to the model; marker comment on the catch). The old `POST /api/requests/observe` answers every call with `invalid_input` "This tool was replaced by request_report" (class 2) for one release, for a session still holding the old tool list.

A report label like "changes required" written by a user's reviewer is fine: it is that agent's words. Tracking stores and shows it; it never reads it.

### 4.3 Launches (FR-103)

The pilot's attach order (§4.4) stays. What goes, beyond #1831:
- The rule that a new launch after a finished one must name "a continuation or new finding/review evidence" (`ROUND_REQUIRED`). A new verified call is a new piece of work on the request.
- The "one unresolved launch per agent and source" slot (`OPERATION_PENDING` between different calls). Duplicate launches are prevented only by call identity (same call → same result), as pilot §5.1 already does. This also closes the gap noted on #1831: a second task to the same agent on the same request is now tracked, not untracked.
- Per-step required inputs (already gone with #1831).
- The review checkout preparation and "the reviewer read a clean, unchanged tree" check as a gate. Kept as a neutral fact: a launch that names a code version starts from exactly that version (as today, in a fresh checkout), and the work records it as its starting version.

### 4.4 How Fleet and chat show a request (FR-104)

No phase. A request row shows, from facts only:
- title, project, numeric revision, answer state (unchanged: awaiting answer / answer available / partial / needs clarification / interrupted);
- work: how many pieces are running and finished, with the running agents' names ("Running: Dev, Reviewer");
- the latest code version (short commit, which work made it, when);
- the latest report: its label if any, else its first line, the agent, when;
- "Couldn't confirm this started" when a launch is in that state (unchanged copy; it is a fact, not a phase).

Details shows the same, then a single **timeline** of every fact in time order (request revisions, answers and files, work started/ended, code versions, reports with their full text), paged with the existing evidence cursor. The "Work and evidence" section becomes this timeline; "Answer history" stays.

Removed from both surfaces: the delivery headline and its copy ("in review", "needs a fix", "Reviewed for the test target", "Deployed to test target · not yet verified", "Working on test target · checked …"), **Open test target** and **View verification**. The "Not linked to a request" wording for untracked direct tasks stays.

No control is added. The controls that remain are the existing ones (Details, open answer, download, Continue in chat, Retry tracking).

### 4.5 Summaries (FR-105)

No per-request summary line in this version. The existing Fleet project summary writer may mention requests; it already reads facts and must keep following its rule that every claim is backed by a line of data. If it is given request facts, it is given them as facts (the same fields as the row), never as a phase. Reason: a per-request model call on every fact change costs a model call per report for a line the row already shows.

### 4.6 Read contract changes (FR-106)

Additive where possible, so an old desktop on a new box and the reverse keep working:
- `RequestRow.delivery` is always `null` on a new box (old desktops already handle `null`). New field `RequestRow.work = {running:[{attemptId,agent,startedAt}], finishedCount, latestCodeVersion:null|{id,commitSha,attemptId,recordedAt}, latestReport:null|{id,label:null|string,firstLine,agent:null|string,recordedAt}, unknownStart:boolean}`.
- `requests:evidence` items keep the tagged shape, with kinds limited to `code-version`, `report`, `work-ended`, `ended-uncommitted`, and `legacy` (§5). Attempt items lose `stage` (already, #1831) and keep `agent`.
- `requests:capabilities` reports `features:{answers, delivery:false, work:true}`; a new desktop on an old box sees `work` missing and shows the old read.
- `request_context`'s `eligible` becomes `{revisions → codeVersions, attempts, reports}`; findings and their open/resolved status are gone.
- Removed channels: `requests:target-view`, `requests:viewer-status` for targets (the artifact viewer for files and pages stays).
- Class-1 errors unchanged for the remaining UI routes.

## 5. Existing data on boxes (FR-107)

Runs automatically when the new server first opens the request store (schema 2 from #1831 → 3), inside one transaction, idempotent, never on a store it can't read. Before the first rewrite it makes the one-time copy beside the store (`state.sqlite.pre-v3-<date>`, same rule as the jobs store: no copy → no rewrite, tracking reports an error and chat continues).

| Stored today | Becomes | Lost |
|---|---|---|
| request, revision, answer, receipt, attempt, operation, enrollment | unchanged | nothing |
| `revision` evidence | `code-version` | nothing |
| `review` evidence | `report`: text = its summary, label = its verdict word (verbatim), code version = its revision, refersTo = its resolved findings' new ids | the verdict as a status (kept only as label text); reviewer/author comparison |
| `finding` evidence | `report`: text = finding text, label = "finding", code version = its revision | open/resolved status |
| finding resolution links | `refersTo` on the report that resolved them | the "resolved" meaning |
| `build`, `deployment`, `check-plan`, `verification` (fixture runs only) | `legacy` item: one-line summary + the original record kept read-only | their meaning as gates |
| `milestone`, `terminal` | `work-ended` / `ended-uncommitted` facts | nothing |
| stored delivery projections (phase rows) | dropped (they were derived) | the phase |
| notification outbox rows | kept read-only as history | nothing; no new event is created |
| notify policies | kept read-only (§6 Q1 decides if anything uses them) | nothing |

Plugin and tool list: the update ships the plugin with `request_report` and without `request_observe`; the old route answers as in §4.2. Nothing for the user to do; no restart beyond what the update already does.

## 6. Open questions for the user

1. **Completion notification (blocking for the notification part only).** Today "tell me when it works on the fixture" sends one notification when the fixture checks pass. With no built-in verification, what should trigger it? Options: (a) **remove it from tracking (Recommended)**: Manta's model already notifies through the normal `notify` tool when the user asked, and job-done notifications are unchanged; (b) notify when every piece of work attached to the request has ended and there is an answer (a neutral fact, but "ended" is not "works"). Recommendation (a): (b) would tell the user something is done when it only stopped.
2. **The pilot fixture (not blocking the rest).** The fixture controller, operator helper, fault injection before the first review, check plan and independent verifier exist only to test the review → fix → deploy → verify flow. Options: (a) **delete them from the product and the release (Recommended)**; (b) keep them as a test-only harness that never ships. Recommendation (a): even a test-only harness encodes the flow, and the rewritten script B (§7) tests tracking without it.
3. **Lead reports (not blocking).** Should Manta's lead also be able to report on a request (§4.2), or only the work? Recommended: yes, same tool; it is how a user's process that has the lead check something gets recorded. If you say no, the lead keeps reading facts but writes none.

Assumption: [NEEDS CLARIFICATION: PR #1831 merges with schema 2 and without the `stage` column, as its README note says.] If it changes, §5's starting point changes, not the target.

## 7. What this replaces in the pilot spec

| Pilot section | Change |
|---|---|
| §1 Success, script B's purpose | B no longer proves "independently checked fixture delivery"; it proves one request across several agents and rounds (below) |
| §2 In / Out | Out: "fixture-only reviewed/build/deployed/working gates", "request-scoped completion notification" (pending Q1) |
| §4.4 "Durable agent-scoped evidence read" paragraph, findings and fix/re-review linkage | Replaced by §4.2 and §4.6 here |
| §5.1 `OPERATION_PENDING` per agent/source, fixture activation operations | Replaced by §4.3; fixture parts removed (Q2) |
| §6.1 "current selection requires accepted revision/build evidence" | Current output = files and answers of the current request revision; code versions are listed, never "selected" |
| §7.1 evidence table, §7.2 `request_observe` and the `delivery` phase object, §7.3 | Replaced by §4.1, §4.2, §4.4, §4.6; §7.3 per Q1 |
| §8.1 `RequestRow.delivery`, `AttemptSummary.actor` fixture values | §4.6 |
| §10 fixture, operator helper, controlled fault, activation, verifier | Removed (Q2) |
| §11 script B, gates G5, G6, G8's fixture parts | Rewritten below |
| §14 rows about findings, fault injection, fixture activation | Superseded by this document |

**Script B, rewritten (AC-B1…B4).** Given the same tracked chat and the user's own agents, whatever they are called:
1. **B1** The user asks for a change and Manta hands it to one agent, then to another to check it, then back for a fix, then to the second again (the user's own process on that box). All four pieces of work attach to the one request; none is refused or untracked because an earlier one finished or because the same agent runs twice.
2. **B2** Each piece that committed something produced exactly one code version; the one that changed nothing produced none. The second agent's reports show its own label and text verbatim, with "started from <version> · checkout unchanged".
3. **B3** Fleet and chat show the same row: running agents, latest code version, latest report; Details shows the timeline in order. After desktop reconnect, and (isolated store only) after the jobs were pruned, the same facts reappear.
4. **B4** Run the same sequence with every agent renamed and with no second agent (the first agent reports on its own work): the stored facts differ only by names, and Fleet shows no state the first run didn't (AC-6).

**Gates.** G5 becomes: report tool accepts any verified tracked work regardless of agent name; refuses an unknown code version, a foreign request, an unverified call; stores labels verbatim; computes the two plain facts correctly. G6 (notification) depends on Q1. G8 keeps install/upgrade and adds the §5 migration against a copy of a store holding every old kind, including a failed-copy case (nothing rewritten). Script A and G1–G4, G7 unchanged.

## 8. User stories

**US-1 (P1) Any agent can report.** Given a tracked task run by an agent named "qa-bot", when it calls the report tool with text and the label "blocked on fixtures", then the request's timeline shows that report with that label and the agent's name; and no status, phase or required next step appears anywhere.

**US-2 (P1) Code versions are facts.** Given two tracked tasks on one request, one that commits and one that only writes a plan, when both end, then exactly one code version is recorded, made by the first; and the second records only that it ended.

**US-3 (P1) Fleet shows facts.** Given a request with one running task (Dev) and one report labelled "approved" from another agent, when the user opens Fleet, then the row reads "Running: Dev", the latest code version and "approved · <agent> · <time>"; and the words reviewing, fixing, ready, deployed or verified appear nowhere unless an agent wrote them.

**US-4 (P1) Old data survives.** Given a box whose store holds reviews with verdicts, findings with resolutions and fixture deployment records, when the new version starts, then every one is readable in Details (reviews and findings as reports, fixture records as read-only history); and if the safety copy can't be made, nothing is rewritten and Fleet shows "Couldn't load requests. Try again" while chat works.

**US-5 (P2) Refusals say why.** Given the report tool called with a code version from another request, then the call is refused with "That code version isn't part of this request" and nothing is stored; given it is called from a session that isn't tracked work or a lead chat, then "Only tracked work or Manta's lead can report on a request".

## 9. Requirements

- **FR-101** Tracking records only the facts in §4.1; nothing derived from them unlocks, blocks or closes anything.
- **FR-102** One report tool with free text, optional free label, optional code version and references; no verdicts, roles or required follow-ups (§4.2).
- **FR-103** No per-agent or per-round launch slot; duplicates prevented by call identity only (§4.3).
- **FR-104** Fleet and chat show facts and a timeline, no phase list; no new control (§4.4).
- **FR-105** No per-request model-written summary in this version (§4.5).
- **FR-106** Additive read contract; old/new client and server combinations keep working (§4.6).
- **FR-107** Automatic, idempotent migration with a safety copy; no data lost beyond the labels in §5.
- **FR-108** No code path anywhere in tracking reads an agent's name, a role, or a fixed list of report words. A test asserts it by renaming agents (AC-6).

## 10. Technical approach (high level)

- Store: schema 3 in the existing `state.sqlite` (built-in Node SQLite). Evidence kinds narrowed to `code-version`, `report`, `work-ended`, `ended-uncommitted`, `legacy`; the finding-resolution table goes after its links move into `refersTo`.
- Launch path: `afterJobEnded` records a code version for any tracked job whose checkout has a new commit (compare to the start commit), no stage test. Review checkout preparation becomes "start from the named code version".
- Projection: the phase derivation goes; the row's `work` block is computed from facts at read time (counts and newest items, indexed reads).
- Tools: `request_report` replaces `request_observe` in the V2 plugin (V2_ONLY inventory and schema tests updated); `request_context` returns code versions, attempts and reports.
- Removed: fixture controller and operator helper (`scripts/request-pilot/*`, `requests/fixture.mjs`), target view, the verified-notification trigger (per Q1), fault-injection hook.
- Renderer: request row and Details read `work` and the timeline; phase copy and fixture buttons removed.

## 11. Libraries considered

No new dependency. Entries reused from the shared research library: **"Request read models: Node SQLite, schema validation and disclosure alternatives"** and **"Request lifecycle reducers and native disclosure alternatives"**, both **2 days old** (checked 2026-12-03, fresh).

| Need | Chosen | Considered (fetched 2026-12-03) | Why rejected |
|---|---|---|---|
| Store and migration | Built-in Node SQLite already used by the store; one transaction + a file copy | better-sqlite3 13.2.0: MIT, 1 dep, 27,782,215 B unpacked, 16,485,865 downloads/week, 7,561 stars, last push 2026-11-14 | Adds a native binding for something the runtime already does |
| Report schema | AJV, already the store's validator (pilot §9) | AJV 8.20.0: MIT, 4 deps, 1,033,496 B, 521,541,598/week, 14,894 stars, last push 2026-09-06 | It is the chosen one; no second validator |
| Showing facts without a phase | Plain derived counts and "latest"; no state machine | XState 5.33.4: MIT, 0 deps, 2,321,640 B, 8,128,037/week (stars/push not fetched) | A statechart is exactly the fixed workflow being removed |
| Timeline disclosure in Details | Native `<details>`/`<summary>` already used there | Radix Accordion 1.3.1: MIT, 9 deps, 95,813 B, 58,170,681/week, monorepo 19,779 stars, push 2026-12-03 | Guide-backed native disclosure wins |

## 12. Design

@product-designer redraws in `docs/screens/fleet-requests/`:
1. The request row in Fleet and in the lead chat's request list, without the delivery headline: running agents, latest code version, latest report (label or first line), unknown start.
2. Request Details: "Answer history" (unchanged) and the timeline replacing "Work and evidence", including how a long report is folded and how a migrated (`legacy`) item reads.
3. Remove from the contract and mockup: delivery headline copy, Open test target, View verification, target viewer states, notification states (pending Q1).

No layout here. Web guidance (telemetry off, 2026-12-05, search "timeline list disclosure"): use `html` (native Details), `accordion` (non-exclusive disclosure), `single-line-overflow` (one-line report labels and first lines that don't fit). Implementer reruns search/retrieve before building.

## 13. Risks

| Risk | Disposition |
|---|---|
| Users relied on Fleet saying "ready" / "checked" | Only the founder's pilot box used it; the facts that made it are still visible, and the user's own reviewer label shows verbatim |
| Agents stop reporting because nothing prompts them | Accepted: the user's agent and lead instructions decide; on the founder's box their reviewer instructions already say to report a verdict. If the user wants it, that is an instruction change on their box, not product code |
| Migration on a large or damaged store | One transaction, safety copy first, never on an unreadable store; tested on a copy with every old kind (G8) |

### Edge cases

- A report naming a code version made by a later revision of the request → accepted; shown with that version (fact). Default.
- A report after the request got a new human revision → stored on the revision the work was attached to; shown in the timeline as older. Default (same as answers).
- A tracked task that commits, then resets to its start → no code version. Default.
- Report text that looks like a verdict → stored as text. Accepted limit (§3).

## 14. Hand-off

**Goal:** request tracking records plain facts (requests, answers and files, work, code versions, agents' free-form reports) and Fleet shows those facts; no review concept, verdicts, roles, fixed phases, fixture flow or required next steps anywhere in tracking.

**Must keep:** tracking never blocks a launch (pilot §4.4); script A and gates G1–G4, G7; class-1 safe errors on UI routes; idempotent launches by call identity; automatic upgrade with no user step; no new control.

**Acceptance criteria:** US-1…US-5; AC-B1…B4 (§7); AC-6: with every agent renamed, and with the "second agent" removed, the stored facts differ only by names and no Fleet text appears that the original run didn't produce; a code search test finds no agent-name/role matching and no fixed report vocabulary in `src/server/requests` and the request renderer.

**Accepted limits:** §3.

**Open:** §6 Q1 (notification) and Q2 (fixture) need the user; build the rest first.

**Spec:** `docs/superpowers/specs/2026-12-05-request-tracking-without-workflow.md` (this file) over `2026-12-03-request-centric-fleet-pilot.md`.

**How to check:** targeted request tests while iterating, the full check once at the end, all on Freestyle VMs (`fs-run.sh`), never on this box. Reviewer checks against this file and treats any agent-name, role or fixed-vocabulary logic in tracking as blocking.
