# Handoff · owner log

| Date | Item | Cause group | State | Evidence | Next |
|---|---|---|---|---|---|
| 2026-12-25 | B1 box thread | Thread identity and destructive scope | Merged, whole delete excluded | [B1 round 2](2026-12-25-owner-review-handoff-b1-r2.md); main `ec45c1dd14` | B3 parked |
| 2026-12-25 | B2 box run | Admission lifecycle, destructive race, liveness, stable identity, cross-source ordering | Changes requested | First owner review on `owner-review-handoff-b2-box-side`, candidate `861f4a925d` | Round two below |
| 2026-12-25 | B2 box run, round two | Held admission and recovery (2), destructive scope (1), liveness (1), routine settlement (1), contract fixture (1) | Changes requested | [Round two](2026-12-25-owner-review-handoff-b2-r2.md), candidate `c9c7280956` | Hold merge/release; lead sends bounded fix brief, then owner re-review |
| 2026-12-25 | Smaller B2, replaces rejected build | Do not take new ownership of prompts during writing; preserve a separate shared-switch release gate | Specced | [Replacement design and brief](2026-12-25-fix-design-handoff-smaller-b2.md) | Confirm visible behavior; build from main; return to owner review |
| 2026-12-26 | Smaller B2, built | Liveness after a restart (2 misses, press only) | Signed off to merge, capability off | [Owner review](2026-12-26-owner-review-handoff-smaller-b2.md), candidate `9b9e5346`; shared switch gate closed | Lead merges, live check; @dev fixes the two misses before `handoff-run-1` |
| 2026-12-26 | Smaller B2, restart fixes | Liveness (idle check without a limit) and destructive race (clear during a resume with written text), press only | Signed off to merge, capability off; one small fix before switch-on | [Owner review](2026-12-26-owner-review-handoff-restart-fixes.md), candidate `3bff77a7` | Lead merges; @dev builds the brief in the review, back to owner review; then the live check, then `handoff-run-1` |
| 2026-12-26 | Idle check limit, clear during a resume | Liveness and destructive race, press only | Signed off to merge, capability off | [Owner review](2026-12-26-owner-review-handoff-idle-check.md), candidate `a26ad03a` | Lead merges, then the live check, then `handoff-run-1` |

General improvements verified in round two: durable journal for writing, stable held IDs, a deadline once writing starts, native result wake coordination. Open misses arise at the durable acceptance/settlement boundary and destructive operations, not from any one conversation.
