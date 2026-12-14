# Retrying a launch that never started (2026-12-05)

Incident: the first `@dev` handoff was refused because all 10 background slots were busy (recorded `never_started`). A scheduled retry
by `resumeOperationId` with the same intent but a reordered brief failed with "resumed operation input changed"; a byte-identical one
failed with "Tracking is off; nothing was started", although the chat's request context said tracking was on. Over the rule that
tracking never blocks a launch (`2026-12-03-request-centric-fleet-pilot.md` §4.4, `2026-12-05-request-tracking-without-workflow.md`).

## Causes (all in `requests/delivery.mjs`)

1. `resumeOperationId` was an idempotency check that compared the retry's whole input with the stored one: a rewritten brief was a
   "changed input", and the retry's input was never what ran.
2. A refusal reply was stored on the operation for good and returned by every later resume, so even an identical retry could never
   launch again. `reconcile` also saved a default reply, "Tracking is off; nothing was started", on any never-started operation
   without a recorded reason, whatever the real cause (a full box, a failed preparation). That sentence is what the retry received.
3. Scope was never the problem: a retry is bound to the stored operation's own conversation (same session), not to the live tracking
   state; the operation's enrollment stays enabled unless the removed control switched it off. Disabled tracking and an absent
   enrollment are different facts (`tracking is off for this conversation` / `this conversation isn't tracked`); both start the work
   untracked and neither refuses it.

## Acceptance

- **AC-1 full → available.** A launch refused before the launch boundary (the cap check) leaves a `never_started` operation. A later
  retry naming its id, from the same conversation, with the same agent / project / model, runs the STORED input on the SAME operation
  (tracked, request revision moved to the request's latest), exactly once. A reworded brief or title is accepted and ignored; the reply
  says `resume.usedOriginalInput`. Retried while still full: refused again, still retryable.
- **AC-2 tracking off.** If tracking was switched off after the refusal, the retry still runs the stored input, untracked, and says
  why (`tracking is off for this conversation`). Nothing reports tracking as the reason a launch was refused.
- **AC-3 no duplicates.** The same retry delivered again, two retries delivered together, a retry while the first is in flight (also
  its untracked fallback), or a retry of a launch that started (tracked or untracked) or whose start is unconfirmed (`START_UNKNOWN`)
  never starts a second job. Only an operation whose status is `never_started` and whose recorded reply is a clean refusal
  (`launchState: "never_started"`) can run again. The reopen is one compare-and-swap in the store.
- **AC-4 changed or unauthorized.** A different tool, agent, project, model or other non-text field is refused (`idempotency_conflict`);
  an unknown or another conversation's operation is `not_found`; a retry that isn't a running tool call of this conversation is
  `NOT_BOUND`. Nothing starts and the operation is untouched. The launch path's own permission checks run again at launch.
- **AC-5 untracked refusals.** An untracked launch refused before its boundary (`startJob` arms the ticket and calls `beginLaunch`
  where effects begin) is marked `never_started` and can be retried; one that crossed it, or from a launch path that doesn't mark the
  boundary, is never assumed clean.
- **AC-6 honest text.** A never-started launch without a recorded reason is described as "refused before anything started … Retry it
  by its operation id", never as tracking being off. Replies recorded by the older build (`not_enrolled`, `launchState: never_started`)
  are retryable too.

## Not covered

There is no queue: a handoff refused at the cap is not remembered and started when a slot frees. A person or the lead (e.g. a
scheduled retry) retries it by id, now reliably. Building a server-side wait list would start work later without a live call from the
lead (a new permission question) and is a separate decision.

Tests: `src/server/requests/delivery.test.mjs` ("retrying a launch that never started").
