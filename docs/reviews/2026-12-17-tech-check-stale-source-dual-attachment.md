# Tech check: stale-source dual attachment (#40), 2026-12-17

Reviewed: `docs/superpowers/specs/2026-12-17-stale-source-dual-attachment.md` @ a7d8181c (on current main), against `src/server/requests/` (store.mjs, delivery.mjs, README, AGENTS.md, noWorkflowVocabulary.test.mjs, liveBinding.test.mjs), `src/server/topics/requestFacts.mjs`, `src/shared/requests.ts`, and a read-only copy of the live store (`~/.manta/requests/state.sqlite`, schema 4). Policy (option c, "Both") is the user's and is not reopened. The spec file itself is not edited (a reviewer never edits what it reviews); the amendments below are a binding addendum for @dev.

## Verdict: APPROVE TO BUILD, with 9 amendments (A1-A9)

The shape holds: one additive link table, one decision point inside the existing launch transaction, no workflow logic, no UI. Nothing blocks the build. Four things in the spec are wrong or incomplete and must be fixed in the build (A1-A5); the rest tighten it. One finding changes what the feature is worth in practice (section 7): it will mostly not fire in the biggest lead chats until a separate classification cap is fixed. That does not block building it, because the rule is also safe there (it stays off).

## 1. Store change: confirmed, with a shape

- An attempt row holds one request and is unique per launch and per session (store.mjs:63). A second attempt would double-count work, so "one job, two requests" needs a link. An additive link table is the right representation. The alternatives are worse: a JSON list on the attempt breaks the "attempts of a request" queries, and a second attempt breaks one-session-one-attempt.
- No version bump. Additive tables are created by the `CREATE TABLE IF NOT EXISTS` block that runs on every open after the version steps (store.mjs:114-141). The live store is at `user_version` 4 (checked). The safety copy only runs for versions 1-3 (store.mjs:76-77), so a schema-4 box gets no copy and no row is rewritten. The block also runs for a store that has just been migrated, so a fresh store, a v3 store and a v4 store all converge. The only thing the first open after the update does is create one empty table and one index.
- Shape to build (A4): `request_attempt_link(attempt_id TEXT NOT NULL, request_id TEXT NOT NULL, request_revision INTEGER NOT NULL, linked_at INTEGER NOT NULL, PRIMARY KEY(attempt_id, request_id))` plus `CREATE INDEX IF NOT EXISTS ... ON (request_id)`. **No `REFERENCES`**: none of the other additive tables has one, and a foreign key to `attempt` would get in the way of the next migration that rebuilds `attempt` (schema 4 already rebuilt `operation` with foreign keys off).
- The single-request path is unchanged by construction: `bind()` is untouched, the link is a second statement that only runs when the trigger holds. A store with an empty link table reads exactly as today.
- Migration risk on a box at schema 4: none found. The table name is free (`item_link` belongs to the work-item tracker; use `request_attempt_link`). `requestFacts.mjs` opens the file read-only and ignores unknown tables.
- **Downgrade claim in the spec is not fully true** (section 3 of the spec: "a box downgraded ... Nothing breaks"). The link adds a journal row of a new type to the waiting request's timeline. An older build's timeline reader (`journalItem`, store.mjs:340-347) treats every unknown type as a revision and would throw on it, so `requests:detail` and `requests:evidence` for that one request would fail on a downgraded box. Lists, context, launches and reports are unaffected. No screen calls these channels today (the renderer client was deleted 2026-12-10; only older desktops may), so this is accepted, but the spec sentence must say it, and the new code must not repeat the mistake (A4: unknown journal type returns a plain stub, never throws).

## 2. Attach point: the chokepoint exists; the spec's two-phase description should be simplified

- The chokepoint is `reserveOperation` with `direct: true` (store.mjs:768-798): one `tx()` that inserts the operation, calls `bind()` (attempt + journal row + operation update) and writes the dispatch record. Writing the link there is atomic with the attempt: a crash either has attempt + link + dispatch record or none. After a crash between commit and launch, `dispatch` reads the dispatch record back (delivery.mjs:355-357), so the link is found with its attempt.
- Replays: the early return on a prior operation (store.mjs:781-784) happens before `bind`, so a replay adds nothing. The decision input must **not** go into the fingerprint `full` (store.mjs:777), or a replay whose second decision differs would be refused as `idempotency_conflict` (A1).
- `attachTarget` is a **separate, earlier** transaction (delivery.mjs:347, then 352). The spec has it compute N and hand it over, then re-decide in `reserveOperation`. That is two implementations of one decision with a gap between. Build it once (A1): `attachTarget` only reports whether the caller chose P (`byCaller`), and `reserveOperation` does the whole decision inside its transaction from facts passed alongside the call (named-by-call flag, the turn message id, the call start).
- Failure must not block (FR-004). A failing statement inside a SQLite transaction does not by itself abort it, but disk-full and I/O errors can. This box hit 0 bytes free today (#78). Wrap the N lookup and the link write in a try/catch and put the link write in a `SAVEPOINT`, so a failed link rolls back only itself and the launch still binds to P (A7). If `bind` itself fails the whole reservation fails as today and `dispatch` falls back to an untracked launch (delivery.mjs:354-358).

## 3. No-workflow invariant: cannot trip it if built as specified; two word-list traps

- The decision reads only message times, answers, attempts, links, project labels and ids. It needs no agent name, role or report text. `reserveOperation` receives `agent` but must not use it in the rule. B4 (liveBinding.test.mjs:164) renames agents in a one-request story, where the rule never fires, so it passes untouched; AC-9's "replay AC-1 under renamed agents" is the right extra test.
- The scan (noWorkflowVocabulary.test.mjs:31-33) covers all non-test files in `src/server/requests`, `src/server/tracker`, `src/server/topics` and the plugin tool files. Its word list is wider than the spec says: **`review*` (reviewer, reviewed...), `verdict*`, `approved`, `changes required`, `reviewing`, `fixing`, `deployed`, `deployment`, `phase`, `fixture`**, in comments as well as code. Its agent-name patterns are `agent ===`, `=== x.agent`, `.agent.includes/match/startsWith/endsWith/test(`. Comparing request ids (`n.id !== p.id`) is fine. A journal type such as `attempt-link` and a table `request_attempt_link` pass (A8).

## 4. Trigger conditions: all derivable from existing facts, with two gaps in the spec

| Condition | Source of the fact | OK |
|---|---|---|
| caller chose P | the call's own `input.source` / `input.requestId` (delivery.mjs:333) | yes, but see A9 for continuations |
| P's time | current-revision source row `created_at` (what `row()` already reads, store.mjs:201) | yes |
| N waiting | no `request_answer` row for its current revision (store.mjs:332) and its current-revision message is delivered at or before the cut-off | yes |
| N has no work | no `attempt` of N with status other than `never_started`, and no link whose attempt is not `never_started` | yes (700 of 2,438 live attempts are `never_started`, so this exclusion matters) |
| same project | `request_label.project`, else the enrollment project (store.mjs:228) | yes; false negatives only (an unlabelled N reads as the lead chat's project) |
| cut-off | the turn message (`verified.turnMessageId`, delivery.mjs:36) found in `source`, else the call start (`verified.startedAt`, delivery.mjs:346) | **gap A2** |
| ordering | `created_at, message_id` as `attachTarget` already orders (store.mjs:826) | yes |

- **A2 (cut-off).** "Unknown" must mean the turn message id is absent. If it is present but is not a delivered human source (a scheduled prompt, a peer or webhook turn; topics/AGENTS.md has the same rule), make no link: the call-start fallback would otherwise pick up a human ask the turn never read. Find the turn message by a point lookup on `source`, not in the existing 50-message window (`attachTarget` can miss it there).
- **A3 (unclassified messages).** The spec's accepted limit says "the newest ask isn't classified yet: no second link", but nothing in its rule implements that: N is looked up among classified requests, so an unclassified newest ask is invisible and an older waiting request would be linked instead, the wrong one, while the real ask stays workless. `attachTarget` already has this guard for its own picks (store.mjs:838-839). Add it: **no link if any delivered human message newer than N's message and at or before the cut-off has no classification**, the turn message included.
- Bound the N search to the same 50 newest delivered human messages before the cut-off that `attachTarget` scans (indexed on `source_enrollment`). No waiting request in that window means no link. Cost: at most 50 source rows and a few point reads inside a transaction that already does a dozen writes; the same at 10x because the window is capped.

## 5. Read side: the split is representable; readers named

The attempt stays under P, the link adds N. One helper `attemptsOf(request)` = own attempts union attempts linked to it (at the same revision for `current`), ordered by attempt rowid, serves the readers below; code versions, reports and `work-ended` stay keyed on P (evidence requires the attempt to belong to the request, store.mjs:663, so nothing can be recorded for N against a linked attempt).

**Must change to count the link (all in store.mjs unless noted):**
- `workOf` (L318): `running`, `finishedCount`, and `unknownStart` (L328 reads `operation.request_id`, so it needs the linked attempts' operations too).
- `wireRow` (L331): `attempts.count` (L336) and `attempts.current` (L333, L336).
- `journalItem` (L340) plus a new journal type for the link (A4).
- delivery.mjs `reserveResume` (L85-110): **A5, not in the spec.** A resumed (paused-then-continued) job gets a new attempt under P and the old one becomes `paused`, which is neither running nor finished (store.mjs:17). Without copying the links to the new attempt, N shows "no work" the moment a job is resumed, which is common (usage-limit resume). Copy the links in the same transaction.
- `reopenNeverStarted` (L862) keeps its attempt, so its link stays. Nothing to do; the link's revision may go stale, as an own attempt's would.

**Readers that see an attempt whose request differs from the row's request (the PM's risk is real, in one place):**
- `attemptRead` (L272) names the request from the attempt's own row, so a linked attempt in N's list or timeline says `request: P` and `requestRevision: <P's revision number>`. That is honest, and it is the only mismatch. Inside the repo nothing reads it (renderer reader deleted; `shared/requests.ts` `RequestAttempt` has no `request` field). The only possible reader is an older desktop that filters `attempts.current` by `requestRevision === row.requestRevision`; none exists in this repo. Keep it as is; do not rewrite the attempt's request to N.

**Must keep ignoring links (verify with tests, do not "helpfully" extend):**
- `scoped`, `scopeForReport`, `recordEvidence`, `scopedEvidence`, `codeVersion`, and `context()` (`eligible.attempts`, `operations`): report authority, code-version pinning and the model's `request_context` stay on P (spec FR-007).
- delivery.mjs `requestSettled` and snapshot pruning: keyed on `operation.request_id`, P only.
- `topics/requestFacts.mjs` (sorting plan: `attempt` rows, `sourceMessageOfChild`, `requestTitleOfChild`): reads `attempt` by `request_id`, so it keeps attributing the job's child session, inputs and title to P. If it ever joined the link table, a job would be filed under two topics' requests. Leave it, add a test that it still answers P.
- `schema3.mjs` `rebuildJournalV3`: runs only on stores older than 3; unaffected.

## 6. Residual risk (a stale old ask reading as "being worked on"): accepted, no extra control

The guards (newest only, no work, no answer, cut-off, same project, caller-chosen only, plus A3) keep it narrow. Evidence from the live store, **an upper bound with known approximations**: replaying the rule over 1,731 historical non-`never_started` attempts, ignoring "caller chose" and the unclassified guard and counting an answer without a time as answered, it would have linked 190 (11%). The waiting request it would have linked was a median 1.1 h old at launch (p25 0.3 h, p75 4.4 h, max 56 h; none over 7 days). So the over-linking of a long-forgotten ask is not showing in the data, and a time window is not needed for v1. The likeliest false positive is different: the lead asks a clarifying question about a new ask B (B stays unanswered), the user replies about an old request A, and the lead's launch for A then also marks B as worked on. It is bounded by the timeline naming the job's real request. Do not add a window or any control; if the post-merge check (section 9) shows it, a window is the future tightening.

## 7. Finding that limits the value of the feature today (separate defect)

In the live store, 5 tracked conversations are in tracking state `error: "Tracking is partial — too many relevant requests"` (the classifier refuses to run when a conversation has more than 20 candidate requests: engine.mjs:126-128). They are the biggest lead chats (229, 78, 33, 23 and 21 requests). In them **every** delivered human message since 15 Dec is unclassified (80 of 80, 119 of 119, 40 of 40), and of the 134 requests created since 15 Dec, 124 are implicit requests made at launch from the latest message. CONFIRMED from the data; the 20-request cap as the cause is a HYPOTHESIS that the code at engine.mjs:128 matches. Consequence for #40: in exactly the long lead chats where stale citations happen, the cited message is unclassified (so P is not caller-chosen) and N does not exist. With A3 the rule stays off there (correct, not harmful); without A3 it would link wrong requests. The feature will work in the smaller chats and again in the big ones once that cap is fixed. Filed as a separate item; not part of #40.

## 8. Amendments (binding addendum to the spec)

- **A1. One decision, in `reserveOperation` (direct path).** `attachTarget` returns `byCaller: true` only when P came from the call's own source or request id (not from a hint derived from a continued job, not from the project/recent/implicit picks). `dispatch` passes `{ namedByCall, turnMessageId, before }` to `reserveOperation` as separate arguments that are **not** part of the fingerprint. No N in the `attachTarget` result.
- **A2. Cut-off.** Turn message id absent → call start. Present and found in `source` as delivered → its `created_at`. Present but not a delivered human message → no link.
- **A3. Unclassified guard** (section 4).
- **A4. Link table and journal row.** Table as in section 1. Journal: row `(request_id = N, type = 'attempt-link', item_id = attempt id)`; `journalItem` returns the same attempt record for it, and an unknown type returns `{ type, itemId }` instead of throwing. Fix the spec's downgrade sentence to say N's detail/evidence reads fail on a downgraded box.
- **A5. `reserveResume` copies links** to the successor attempt (and its journal row) in the same transaction.
- **A6. `attemptsOf` helper** used by `workOf` (running, finished, unknownStart) and `wireRow` (count, current); nothing else reads links.
- **A7. Never blocks.** N lookup and link write each guarded; the link write inside a `SAVEPOINT`; failure logs one `[requests]` line and the launch binds to P.
- **A8. Word list for new non-test code:** avoid review*, verdict*, approved, changes required, reviewing, fixing, deployed, deployment, phase, fixture (comments included) and `agent ===`-style comparisons.
- **A9. Continuations (FR-007 clarified).** "Caller chose" means the call itself carried `source` or `requestId`. A `delegate_send` / `continueJob` call whose request comes only from the earlier job (delivery.mjs:340-343) cites nothing, so it makes no second link. This is my reading of the user's rule ("the cited source is stale"); widening it later is cheap. Decision for the user only if they want continuations included.

## 9. Files and functions for @dev

- `src/server/requests/store.mjs`: additive table/index in the existing block (L114-141); `attachTarget`/`pick` (`byCaller`); `reserveOperation` (decision + link + journal row); `workOf`, `wireRow`, `journalItem`; new `attemptsOf`; helper for N (private).
- `src/server/requests/delivery.mjs`: `dispatch` (L346-352) passes the three facts; `reserveResume` copies links.
- Tests: `store.test.mjs` (AC-2..AC-5, AC-8 on a real schema-4 file made before the change, plus A2, A3, A5, A9 cases, a `never_started` attempt not counting as work, N's timeline page containing the link), `delivery.test.mjs` (AC-1, AC-6, AC-7), `liveBinding.test.mjs` (renamed-agents replay), one case that `requestFacts.mjs` still answers P.
- Not touched: renderer, mobile, plugin tool text, `requestFacts.mjs`, `schema3.mjs`, `schema4.mjs`, `GUIDANCE.md`.
- Size: S-M (about two days with tests, as the spec says). Run targeted tests on a Freestyle VM; full check once.

## 10. Probe items

1. Before build (optional, already done once): the dry-run in section 6 can be re-run on a copy of the store after build with the real rule; expect fewer links than 190 because of A3 and "caller chose".
2. After merge, the lead runs a read-only count on the live store: rows in `request_attempt_link`; for each, was the linked request later answered or given its own attempt (a link that stays alone for over a day is a false-positive candidate); and `user_version` is still 4. Per the standing rule, create a routine for this check at merge (what shipped, the queries above, the expectation: a handful of links per week in chats that classify, none in the `error` chats, no rise in `[requests]` log lines).
3. Expect near-zero links in the five `error` conversations until the classification cap is fixed (section 7); that is not a failure of this change.

## Decisions for the user

- None blocking. Optional: A9 (include continuations that name nothing). Recommendation: keep them out for v1.

## Unverified

- The 11% / 190-of-1,731 dry-run: attempt start used as the cut-off, answers without a recorded time counted as answered, no "caller chose" or unclassified guard. Treat as an upper bound.
- That the 20-request cap is the only cause of the unclassified messages in the five error chats.
