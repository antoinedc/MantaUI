# Area log: box saturation (server main thread, pollers, opencode DB)

| date | item | cause group | state | note or branch | next step and who |
|---|---|---|---|---|---|
| 2026-12-20 | tracker pass freezes server 15–19 s | per-item event-log reads planned through the wrong index | signed off | PR #2038 @ b12ae9eee; review `2026-12-20-owner-review-tracker-pass-freeze.md` | lead merges + releases, then runs spec §7 live check |
| 2026-12-20 | opencode DB 14 GB, hourly prune failing | no retention on opencode sessions; prune job targets the wrong file and a pattern that matches 0 sessions | triaged | prune script in #2038 does not address it | user decides retention window (review §4, option A), then fix design → @dev |
| 2026-12-20 | seat-retry sweep: unknown-folder entries never forgotten when >15 folders | bookkeeping only (harmless: refused by the past-`next` guard) | changes requested (non-blocking) | #2038 finding 2 | @dev, follow-up |
| 2026-12-20 | B1: freezes not profiled (daily cap); no on-demand profile | profiler rationed by count/clock instead of only by disk | changes requested | branch b1-profiling-with-no-budget @ 90cfb38c2; review `2026-12-20-owner-review-b1-profiling-no-budget.md` | @dev: capture must fail (not hang) once the worker is gone; then @tech-lead round 2 |

## Cause groups
- **Planner picks the kind index for per-item reads** (1): fixed generally (composite index + plan guard over every per-item statement of a pass).
- **opencode store growth** (1): open; needs an age-based retention decision.
- **Freeze attribution rationed** (1): B1 removes every count/clock limit (general); disk is the only limit. Round 1: one blocking defect in the new on-demand path.
