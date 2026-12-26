# Smaller B2: base vs candidate

Brief: [fix design](2026-12-25-fix-design-handoff-smaller-b2.md). Base: `7b647d6f` (main). Candidate: this branch. Box side only; `handoff-run-1` is not advertised and no app sends `start`.

## Behaviour

| Case | Base | Candidate | Checked by |
|---|---|---|---|
| Hand off, idle or mid-turn, with `start` | a card to review | the box writes and switches | `engine.run.test.mjs`, `shell-relay.e2e.mjs` |
| Two presses | two records | one run, one opening message | `engine.run.test.mjs` |
| Stopped or failed turn; create without `start`; Retry | a card | a card | `engine.run.test.mjs`, `thread.test.mjs` |
| Another app, a schedule, a webhook send during writing | runs in the current chat | same, once; the run writes again once, then leaves a suggestion | `rpc.handoffRun.test.mjs`, `shell-relay.e2e.mjs` |
| Box result during writing | held for an automatic handoff | same, also for a press | `shell-relay.e2e.mjs` |
| Writer or transcript read never answers | stays running | ends after five minutes | `engine.run.test.mjs`, `wiring.test.mjs` |
| Restart during writing | failed or a card | resumed once, or a visible failure | `engine.run.test.mjs` |
| Clear / delete during a handoff | the handoff could go on | it ends first, or the request is refused once the first message may be out | `rpc.handoffRun.test.mjs` |
| Replaced chat with an open card | kept asking for the user | mark retired, card still answerable | `streamInterp.test.mjs`, `engine.run.test.mjs` |

## Also applies to automatic handoffs

The five-minute limit, the clear/delete exclusion and `paused: true` on the running row. No app reads the row yet.

## Deviations from the brief

- Size: 524 production lines added, 114 removed (estimate 260–360 touched). Most of it is `engine.mjs`: the estimate did not cover restart re-checks, deadline handling at each await of a start, and clear/delete. About 40 lines each way are a re-indent of the held-queue drain.
- A second caller of the held-queue drain now waits for the one under way (a delete must not go on before held results are posted).
- A press waiting on a turn whose end was never heard becomes a suggestion after two idle maintenance checks.
- Checks ran on the job's own machine, not a Freestyle VM.
- The handoff area log is not on this branch and was not updated.

## Not verified

- Released desktop and iPhone apps (only the RPCs and routes they call); cold or reconnecting old clients.
- A send racing a clear or delete.
- The busy-lead replay the brief asks for before sign-off.
- Routine "send to chat" and a delegate report through their own engines (their entry points `opencode:prompt` and `admitSynthetic` are tested).
- `index.mjs` wiring of the retired marks, and the abort signal on the inbox read.
- One-press restarts after the opening message was accepted or the link saved (only the existing tests for those cuts).
- The OpenCode replay was last run before rebasing onto `7b647d6f`, which touches no handoff code.

## Before `handoff-run-1` can be advertised

1. The shared switch gate. Main now refuses a sender during a switch (`51b3424f`). Left: a message already accepted into the delivery queue that OpenCode definitely refuses during a switch is reported and dropped (`src/server/handoff/AGENTS.md`). The brief's repeated-ID and lost-response cases were not reproduced separately here; `engine.switch.test.mjs` passes.
2. The busy-lead replay and the items above, then owner review.
3. Add the capability to `boxCapabilities.mjs`; app UI (D2 / I2).
