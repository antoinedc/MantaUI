# Owner review: smaller B2 (the box runs the handoff)

VERDICT: SIGN OFF to merge with `handoff-run-1` off. Not ready to switch on (findings 1, 2).
COMMIT: 9b9e5346, base 7b647d6f. Merges cleanly with 71f55625 (iPhone only).
CHECKED: every changed production line; typecheck; full test suite on this head (7,732 + 16,417 passed, 0 failed); real-OpenCode replay on this head 55/55; simulation of the real engine and clear/delete RPCs (`evidence/handoff-smaller-b2/`, model of OpenCode, 600-1500 random runs per row).

| Simulation | Base | Candidate |
|---|---|---|
| Automatic, lost replies, restart | 0 lost or doubled | same outcomes |
| Automatic, 1-8 s per OpenCode call | 585 of 600 hand off | same; cap never fired |
| Automatic, 5% of reads never answer | 158 of 1000 stuck for good | 0 stuck; 158 fail visibly |
| Delete during automatic | 48 of 1000 runs: a held result refused | 0 |
| Clear / delete, no restart | n/a | all settle, at most 5.5 s |

"End never settled" in restart rows is the simulated server dying mid-request. Not proved: real tmux, installed apps.

## Findings
1. **Before switch-on.** Restart while a press is waiting again: the five-minute limit is not re-armed (`engine.mjs` `recover`; `beginRun` skips it because `pauseUntil` is set). A read that never answers then leaves it running, with results held. Reproduced. Only a press reaches it.
2. **Before switch-on.** Restart during writing, and the resume's own first read never answers: `expire` ignores it because the run isn't registered yet. Reproduced. Only a press reaches it.
3. Note. If the first message is unconfirmed and OpenCode then refuses it for good, clear is refused indefinitely. Base is stuck there too (sends refused), but clear was a way out. Needs a vanished successor; a new chat works.
4. Note. Deleting a chat loses a result addressed to it if that result is refused; expected on delete.

## Size
Ignoring re-indentation: 487 added, 77 removed; about 333 lines of engine code. Nothing worth cutting without dropping a fault-table line.

## Busy-lead replay (150 presses per row, simulated)
Prompt every 5 min: 143-148 hand off. Every 2 min: 89-120, the rest a suggestion or visible failure. Results every 2 min: 130-135. None lost or doubled. One re-wait is enough.

## Shared switch gate: close it
What is left needs OpenCode to definitely refuse an already queued prompt. The same prompt is logged and dropped with no handoff involved (`promptDelivery.mjs` `drain`), schedules are deferred, and other senders are refused up front. No separate task.
