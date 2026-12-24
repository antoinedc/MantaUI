# Fix design: a resumed tracker task keeps its right to close its step (#425) (2026-12-24)

By @tech-lead. Reviewed: `origin/main` e332a9fe70. Follow-up to #66 (PR #2198).
**Choice: the tracker records the task's final session when the task ends, and the launch row is trusted only when the task list no longer has that task.**

## Problem and root cause: CONFIRMED (both halves reproduced with throwaway tests, not committed)

A Resume keeps the task but gives it a new session (`delegate.mjs:9140`). The tracker's launch row keeps the session minted at launch: nothing ever updates it for the same task (`dispatch.session_id`, `engine.mjs:596`). #66 made that row the fallback for "who handles this step" (`roundOfSession`, `engine.mjs:1413`; `agents.mjs:9690`). Two failures follow:

1. **The right session is refused.** Task ends in the new session, its record is pruned: `roundOfSession(new)` is null, `roundOfSession(old)` is open.
2. **The retired session is accepted, and sooner than #425 says.** The fallback runs whenever no record has the calling *session*, even if the list still has the *task* under its new session. With the record present and naming the new session, the old one was bound as the late handler while the task was running and after it was done. It could close the step under the task doing the work. The existing "retired session" test misses this because it wires no launch row.

A paused task's own session is also bound as "late", though its task has not ended (same cause; before #66 it was refused).

**How often:** no occurrence found in the live store (read-only, 2026-12-24). 0 of 287 recorded handler ends with an open step, and 0 of 1,699 tracker runs with a known session, had a session other than the launch row's. A latent fault, not a current source of held items. No backfill needed.

## Options

| Option | Right? | Cost | Verdict |
|---|---|---|---|
| A. Write the final session on the row when the task ends + let the task record win while it exists | Both halves; also a session replaced by a handoff or a machine while the task ran | One column in an existing write, one check; no new read | **Chosen** |
| B. Write the session on Resume | A refused Resume puts the old session back, so it needs an undo; misses other session changes; new link from tasks to tracker | Higher | Rejected |
| C. Read the session from the run table | It follows a Resume, but not every later session change; 1,728 older tracker runs have none and 256 launch rows have no run | Needs a fallback, so two sources again | Rejected |
| D. Read it from the "handler owes a next step" event | Only written when a task ends well with its step open | Partial | Rejected |

Cost at 10x is unchanged: no extra query, call or model use. No outside tool applies.

## Build brief for @dev

- **Goal:** after a pause and Resume, only the task's current session can close its step, before and after the task record is pruned.
- **Read first:** this note; `src/server/tracker/AGENTS.md` (Callers); `engine.mjs` `jobEnded`, `roundOfSession`; `agents.mjs` `bindTrackerCaller`.
- **Build 1, `jobEnded`:** in the transaction that sets the row `ended`, also set `session_id` to the ended record's `childSessionID` (keep the present value when it has none). It must come before the retry / plan-limit branches, which mint a new session and must still win.
- **Build 2, `bindTrackerCaller`:** use the launch row only when the loaded task list has no record with the row's `jobId`. If it has one, that record decides, and the call falls through to the existing checks.
- **Docs:** one sentence in the Callers bullet of `src/server/tracker/AGENTS.md`, and the comment on `roundOfSession`.
- **Out of bounds:** pause / Resume itself, retention, the rights table, the refusal sentences, schema, backfill, any control or setting.
- **Settled:** a paused task's session can't close the step until it is resumed (as before #66). The retired session gets the existing "isn't connected" refusal.
- **Done when (tests):**
  1. Engine: ends in a new session: the row names the new one, the old names nothing, for `done`, `failed` with no retry left, and `stopped`.
  2. Engine: a retried end and a plan-limit end still carry freshly minted ids; an end reported twice changes nothing; an end with no session keeps the row's.
  3. Caller, launch row wired and naming the old session: old session refused while the record is `running`, `paused` or `done` under the new one; a `paused` record with the same session is refused too.
  4. End to end on the real engine: launch, session replaced under the same task, end, record removed: the new session closes its step with a next label; the old one is refused.
  5. Independent case: a never-resumed handler still closes its step after pruning (the #66 tests stay green, unedited).
  6. `scripts/tracker-late-binding-gate.mjs` on a copy of the live store gives the same totals on base and branch for the same dates. It holds no resumed task, so it proves "nothing else moved", not the fix.
- **Checks:** related test files while iterating; one full check at the end on a Freestyle VM.
- **On return:** send the branch to @tech-lead for review. **Size: S.**

## After merge (live check)

On a box with the release: pause a tracker task, Resume it, let it finish, and confirm the step is closed by the resumed session with no "isn't connected" refusal in the log. The pruned-record half is covered offline unless the record happens to be gone.

## Decisions for the user

None: no new control or step.

## Unverified / left out

- Whether a retired session can really wake after a pause (for example from a command it left running) was not reproduced; the check holds either way.
- A session replaced after its task ended and before the late call is refused, not mis-bound. Not seen; not covered.
