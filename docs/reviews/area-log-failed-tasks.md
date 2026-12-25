# Area log: failed tasks and recovery (owner: tech-lead)

| date | item | cause group | state | note or branch | next step and who |
|---|---|---|---|---|---|
| 2026-12-25 | #565 one guard before every fresh start | what was sent is forgotten | signed off to merge switched off; changes before the switch | `19325803`; `2026-12-25-fix-design-one-sure-fresh-start.md`, `2026-12-25-owner-review-one-sure-fresh-start.md` | lead merges; @dev builds the review's section 4; then the measurement |

## Cause groups

- **What a run sent is forgotten.** Row-to-row copying: fixed by 19325803 (general). "Same session" that is a new conversation, and a retry with no record: open.
- **A marked task goes silent** (three cases): open.

Review rule: "same session" is not "same conversation". Check where the continued run really goes.
| 2026-12-25 | #565 last recovery fixes, round 3 | repeats after a fresh start | changes requested (mergeable switched off) | 2026-12-25-owner-review-lost-machine-resume.md, 2bc330bb | @dev: incomplete machine record; retry with no row. Tests not re-run by owner |
