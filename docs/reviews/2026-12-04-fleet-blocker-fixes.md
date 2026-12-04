# Fleet pilot: seven-blocker fix round

Base: exact PR #1820 head `016558e2186bec03de8bb1a699042b16325d8e88`.
Review: `a6be51c9:docs/reviews/2026-12-04-astra-combined-fleet.md`.
Branch: `fix-fleet-pilot-review-blockers`. No merge, publication or deployment.

## Acceptance and regression evidence

1. **Ordinary dispatch.** The public handoff/task-start entrypoints now pass
   their original authorized launch bodies, not themselves, to the delivery
   adapter. Disabled enrollment follows the ordinary path; persisted tracked
   invocations are replayed before that decision. Boot-equivalent real agents
   tests cover never-enrolled and off states, one launch each and zero request
   rows. `requests/delivery.test.mjs` also covers ordinary generic delegation
   after opt-out and replay of the previously tracked invocation.
   Initial red: both real agents entrypoints re-entered dispatch (2 vs 1);
   opt-out generic delegation incorrectly demanded a tracked tool context.

2. **Child source scope.** Child context emits owned source slices, retaining
   their original offsets and quotes, and only the assigned ask revision's
   source selectors. `requests/store.test.mjs` checks a shared two-ask message
   with a nonzero-offset owned clause and asserts the sibling clause is absent
   from the entire serialized response. Existing sibling/old-revision tests
   remain, with direct-evidence scope negatives added.
   Initial red: the delivered text contained the entire two-ask message.

3. **Durable paged evidence.** Context has signed, session/attempt-bound
   `nextCursor` continuation pages at one projection watermark; mutation,
   tampering, foreign scope or expiration requires a fresh read. The V2-only
   request tool forwards the cursor and the real invocation matcher checks it.
   Input, review-nomination and terminal-review validation use direct scoped
   evidence lookup, not the current display page. Evidence gets the envelope
   budget before source lists; the 64 KiB aggregate guard remains tested.
   `requests/delivery.test.mjs` closes/reopens SQLite after displacing a finding
   with 21 newer entries, retrieves it using the signed cursor and dispatches
   using its issued ID. `requests/liveBinding.test.mjs` drives registered
   HTTP review/fix/re-review using displaced C1 evidence and displaces C2 from
   the reviewer's initial page too, then resolves the original finding.
   Initial reds: no continuation; later, the real child review refused its
   displaced valid input. No human-supplied evidence IDs or production history.

4. **Intentional rounds only.** Binding a slot with terminal work requires a
   verified owned continuation or previously unused supporting finding/review
   evidence. A new call ID alone is insufficient; an already-consumed finding
   cannot repeatedly authorize another round. `requests/delivery.test.mjs`
   counts launches across refusal/new support/reuse. The registered real agents
   path in `requests/liveBinding.test.mjs` additionally checks HTTP 409 and an
   unchanged actual jobs count after the terminal result, then completes the
   authorized fix/re-review flow. Initial red: missing expected rejection.
   Two older store-test setups now include C1 review evidence in the intentional
   re-review; none of their assertions was removed or weakened.

5. **Recoverable reservation and isolated recovery.** The request transaction
   atomically records reservation plus verified dispatch facts/preallocated IDs.
   Known definite selector/slot refusals become persisted `never_started`
   dispositions; other unresolved operations retain their own recovery record
   and do not stop the loop. `requests/delivery.test.mjs` simulates restart
   after reservation commit and independently restart with one selector later
   classified as two asks followed by a valid pending operation. The valid
   operation launches once; repeated recovery does not repeat either effect.
   Initial reds: missing dispatch record (0 vs 1), and selector refusal stopped
   unrelated recovery.

6. **Current private fixture.** Production artifact/delivery adapters now issue
   active-target tickets through authenticated RPC, capturing the issuing
   device, enrollment epoch, exact served digest and build/generation manifest.
   Every open/status revalidates the verified target and revocation authority.
   This reuses the existing short-lived opaque ticket route and unchanged
   sandbox CSP: no public page, cookie, CORS grant, network grant or arbitrary
   proxy URL. `requests/fixture.test.mjs` activates and independently verifies
   the real synthetic fixture, then issues/opens through registered adapters,
   exercises both sorts, and refuses anonymous issue, foreign request/device,
   off/on, changed generation and revoked credentials. Its explicit
   `FLEET_VIEW_BROWSER=1` gate exercises the served document in Chromium under
   the real CSP, including both sorts and reload-default, and saves a screenshot.
   Initial red: the registered active-target RPC returned 404 instead of 200.

7. **Durable opt-out cancellation.** The enrollment transaction suppresses
   queued/in-flight-uncertain notification records belonging to its requests.
   Re-enrollment cannot resurrect the same event. The registered core enrollment
   test disables/re-enables with no intervening projection/flush, closes/reopens
   the stores, makes current consent/verification eligible again, flushes, and
   asserts the same event remains suppressed with zero sends.
   Initial red: the old event was accepted/sent rather than suppressed.

## Verification commands

Heavy work runs only on disposable `dev-manta-*` Freestyle VMs using
`~/.local/bin/fs-run.sh manta <worktree> '<command>' dev-manta-base`.

- Targeted requests/tool gate: `node --import ./scripts/testSandbox.mjs --test src/server/requests/{delivery,store,registration,fixture,liveBinding,artifactsHttp,deliverableRoutes,integration}.test.mjs scripts/opencode-v2/request-tools.test.mjs`.
- Real agents paths: `node --import ./scripts/testSandbox.mjs --test src/server/agentsHandoffProject.test.mjs src/server/agentsChatTasks.test.mjs`.
- Take-the-fix-out: `node --test scripts/request-pilot/review-blockers.proof.mjs`.
  This mutates only a disposable copy, requires an assertion failure rather than
  a missing dependency/syntax error, restores the fix, and requires green again.
- Real browser: `npx playwright install --with-deps chromium`, then
  `FLEET_VIEW_BROWSER=1 node --import ./scripts/testSandbox.mjs --test src/server/requests/fixture.test.mjs`.
- Final gates: `npm run typecheck`; `npm test`; `git diff --check`.

## Observed results

- Targeted requests/tool gate: **66 passed**, zero failures.
- Earlier broader related gate, including both full agents test files: **130
  passed**; its one failing aggregate-context-budget test was fixed by paging
  evidence first without imposing an extra 32 KiB item limit. The subsequent
  targeted gate and full suite both include that test and pass it.
- Take-the-fix-out gate: **15 passed**. Every removed guard failed its relevant
  assertion and restoration returned green. An earlier proof run caught two
  tests reporting a domain throw rather than an assertion; the tests now use
  `doesNotReject`, and the proof's assertion requirement was not relaxed.
- Chromium private-ticket gate: **1 passed** (both sorts, reload-default,
  revocation/scope/generation checks). Screenshot rendered and inspected.
- `npm run typecheck`: **exit 0**, including all three tsc projects and ESLint.
- `npm test`: **exit 0**; Vitest **6,832 passed / 8 skipped**, Node
  **10,725 passed / 47 skipped**, zero failures. Full suite run once on Freestyle.
- After starting that final VM snapshot, the registered terminal-job-count
  assertion and its mutation target were strengthened. Follow-up
  `requests/liveBinding.test.mjs`: **2 passed**; registered remove-the-round-guard
  proof: **1 passed**. No production source changed after the full-run snapshot.
- `git diff --check`: clean. No new dependency and no new skipped test.

Raw logs/screenshots are retained under the worktree's ignored
`out/fleet-blockers/` directory, not committed as generated artifacts:
`final-vm/out/fleet-blockers/{proof,browser,typecheck,full-test}.log`,
`final-vm/out/fleet-blockers/private-target.png`, and
`registered-round/out/fleet-blockers/{registered-round,registered-round-proof}.log`.
The runner returned exit 0 and deleted both final VMs.

## Boundaries

- No dependency or action-policy changes. Existing stores gain additive schema
  setup automatically on open; no user migration/copy/restart step.
- Synthetic state, repositories, credentials, agents and processes only. No
  production data, live providers or founder box used.
- This is engineering regression evidence, not signed-install/founder UAT.
  Astra's independent re-review and the review's release/UAT steps remain.
- Review's Should findings 8–9 are outside the requested seven-blocker scope
  and remain unchanged.
- Modern Web Guidance: telemetry-off search `sortable data table`, retrieve
  `sortable-table,security,html`. No new table markup/CSS or CSP widening; the
  existing fixture's sort controls and private sandbox are reused.
