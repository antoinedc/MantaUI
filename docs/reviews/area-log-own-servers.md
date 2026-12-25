# Area log: own servers (owner: Tech Lead)

Spec `docs/superpowers/specs/2026-12-24-own-servers.md`; build decisions `2026-12-25-tech-review-own-servers.md` (it wins where they differ).

| date | item | cause group | state | note or branch | next step and who |
|---|---|---|---|---|---|
| 2026-12-25 | #486 PR 1 "Safe to join" (with #674) | new feature | changes requested, round 2 | `2026-12-25-owner-review-own-servers-pr1-round2.md` (after `…-pr1.md`); read at d143eb97 | @dev round 3 is running; five changes in the round 2 note; machine runs need someone with the VM key; on return @tech-lead |
| 2026-12-25 | #486 PR 1, real-server checks | new feature | merged (da2bbc0b), live unverified | `2026-12-25-owner-review-own-servers-pr1-round4.md`; 0b88d5fa54 | after the release, the live check in its section 5 (lead) |
| 2026-12-25 | M1 verdict (tasks on separate machines) | milestone | passed with named limits | `2026-12-25-m1-verdict.md`; two runs, 10 of 10 each; the 23 Dec bugs 1 and 2 fixed (f73f202d1b), 3 softened (7ca290659c) | PR 2 no longer waits for it |
| 2026-12-25 | #486 PR 2 "Tasks on one server" | new feature | being built (job_645e0faa) | M1 passed with named limits (PR #2341); three additions in the PR 1 review, section 4, and one in round 4, section 3 point 2 | on return @tech-lead |
| 2026-12-25 | #486 joins under way, box restart, repair lockout (contract points 6 to 8) | the two sides disagree | signed off, not merged | `2026-12-25-owner-review-own-servers-joins-and-restart.md`; 76049a3f | lead merges; then PR 3 takes finding 1 (a failed save at the first call), PR 2 takes finding 2 (address before proof) |
| 2026-12-25 | #486 PR 3 choice, PR 4 screen | new feature | specced | PR 3 after 10 real tasks compared with the box | after PR 2 |
| 2026-12-25 | A paused task machine missed four wakes in a row | A failed step leaves a dead end | changes requested, round 1 | `2026-12-25-owner-review-machine-wake.md` (design: `2026-12-25-fix-design-machine-wake.md`); read at 234927f2 | @dev: a machine whose delete failed is never paused again; on return @tech-lead |

## Cause groups

| Cause | Count | Cases |
|---|---|---|
| A step that fails or is cut leaves the two sides disagreeing | 12 | cleanup dropped before Node starts; cleanup that fails when a download fails; uninstall during an update; credential replaced before the repair ends (box side, fixed); new credential saved before the repair ends (server side); a removed server added again taken for a repair; fixed in 76049a3f (general): row before the first call; row for a cut join; silence after a box restart taken for a lost server; old credential ended by the repair's download; **open:** a first call whose save fails; a repair's address stored before it is proven (PR 2) |
| A failure hidden from the person or the box | 2 | reason read from the wrong output; poll blocked by the update's preparation |
| Proven only on the prepared machine | 1 | libatomic missing on stock servers |
| Root trusts what it unpacked | 1 | archive owners kept |
