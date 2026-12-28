# Area log: disk use and task leftovers (owner: Tech Lead)

Fix design: `docs/reviews/2026-12-22-fix-design-no-trash-left-behind.md`, briefs B1 to B8.

| date | item | cause group | state | note or branch | next step and who |
|---|---|---|---|---|---|
| 2026-12-22 | B1 undo copies of deleted folders (#197) | OpenCode data never removed | specced | 6,409 stores, 7.5 GB, +0.46 GB/day | lead launches @dev; on return @tech-lead |
| 2026-12-22 | B2 folder goes at the real end of work (#275, #344, #237) | end judged too early, once | specced | from `004227ede`; after #248's review | lead launches @dev; on return @tech-lead |
| 2026-12-22 | B3 one scratch place per task (#116, #205) | scratch has no owner | specced | do not merge `116-rebuild-scratch-sweeper-onto` | after B2 |
| 2026-12-25 | B4 unsaved work kept as a git reference (#642) | whole folder kept for small changes | signed off | `91470d7e`; review `2026-12-25-owner-review-kept-work.md` | #415 lands first, then merge as the review says; then live check |
| 2026-12-28 | B5 history archive, PR 2 the mover (#93), round 2 | OpenCode data never removed | signed off if the lead's two measurements hold | a6715fb8; `2026-12-28-owner-review-history-mover-pace-2.md`: the four changes are met | lead checks the numbers, merges, then the live check |
| 2026-12-28 | B5 history archive, PR 2 the mover (#93), speed test at the dev box's disk speed | OpenCode data never removed | changes requested | f1a98988; `2026-12-28-owner-review-history-mover-pace.md`: moves nothing as built, freezes chats up to 14.9 s by day, one query can use up the memory | lead launches @dev on section 6; on return @tech-lead |
| 2026-12-24 | B5 history archive (#93), replaces the 30-day limit (user: keep every conversation) | OpenCode data never removed | specced | `2026-12-24-fix-design-history-archive.md`, brief `2026-12-24-dev-brief-history-archive.md`; 2.1x smaller, +0.25 GB/day instead of 0.53 | lead launches @dev on PR 1; on return @tech-lead |
| 2026-12-22 | B6 room before a start (#58) | no budget | specced | takes the size check of #2048 | after B3 |
| 2026-12-22 | B7 smaller task checkouts (#138) | tasks get data they don't need | specced | Envie 920 to about 211 MB | after B4 |
| 2026-12-22 | B8 this box's scripts (#140, #195) | box scripts | specced | Leasebot and shared repositories | any time; retention part after B4 |

## Cause groups
- End judged too early, once: 63 of 72 kept finished tasks still had a command running.
- Launches that never started keep a folder: 76 records.
- OpenCode data never removed: history +0.51 GB/day, undo copies +0.46 GB/day.
- Scratch has no owner: `/tmp/opencode` and `/tmp`, several GB a day.
- Earlier fixes in the area: #2008, #2102, #2105, #2138 (sweeps by age: narrow, always late); #1953 (temp sweep: general, not on by default).
