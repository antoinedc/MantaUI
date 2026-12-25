# Owner review: incomplete records, retries with no row (#565, round 4, 2026-12-25)

```
VERDICT A: SIGN OFF. Safe to merge with recovery off.
VERDICT B: one change before the switch: the outside check never opens files (finding 1, #712).
COMMIT: 65afb8be (reviewed against f54a58ce)
UNVERIFIED: full suite, typecheck and lint (Dev's report); the live check's model against the one measured
```

## Findings
1. **BLOCKS THE SWITCH. The check that passed is not the check that runs.**
   - Measured: no file access. Live: it may read the run's folder (`repeatGate.mjs:70`, `outsideCheck.mjs` checkPermissions). The spec's gate, a miss rate shown under 5%, is therefore not met for the live check. A password in an ordinary log can also reach its model (#712).
   - The live check also asks a second time after "unknown". 40 records were "unknown" at first; 30 got their second answer (none turned into "none"), 10 did not. The scorer itself prints "Not final".
   - **What would pass:** no file access, and no second ask, since nothing new can be read. The first answers then are the live behaviour: 0 misses in 60.
2. **Not blocking. Previous findings 1 to 3 are fixed.** Turning off the incomplete-record rule makes 2 tests fail, one with a real worker whose link drops before a send. Turning off the earlier-runs rule makes 3 fail.
3. **For brief 7.** With the switch on, 4 tests in `boxCapabilities.test.mjs` fail: the new capability is in neither the expected list nor the master registry. They pass with it off.

Rare or recoverable, no item:
- A follow-up round keeps the "incomplete" mark, so it may ask once too often. That is the safe side: the gap is still in its history.
- Another task on the item sends and succeeds, the step stays open, and the waiting retry then starts. This is the accepted rule "a later success ends the memory".

## 1. Tests run by the owner, on 65afb8be: all pass

| Tests | Passed |
|---|---|
| Recovery, 7 files | 233 |
| Task engine (`delegate*`), 13 files | 1,035 |
| Machines (`coordinator/runs`), 5 files | 91 |
| Tracker: engine, limits, settle | 361 |
| Routines, 2 files; failure causes | 255 |

Also with the switch on: recovery, tracker engine, routines, four task or machine files, and the feed, count, status and notification tests pass; only finding 3 fails. No failure came from outdated packages.

## 2. Newest run still running
**No realistic path, so no change.**
- My probe confirms Dev's doubt at the guard: it answers "yes" and does not look at what the running run sent.
- The retry does not get that far. Every task a chat, a routine or a continuation starts on the item is marked, and the tracker skips the item while it runs or is queued. Probe: 0 retries started, guard never asked. An unreadable task list also means wait.
- Exceptions: a task for another label can run beside it, but that is another step, not a repeat. A paused task would let the retry start (probe: it did), but nothing in the product calls pause.

## 3. "Some" and the shown amount
**Confirmed in code.**
- "Some" always becomes "ask", for a resume and for a fresh start. Only "none" allows a fresh start; "all" allows only the same session to go on.
- The amount is used in the question, in the message to the lead, and to settle a task as done when "all" matches its brief. None starts a send.
- Records 001 and 010: the person reads "6 of 14 went out; the other 8 may have too", and "Up to 8 may get the same message twice". One behind is covered by those words. The resumed task gets the quotes and the same warning, not a number to continue from.
- Records 002 and 017 have no amount: "Some may have gone out. Run it again?", with "Don't run it" first.

## 4. #712: the check never opens files
**Decision: yes, before the switch.** It closes the leak, makes the measurement valid, and removes code. Cost: a send known only from a log file becomes a question instead of an answer.

### Brief for @dev (S, mostly deletion)
- **Goal:** the outside check judges from the task's calls only, once.
- **Build:** in `outsideCheck.mjs` and `repeatGate.mjs`, always deny everything, use the existing "You have no file access" wording, and refuse any quote that names a file. Delete what this leaves unused: folder choice, hidden paths, file quotes, growing-log check and second ask. Keep the retry when the check could not run, and the 10 min limit.
- **Also:** update the two scripts that use the check (`replay-outside-check.mjs`, `outside-check-containment.e2e.mjs`) and spec section 5.
- **Do not touch:** the prompt's wording for the no-file case, secret removal of calls, the switch.
- **Done when:** a run whose folder exists gives the check no folder and no read permission; a quote naming a real file is "unknown"; "unknown" makes one model call; the 80 prompts are unchanged, byte for byte; recovery tests pass. With only the folder turned off, 4 gate tests fail, all about reading files: replace or remove those.
- **On return:** @tech-lead for owner review. Then #712 can close.

## Briefs 7 and 8 (spec section 15)
- **Brief 7: can start now, with three additions.**
  1. The last commit, which turns recovery on, waits for the change above to be merged.
  2. That commit adds `failure-recovery-1` to the expected list and the master registry.
  3. The full suite runs once with the switch on.
- **Brief 8: can start as written.** The box already sends the word "recovering" and the text it needs.

## After the switch
Live check: the first ten outside checks in the box's log. Each shows a verdict, no fresh start follows anything but "none", and the model used is noted against the measured one.
