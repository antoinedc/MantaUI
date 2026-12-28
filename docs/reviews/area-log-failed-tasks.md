# Area log: failed tasks and recovery (owner: tech-lead)

| date | item | cause group | state | note or branch | next step and who |
|---|---|---|---|---|---|
| 2026-12-25 | #565 one guard before every fresh start | what was sent is forgotten | signed off to merge switched off; changes before the switch | `19325803`; `2026-12-25-fix-design-one-sure-fresh-start.md`, `2026-12-25-owner-review-one-sure-fresh-start.md` | lead merges; @dev builds the review's section 4; then the measurement |
| 2026-12-25 | #565 last recovery fixes, round 3 | repeats after a fresh start | changes requested (mergeable switched off) | 2026-12-25-owner-review-lost-machine-resume.md, 2bc330bb | @dev: incomplete machine record; retry with no row. Tests not re-run by owner |
| 2026-12-25 | #565 incomplete machine records, retry with no row, round 4 | repeats after a fresh start | signed off to merge switched off; one change before the switch | 65afb8be; 2026-12-25-owner-review-recovery-round4.md | lead merges; @dev: the outside check never opens files (#712), then owner review |
| 2026-12-25 | #712 the outside check opens no files, round 5 | repeats after a fresh start | signed off | 340d2ded; 2026-12-25-owner-review-outside-check-no-files.md | lead merges, closes #712; brief 7's last commit may then turn recovery on |
| 2026-12-25 | #565 desktop screens, brief 7 | recovery screens | signed off to merge switched off; the switch waits for the question's context | c190df54; 2026-12-25-owner-review-recovery-desktop.md | lead merges (main's `delegate.mjs`); @dev: box sends the context of a failure question, then owner review, then the switch-on commit |
| 2026-12-25 | #565 the failure question opens to show why | recovery screens | signed off to merge switched off; the switch waits for "Send the rest" on a routine | dd209a29; 2026-12-25-owner-review-failure-question-context.md | lead merges; @dev: the review's brief, then owner review, then the switch-on commit |
| 2026-12-25 | #565 wording of the recovery screens | recovery screens | signed off to merge switched off; nothing here blocks the switch | 4aaee61a; 2026-12-25-owner-review-recovery-wording.md | lead merges that commit alone; the switch waits for "Send the rest" (job_597768d8), then the switch-on commit of this review |
| 2026-12-25 | #565 "Send the rest" for a cut-off routine run | recovery screens | signed off to merge switched off (review 06ef3ad3, on its own branch) | 04e6ef9b, here as d9262a4f | lead merges with the next row; one real continue before the switch |
| 2026-12-25 | #565 no "Send the rest" for a run on another machine | what was sent is forgotten | signed off to merge switched off; the switch waits for one sentence in the message to the lead | a29cfedc; 2026-12-25-owner-review-no-rest-on-machine.md | lead merges both; @dev: that review's brief; then the real continue, the screen look and the switch-on commit |
| 2026-12-25 | #565 no "failed" notification while recovering; two overlapping failures of one item | one record per item | signed off to merge switched off; the switch waits for one small ledger change | f6a3d3fb; 2026-12-25-owner-review-no-failed-notification.md | lead merges; @dev: that review's brief, then owner review, then the switch-on commit |
| 2026-12-25 | #565 two overlapping failures counted once; the quiet routine notifies | one record per item | signed off to merge switched off; the switch waits for one change of about five lines | 6406dd3f; 2026-12-25-owner-review-overlapping-failures.md | lead merges; @dev: that review's brief, then owner review with the switch-on commit |
| 2026-12-25 | #565 what the person closed stays closed; the switch-on | one record per item | signed off, switch-on included | 6217fc2e, a3fbcc10; 2026-12-25-owner-review-closed-stays-closed.md | lead merges both, then the live check of the overlapping-failures review: first hour, then daily for 7 days |

## Cause groups

- **What a run sent is forgotten.** Row-to-row copying: fixed by 19325803 (general). "Same session" that is a new conversation, an incomplete machine record, and a retry with no record: fixed by 65afb8be (general).
- **One record per item.** Two overlapping failures replace each other at every pass: fixed by 6406dd3f (open records) and 6217fc2e (records the person closed, or proven done). Other work's success on a shared item closes a routine's failure unsaid: accepted, none seen in 22 failures.
- **A marked task goes silent** (three cases): open.

Review rule: measure the check exactly as it runs live (same access, same number of asks).
Review rule: "same session" is not "same conversation". Check where the continued run really goes.
Review rule: run each approved case as the kind of work it is drawn with (a routine, not only a task).
Review rule: when an option is removed because it isn't safe, check what the way left to the user does.
Review rule: run every per-item rule with two tasks of one item that overlap, over several passes.
Review rule: when a rule compares with the open record, run it again after the record is closed, for every way it can close.
