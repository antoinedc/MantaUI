# A launch that cites an older message also attaches to the newest waiting request — spec

Status: for @dev (build) and @reviewer. Tracker #40 (child of #34). The policy is **settled by the user (Needs you, 2026-12-17): option (c), "Both the cited message and the newest unanswered request."** Not an open question. Round 1, no review yet.

Builds on:
- `docs/superpowers/specs/2026-12-05-request-tracking-without-workflow.md` (tracking records facts, never a workflow).
- `src/server/requests/README.md` § "Tracking never blocks a launch" (how a launch picks its request today).
- The live store is **schema 4** (`REQUEST_SCHEMA_VERSION = 4`, `schema4.mjs`), not 3 as the brief said; nothing here depends on that difference.

## 1. Problem

**Story (real, 11 Dec).** At 15:08 the user asked the lead for something new. At 15:10 the lead handed it to Dev, but named a 10:09 "go ahead" message from the day before as the message it was acting on. Tracking honours the message the caller names, so the Dev job was recorded under the old request. The 15:08 request kept "waiting, no work" although a job was running for it. Anyone looking at requests saw an ask nobody had picked up.

**Why it isn't simply "use the newest".** Later jobs legitimately name an old message: a long-running request keeps getting work for days. Overriding the caller would move that work away from the request it belongs to. So the cited attachment stays; the fix only adds.

**Who has it.** Every tracked conversation where the lead answers a new ask but names an earlier message. How often is not measured `[NEEDS CLARIFICATION: no count exists; one confirmed case, 11 Dec]`.

**What happens today.** The waiting request stays without work until something else attaches to it, or forever.

**How we'll know it worked.**
- Outcome: replaying the 11-Dec sequence, the 15:08 request shows the Dev job as its work, and the 10 Dec request still shows it too (regression test, §6 AC-1).
- Guardrails: a launch that names the newest waiting message, or a message newer than any waiting request, records exactly what it records today (AC-2). No request that already has work or an answer gains a link (AC-4). Renaming every agent changes nothing (existing B4).

## 2. Appetite

One small PR on the box only, about two days with tests. That rules out:
- any change to the desktop, iOS or web client;
- moving, replacing or re-pointing any existing attachment;
- back-filling past launches (the 11-Dec request stays as it is);
- a store version bump or a data migration.

## 3. Scope

**In**
- One added rule at launch time: when the trigger in §5 holds, the work is also attached to the newest waiting request.
- The request reads count that work for both requests.

**Out (no-gos)**
- **No new screen, control, toggle or confirmation.** The user approved an attachment rule, not UI. Nothing in this spec is an unapproved proposal.
- **Changing what the lead's model is told** (guidance or tool text). See §9. It is a separate, optional change, not part of this decision.
- **Launches the box starts itself** (the work-item tracker's own launches). They have no human message to cite.
- **Who may report on a request.** A job can only report on the request it cites. The lead can still report on the second request by naming it, as today.

**Accepted limits** (case → what happens → why acceptable)
- *The newest ask isn't classified yet when the launch happens* → no second link; that request stays without work, as today → classification normally finishes within seconds and the lead answers after reading it. Making a provisional request here risks attaching work to a message that turns out not to be an ask.
- *Two asks are waiting and the launch cites an older one* → only the newest gets the link; the other keeps waiting → this is the user's rule ("the newest unanswered request"). Linking more is the over-attachment §5 rules out.
- *The newest waiting request is an old ask the user left behind, newer than the cited message* → it gets the link and reads as having work → this is what the user's rule says. The timeline shows which job it was, and it is rare (it needs both a forgotten ask and a stale citation). See Risk 1.
- *Code versions and reports* stay with the cited request only. The second request shows running/finished work but no code version or report from that job → the job's results belong to the request it cites. Showing them twice would make one code version look like the result of two requests.
- *The model's own request context* (`request_context`) still lists the job under the cited request only → it is what the model asked for. The model is not the audience for this fix.
- *A box downgraded after this ships* ignores the link: the second request reads as jobless again, as today. Nothing breaks.
- *Past launches* are not linked after the fact → there is no reliable record of which turn each old launch answered.

## 4. User stories

**US-1 (P1) — a waiting ask gets its job even when the lead names an older message.**
Given a tracked conversation with an older request A and a newer request B with no answer and no work,
When the lead launches work naming a message of A that is older than B,
Then the work is attached to A (as today) and also to B; B no longer reads as waiting with no work;
And A's attachment is unchanged, and no other request gains anything.

**US-2 (P1) — long-running work stays where it is.**
Given a request A that keeps getting work, and no newer request without an answer and without work,
When the lead launches more work naming A's old message,
Then it attaches to A only, exactly as today.

## 5. Requirements

The rule uses only times, answers and existing attachments. It never reads an agent's name, a role or a report's words.

**Definitions** (all inside one tracked conversation; "time" = when the human message was delivered, as tracking already records it):
- **Cited request (P)**: the request the launch attaches to today. Only launches where the caller chose it count: the request of the message it named (or that request's latest revision), or a request it named by id. When the box picked the request itself (most recent ask, project match, the launching turn's message, an implicit request), no second link is made. That pick is already the newest or the turn's own message.
- **P's time**: the time of the message the launch is attached through. That is the cited message, or the message of P's latest revision if the request moved on.
- **Cut-off**: the time of the message the launching turn answers, when tracking knows it. Otherwise, the moment the launching tool call started. Messages after the cut-off never count, so an ask that arrives while the lead is still working on an earlier one is never swept in.
- **Waiting request**: a request whose current revision's message was delivered at or before the cut-off and has no answer recorded for that revision. This is today's "awaiting answer" state.
- **Has work**: any recorded attempt on the request (any revision, any status except "never started"), or any link from this rule. (A launch whose start is unconfirmed already has an attempt, so it counts.)
- **Newest waiting request (N)**: the waiting request with the latest message time, with ties broken the way tracking already orders messages. If none exists, there is no N.

**FR-001 Trigger.** A second link is made if and only if all of these hold:
(a) there is an N; (b) N is not P; (c) P's time is earlier than N's time; (d) N has no work; (e) N is about the same project as P (its project label, else its conversation's project). Otherwise the launch records exactly what it records today.
*(e) is my addition. It keeps a handoff for one project from marking another project's ask as worked on. Marked as an assumption in §10.)*

**FR-002 Only the newest.** The rule looks at N alone. If N has work or an answer, nothing is linked. It never falls back to the next-newest waiting request.

**FR-003 Effect.** The launch's single attempt stays recorded under P, unchanged. One extra fact links that same attempt to N's current revision. There is no second attempt and no second launch.

**FR-004 Atomic.** The link is recorded in the same transaction that attaches the work to P. It is decided again inside that transaction, so two launches at once can't both link to N: the second sees that N has work. If recording the link fails, the launch still attaches to P and goes ahead. Tracking never blocks a launch. The failure is logged with `[requests]`.

**FR-005 Replays.** An identical replayed call returns its first result and adds no link. Whether a link was made is not part of the call's fingerprint, so a replay is never refused because of it. Retrying a launch that never started keeps the same attempt and its link.

**FR-006 Reads.** For N, the box's request reads count the linked attempt like its own attempt:
- `RequestRow.work.running` and `finishedCount`;
- `work.unknownStart` when that launch's start is unconfirmed;
- `attempts.count` and `attempts.current` (current = linked to N's current revision);
- N's timeline shows the attempt as it is, still naming P as its request, so the link is visible and honest.

N's answer state, `latestCodeVersion` and `latestReport` are unchanged. P's reads are unchanged.

**FR-007 Everything else unchanged.** These stay as they are, all keyed on the cited request: report authority, the model's request context, code-version pinning and retention, job checkout validation, and continuing an earlier job (`continueJob`, `delegate_send`). A continuation goes through the same rule as any launch.

**FR-008 Upgrade.** The link store is created automatically the first time the store opens after the update, alongside the existing additive tables. No version bump, no safety copy (no existing row is rewritten), no manual step. A store that already has it is left alone.

## 6. Acceptance criteria (Given / When / Then)

AC-1 **Regression, the 11-Dec incident.** Given request A from a "go ahead" message on day 1 10:09, and request B from a new ask on day 2 15:08 with no answer and no work. When the lead's day-2 turn answering 15:08 launches work naming the 10:09 message. Then the attempt is under A. B's `work.running` lists that attempt and `attempts.count` is 1. A's `work` lists it too. **And** neither A nor B gets a second attempt, and B's state is still "awaiting answer".

AC-2 **No trigger when the cited message is the newest.** Given A (old) and B (newer, waiting, no work). When a launch names B's message. Then it attaches to B only, and no link exists. Also: when a launch names a message newer than every waiting request, nothing is linked.

AC-3 **Long-running request untouched.** Given A, which already has two finished attempts, and every newer request answered. When a launch names A's oldest message. Then it attaches to A only.

AC-4 **No over-attachment.**
(a) If N already has an attempt, nothing is linked, and the next-newest waiting request is not linked either.
(b) If N has an answer for its current revision, it is not waiting, and nothing is linked.
(c) If a request arrives after the cut-off (an ask sent while the lead's turn was running), it is never linked.
(d) If N is labelled with another project than P, nothing is linked.
(e) If the request was picked by the box (the caller named nothing), nothing is linked.

AC-5 **One link only under concurrency.** When two launches in the same turn both name the old message, the first links to B and the second doesn't, because B now has work.

AC-6 **Failure never blocks.** When recording the link throws, the launch still starts attached to A, the reply carries no error, and the log has one `[requests]` line.

AC-7 **Replay.** An identical replayed call returns the first result, without a duplicate link and without an `idempotency_conflict`.

AC-8 **Upgrade.** Opening a schema-4 store made before this change creates the link store, keeps `user_version` at 4, rewrites no row and makes no safety copy. Opening it a second time changes nothing.

AC-9 **Still no workflow.** `noWorkflowVocabulary.test.mjs` and `liveBinding.test.mjs` B4 pass unchanged, with AC-1 replayed under renamed agents giving the same facts. Careful: the scan's word list includes "fixture" and "phase", so new non-test code must avoid those words.

**Test shape.** Use the store-level cases in `store.test.mjs` (AC-2 to AC-5, AC-8) and one launch-path case in `delivery.test.mjs` driving the real attach-and-reserve step with a scripted conversation (AC-1, AC-6, AC-7). Use isolated temporary stores as the existing tests do. Run targeted tests on a Freestyle VM (`fs-run.sh`) and the full check once before the PR. Not on this box.

## 7. Technical approach (high level)

- **Where it lives:** `src/server/requests/store.mjs`.
  - `attachTarget` already has every input: the cited source, the cut-off (the call's start and the launching turn's message), the project and why it chose P. It also computes N and returns it next to P.
  - `reserveOperation` checks N again and records the link in the same transaction as `bind`.
  - `delivery.mjs` `dispatch` passes it through.
  - Reads change in `workOf`, `wireRow` and `journalItem`.
- **Store change, needed and minimal.** An attempt row holds exactly one request: it is unique per launch and per session, and its request column is required. So "one attempt, two requests" can't be expressed today. A second attempt row would double-count work and break the one-session-one-attempt rule. Add one table in the existing additive `CREATE TABLE IF NOT EXISTS` block: attempt id, request id and revision, and the time it was linked; one row per (attempt, request). The timeline needs its own journal entry type, because the journal is unique per (type, item) and the attempt already has its `attempt` entry under P. That entry reads back as the same attempt record.
- **No new route, no new RPC, no wire-shape change.** Existing fields simply count more. So there is no error-body class to decide.

## 8. Libraries considered

None. This is a rule on the existing SQLite store (`node:sqlite`, already used). No need here is one a library covers.

## 9. Secondary note: the lead's guidance (not part of this decision)

A cheaper, complementary step: the handoff guidance and tool text would tell the lead to cite the message it is actually answering. It would make the trigger rarer, but a model can't be relied on to follow it, which is why the user chose the tracking rule. If anyone does it later: editing `docs/opencode-tools/GUIDANCE.md` needs the regenerated `GUIDANCE.history` (root `AGENTS.md`). Not filed, not in scope.

## 10. Risks and open questions

**Risks**
1. **Over-linking a forgotten ask** (the accepted limit in §3). Several guards keep it narrow: newest only, no work, no answer, the cut-off, same project, and only caller-chosen targets. If it shows up in practice, a time window ("N within X hours of the cut-off") is the obvious tightening. It is not added now because the user's rule has none.
2. **Clients reading attempts.** An attempt that appears in N's reads still says its request is P. A client that assumes `attempt.request === row.request` could misfile it. Tech check below.
3. **Launch-path cost.** The N lookup runs inside the launch transaction. It must stay bounded, like `attachTarget`'s existing scan of the last 50 messages.

**Open questions:** none blocking. The policy is the user's decision; the rest is settled above.

**Assumptions** (my reading, not user decisions):
- `[ASSUMPTION]` Naming a request by id counts as citing (same failure mode as naming an old message).
- `[ASSUMPTION]` Same-project guard (FR-001e): a narrowing, never a widening, of the user's rule.
- `[ASSUMPTION]` "Unanswered" = no answer on the request's current revision. "Has no work" covers every revision.

## 11. Next

1. **Tech check before build (@dev, an hour):**
   - Confirm which on-screen surface, if any, renders request rows today. I found the `requests:list` / `conversation` / `detail` reads but no renderer that calls them yet. If none, the effect is visible through those reads and the timeline only. That is fine, and is still not a reason to add UI.
   - Confirm no reader assumes an attempt's request equals the row's request (Risk 2).
   - Confirm the journal type name passes the vocabulary scan.
2. Build per §5–§7, with tests per §6 on a Freestyle VM.
3. Review against AC-1 to AC-9. An added control or screen is a blocking finding.

## Hand-off

- **Goal:** a launch that names an older message than the newest waiting request also counts as work on that waiting request. The cited attachment is kept.
- **Must keep:** the cited attachment; tracking never blocks a launch; no agent-name, role or report-word logic; no client or UI change; no version bump.
- **Acceptance:** AC-1 to AC-9.
- **Accepted limits:** §3.
- **Spec:** `docs/superpowers/specs/2026-12-17-stale-source-dual-attachment.md`.
- **Check:** targeted `store.test.mjs`, `delivery.test.mjs`, `noWorkflowVocabulary.test.mjs`, `liveBinding.test.mjs` on a Freestyle VM; full check once before the PR.
