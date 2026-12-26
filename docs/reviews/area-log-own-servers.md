# Area log: own servers (owner: Tech Lead)

Spec `docs/superpowers/specs/2026-12-24-own-servers.md`; build decisions `2026-12-25-tech-review-own-servers.md` (it wins where they differ).

| date | item | cause group | state | note or branch | next step and who |
|---|---|---|---|---|---|
| 2026-12-25 | #486 PR 1 "Safe to join" (with #674) | new feature | changes requested, round 2 | `2026-12-25-owner-review-own-servers-pr1-round2.md` (after `…-pr1.md`); read at d143eb97 | @dev round 3 is running; five changes in the round 2 note; machine runs need someone with the VM key; on return @tech-lead |
| 2026-12-25 | #486 PR 1, real-server checks | new feature | merged (da2bbc0b), live unverified | `2026-12-25-owner-review-own-servers-pr1-round4.md`; 0b88d5fa54 | after the release, the live check in its section 5 (lead) |
| 2026-12-25 | M1 verdict (tasks on separate machines) | milestone | passed with named limits | `2026-12-25-m1-verdict.md`; two runs, 10 of 10 each; the 23 Dec bugs 1 and 2 fixed (f73f202d1b), 3 softened (7ca290659c) | PR 2 no longer waits for it |
| 2026-12-25 | #486 PR 2 "Tasks on one server" | new feature | specced, brief ready | `2026-12-25-m1-verdict.md`, section 5 (includes the additions of both PR 1 reviews) | lead launches @dev once PR 1 is on main; on return @tech-lead |
| 2026-12-25 | #486 PR 2 "Tasks on one server" | new feature | changes requested; safe to merge switched off | `2026-12-25-owner-review-own-servers-pr2.md`; 33aac6a809 | joins branch merges first; @dev: five changes and three machine runs, before the 10 real tasks; on return @tech-lead |
| 2026-12-25 | #486 PR 2 "Tasks on one server", round 2 | safety proof differs from actual task; reboot loses in-memory state | changes requested; not signed off | `2026-12-25-owner-review-own-servers-pr2-round2.md`; c078b29823 | lead: boundary fixes and separate restart work; fake-only Ubuntu/Debian evidence outstanding; on return @tech-lead |
| 2026-12-25 | #486 PR 2 "Tasks on one server", round 3 | boot activation can precede login; quick reboot does not continue on server | changes requested; not signed off | `2026-12-25-owner-review-own-servers-pr2-round3.md`; 7421037d37 | lead: close reboot ordering and prove same-workspace continuation; on return @tech-lead |
| 2026-12-25 | #486 PR 2b "Tasks survive a reboot" | boot activation can precede login (fixed, general); same-server continuation (already worked, round 3 finding withdrawn) | signed off for merge switched off | `2026-12-25-owner-review-own-servers-pr2b.md`; 323e8861f1 | lead merges; before the first real task: one machine run (start record, port attack with a login, cause after a failed safety check); then @tech-lead |
| 2026-12-25 | #486 joins under way, box restart, repair lockout (contract points 6 to 8) | the two sides disagree | brief sent | `2026-12-25-fix-design-own-servers-joins-and-restart.md` | @dev, small PR of its own, before PR 3; then @tech-lead |
| 2026-12-25 | #486 PR 3 choice, PR 4 screen | new feature | specced | PR 3 after 10 real tasks compared with the box | after PR 2 |
| 2026-12-25 | A paused task machine missed four wakes in a row | A failed step leaves a dead end | changes requested, round 1 | `2026-12-25-owner-review-machine-wake.md` (design: `2026-12-25-fix-design-machine-wake.md`); read at 234927f2 | @dev: a machine whose delete failed is never paused again; on return @tech-lead |
| 2026-12-25 | #486 pilot: the first real task, then the 10 | the test switch applies to the whole box | runbook and brief ready; the four machine checks passed (736a2d0e) | `2026-12-25-runbook-own-server-pilot.md`, `2026-12-25-dev-brief-own-servers-pilot-gate.md` | @dev builds the gate; on return @tech-lead; then the lead runs the pilot. PR 3 also: a server whose walls fail gets no task, and that is the cause named |
| 2026-12-25 | #486 pilot gate: only marked tasks go to the server | the test switch applies to the whole box (fixed for the pilot, removed by PR 3) | signed off | `2026-12-25-owner-review-own-servers-pilot-gate.md`; af897cc4 | lead merges, updates the box, then runs the pilot from the runbook. PR 3 also: a queued Claude task is offered to the server at once; a cut round keeps its branch name |
| 2026-12-25 | #486 pilot: the project's packages did not install | the install is chosen without asking which lock file is in use or whether its tool exists | specced, brief ready | `2026-12-25-fix-design-own-servers-install.md`; pilot sections 1 to 5 passed | lead launches @dev; on return @tech-lead; merges after 1.6.0, then the five pilot steps, then the ten tasks |
| 2026-12-25 | #486 a project's packages install, a failed install is told | the install is chosen without asking which lock file is in use or whether its tool exists (fixed, general) | signed off | `2026-12-25-owner-review-own-servers-install.md`; e5e6035613 | lead merges after 1.6.0; then the five pilot steps of the design; then the ten tasks |
| 2026-12-26 | #486 pilot: a marked task fell back to the box, "no machine within 20 s" | a rule made for Freestyle applied to a user's server (fixed, general) | signed off | `2026-12-26-owner-review-own-servers-task-time.md`; 2525365531 | lead merges, updates the box, runs the five pilot checks, then the ten tasks |

## Cause groups

| Cause | Count | Cases |
|---|---|---|
| A step that fails or is cut leaves the two sides disagreeing | 10 | cleanup dropped before Node starts; cleanup that fails when a download fails; uninstall during an update; credential replaced before the repair ends (box side, fixed); new credential saved before the repair ends (server side); a removed server added again taken for a repair; **open:** row before the first call; row for a cut join; silence after a box restart taken for a lost server; old credential ended by the repair's download |
| A failure hidden from the person or the box | 4 | reason read from the wrong output; poll blocked by the update's preparation; **open:** a failed install told to nobody (brief ready); an install that fails at a task's start (PR 3) |
| Proven only on the prepared machine | 2 | libatomic missing on stock servers; **open:** no compiler for native packages |
| The install is chosen by file name only | 1 | an old `bun.lock` beside the npm one in use (brief ready) |
| Root trusts what it unpacked | 1 | archive owners kept |
| A safety check run under other conditions than the real thing | 1 | walls proven without the name-server exceptions a task gets |
| A rule made for the box or Freestyle applied to a user's server | 3 | Freestyle's 20 s limit on making a workspace (fixed); a refused placeholder taken for a dead login; a Freestyle task's follow-up sent to the server |
