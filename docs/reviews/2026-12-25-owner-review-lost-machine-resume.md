# Owner review: last recovery fixes (#565, round 3, 2026-12-25)

```
VERDICT: safe to merge with recovery off. CHANGES before the switch.
COMMIT: 8ae62e57, merged with main 85df80c0 as 2bc330bb (whole tree identical to 8ae62e57)
UNVERIFIED: every test claim of Dev's (nothing re-run); finding 1 is from code, not reproduced
```
My probe with a real engine did not work: first run never linked its worker, the second command was refused by the shell permission. No result from it.

## Findings
1. **BLOCKS THE SWITCH. A lost machine's record can be incomplete, and the check doesn't know. Gap in the design (my build point 3), not the build.**
   - A machine keeps working while its link is down; what it did then never reaches the box if it is lost. Blocks not arrived are left out silently (`records.mjs` joinRecords).
   - The coordinator marks every such result `complete: false` (`runReducer.mjs` finish). `delegate.mjs` remoteResult never reads it. `repeatGate.mjs` answers "yes" when the part it has holds only harmless tools.
   - Live today; this branch narrows it and doesn't widen it. Rare: no lost machine in 1,875 stored results (last review's count). Damage: a silent repeat.
2. **BLOCKS THE SWITCH. A retry with no record whose newest run was stopped, lost or still running** gets no row from the ledger, so only the last run is checked; an earlier send can repeat unannounced. From code. Very unlikely. Design gap (build point 4 assumed a failed newest run).
3. **Should.** The failure text says "opencode stopped before it finished": not that a machine was lost, nor that something may have gone out.

Trade in point 3: right. More lost-machine runs are reported, not repeated. Box restarts keep the old check (`offBox` is false for box and local-worker runs). The S2 line runs only with recovery on, and once: fine.

## Brief for @dev (S)
1. Keep `complete: false` on the job; for such a run the gate's whole-record read never answers "yes" or "done": it answers "ask", "part of its record never reached the box". Complete engine-lost runs still resume.
2. No row after the ledger tried: check every earlier run of the item, or answer "ask" and tell the person.
3. Say in the failure that the machine was lost and what may have gone out.
Tests: a real worker whose link drops before a send, then is lost; engine-lost with a complete record resumes; one per newest-run state in 2.
On return: @tech-lead, who also runs the suites not run here.
