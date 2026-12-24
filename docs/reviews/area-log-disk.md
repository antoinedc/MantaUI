# Area log: disk use and task leftovers (owner: Tech Lead)

Fix design: `docs/reviews/2026-12-22-fix-design-no-trash-left-behind.md`, briefs B1 to B8.

| date | item | cause group | state | note or branch | next step and who |
|---|---|---|---|---|---|
| 2026-12-22 | B1 undo copies of deleted folders (#197) | OpenCode data never removed | specced | 6,409 stores, 7.5 GB, +0.46 GB/day | lead launches @dev; on return @tech-lead |
| 2026-12-22 | B2 folder goes at the real end of work (#275, #344, #237) | end judged too early, once | specced | from `004227ede`; after #248's review | lead launches @dev; on return @tech-lead |
| 2026-12-22 | B3 one scratch place per task (#116, #205) | scratch has no owner | specced | do not merge `116-rebuild-scratch-sweeper-onto` | after B2 |
| 2026-12-22 | B4 unsaved work kept as a git reference | whole folder kept for small changes | specced | after "Failed tasks, brief 3" merges | after B3 |
| 2026-12-22 | B5 history limit (#93) | OpenCode data never removed | specced, tech check done | flat at about 15 GB with 30 days | after B1; user decision on 14 days open |
| 2026-12-24 | B5 history limit (#93) | OpenCode data never removed | tech check complete, brief ready | `2026-12-24-tech-check-history-retention.md`: size matters more than pace; three protections missing; +0.53 GB/day | lead launches @dev; on return @tech-lead |
| 2026-12-22 | B6 room before a start (#58) | no budget | specced | takes the size check of #2048 | after B3 |
| 2026-12-22 | B7 smaller task checkouts (#138) | tasks get data they don't need | specced | Envie 920 to about 211 MB | after B4 |
| 2026-12-22 | B8 this box's scripts (#140, #195) | box scripts | specced | Leasebot and shared repositories | any time; retention part after B4 |

## Cause groups
- End judged too early, once: 63 of 72 kept finished tasks still had a command running.
- Launches that never started keep a folder: 76 records.
- OpenCode data never removed: history +0.51 GB/day, undo copies +0.46 GB/day.
- Scratch has no owner: `/tmp/opencode` and `/tmp`, several GB a day.
- Earlier fixes in the area: #2008, #2102, #2105, #2138 (sweeps by age: narrow, always late); #1953 (temp sweep: general, not on by default).
