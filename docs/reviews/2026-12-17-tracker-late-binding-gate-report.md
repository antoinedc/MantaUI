# Gate report: a tracker handler binds from the tracker's own launch row (#66), 17 Dec 2026

Script: `scripts/tracker-late-binding-gate.mjs`. Design: `docs/reviews/2026-12-16-fix-design-tracker-handler-loses-connection.md` (acceptance 3).

**What it does.** Copies the live tracker store (nothing live is opened for writing) and runs the real tracker engine on the copy. OpenCode's history (13 GB, too big to copy) is opened read-only in place and read by session id. For every launch row it finds the tracker calls refused with "This session isn't connected to the tracker" after the box recorded the task's end (8 Dec to 17 Dec 00:00 UTC) and replays each through the binding the box now uses: the row of the session (`roundOfSession`), the verified calling agent against the row's handler, and whether the round was open at the call's time. Only counts are printed.

**Result (17 Dec 2026, ~19:00 UTC; the design's counts were 140 and 106 on 16 Dec, the data has grown since):**

```
Window 2026-12-08 … 2026-12-17; 1354 launch rows with a session; history read-only, store copied.
"isn't connected" refusals in those sessions: 153 (10 before the box recorded the task's end, left out; 0 outside the window)
after the recorded end: 143, in 93 sessions
    88 calls,  61 sessions: tracker_label: BINDS as the late handler
    20 calls,  20 sessions: tracker_comment: falls through / another agent
    19 calls,  17 sessions: tracker_label: the round was already closed at that time — falls through (as designed)
     6 calls,   6 sessions: tracker_file: falls through / another agent
     5 calls,   5 sessions: tracker_file: refused with the "task has ended" sentence (late handlers close their step only)
     3 calls,   3 sessions: tracker_other: refused with the "task has ended" sentence (late handlers close their step only)
     1 calls,   1 sessions: tracker_comment: refused with the "task has ended" sentence (late handlers close their step only)
     1 calls,   1 sessions: tracker_suggest: falls through / another agent
tracker_label after the end: 107; would bind: 88

GATE PASSED
```

- Every `tracker_label` from the round's own handler while its round was open binds (88 of 107). The other 19 came after the round had been closed (a later label already moved the item on); they fall through, as designed.
- The 36 calls that are not `tracker_label` stay refused (decision 1 of the design: a finished handler closes its own step only). 9 of them now get the "Your task for #N has ended; you can still close your step with tracker_label" sentence; the other 27 are from another agent in that session or came after the round was closed, and keep the old sentence.
- Not seen by this script: calls from a session a retry has since retired (the row names a newer session; that is the rule, so none of them would bind either). The 10 refusals before the recorded end are the design's open hypothesis and are not chased here.
- The gate checks the replay of the row, agent and round-open rules; the engine's own checks inside `label` (round still open in the transaction, the hold on the item) are covered by `engine.test.mjs`.
- Re-run on 2026-12-22 after rebuilding the change onto main `ee702dae` (same window, live store copy, now 3306 launch rows): the same 153 / 143 refusals and the same 88 of 107 `tracker_label` calls bind. GATE PASSED.
