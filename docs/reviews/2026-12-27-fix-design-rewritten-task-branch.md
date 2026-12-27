# Fix design: a task that rewrites its branch loses its last commits (2026-12-27)
Reviewed: 245949c153. Choice: the box's copy of a task's branch follows the machine's, also when its history was rewritten.

## Problem and root cause (CONFIRMED)
Commits leave a machine after every tool step. If the agent then amends, rebases or resets, every later delivery is refused:
- on the machine, `src/worker/git.mjs` `deliver` (the two ancestor checks, code `rewritten`);
- on the box, `src/coordinator/workers/bundles.mjs` `receive` (the same rule for the base, the last delivery and the branch tip).
The task still ends "done" with `delivered: false`. A task on the box itself has no such limit.

Both cases, read from their machines' reflogs: one rebased onto the default branch after its base was squash-merged; the other
fast-forwarded to the branch it reviewed (delivered at once), reset to its base, then committed its report.

Records, 24-27 Dec: 9 of 672 runs that ended with commits were undelivered, and in all 9 the new head lacks the base or the last delivery.
Tasks are already told not to amend or rebase (`MACHINE_WHERE`, `delegate.mjs`), so wording doesn't fix it.

**Second effect, real loss.** A follow-up then fails in `checkout` ("gone different ways"): 5 of 5 such failures followed one of the 9.
That failed round never set `t.path`, so `finalDelivery` and `uncommittedOf` (`runner.mjs`) report 0 commits and 0 files, `workLeftOn` is
false and the 7-day keep is replaced by the 4-hour one. One run's last commit is not on the box and its machine is gone
(the deletion by this rule is inferred from the code and the times).

## Options
| Option | Verdict |
|---|---|
| Replace the box's branch when its tip is what this run started from or last delivered | **Chosen.** Covers all shapes, mostly removes code, follow-ups work again |
| Machine merges the old commits back (`merge -s ours`), as the publish error advises | No. A reviewer's branch would record the reviewed feature as merged without its files; a removed secret comes back |
| Save the refused commit under a side ref | No. Another place to look, and follow-ups still fail |
| Stronger prompt | No. Already there |

## Build brief for @dev
Goal: what a task committed last is on the box when it ends, however it got there. Size S, one pull request.
1. `bundles.mjs` `receive`: replace the three ancestor checks with two.
   - Refuse (409) a head that shares no history with `baseSha` (`merge-base` finds nothing).
   - Refuse (409, today's sentence) when the branch exists and its tip is not `baseSha`, not `getDelivered(run.key)`, and not an ancestor of the head: somebody else's commits.
   - Keep `guardBranch`, `stillHolds` and the compare-and-set `update-ref` as they are.
2. `git.mjs` `deliver`: drop the ancestor checks; return early only when the head is where the box already is (the last delivery, else the base; corrected 27 Dec). A 409 carries the server's sentence.
3. `loopback.mjs`: delete the `rewritten` branch of the publish error with its `merge -s ours` advice; a failed delivery says the server's words.
4. `runner.mjs`: when `checkout` fails with `rewritten` (the folder exists and holds commits), `uncommittedOf` returns null, so the machine stays kept 7 days. Any other checkout failure still reports nothing left.
5. Fix the comments that promise "only forward" and "never forced".

Out of bounds: no force push to the forge (publish stays fast-forward only), no new ref, setting, header, state or UI; no change to the prompt, machine sizes or keep times.

Settled:
- The replaced tip stays in the box's reflog, as after a local rebase.
- Two uploads of one run are applied in order and the last wins. The worker sends one at a time.
- **Corrected 27 Dec (owner review):** a task that resets to its base, or before it, sends that position too. The first version said "sends nothing; the box keeps the earlier delivery, as today"; a publish then pushed the dropped commit.
- Images are keyed on the release, so machines get the new worker after the box updates. An old worker with the new box behaves as today.

Tests (node:test; `npm run test:file -- <file>`):
- Add `evidence/2026-12-27-rewritten-branch/rewritten.test.mjs.txt` as `src/worker/rewritten.test.mjs` and list it where the worker tests run. It uses the real machine and box code. Both tests fail today ("the history of task/one was rewritten; nothing was sent").
- Runner: a follow-up whose checkout fails with `rewritten` gives `git.uncommitted` null. Fails today.
- Change on purpose: `git.test.mjs` "a rewritten branch is reported, not forced" and "no longer holds the run's base"; `bundles.test.mjs` "or drop delivered work" (unrelated history still refused) and "two uploads at once" (both accepted, tip is one of the two); the `loopback.test.mjs` rewrite message; the stand-in rule in `testServer.mjs`.
- Must stay green: "a branch somebody else moved on the box is not overwritten", default branch, checked-out branch, stopped task.
Checked on a throwaway copy with steps 1 and 2: the two new tests pass; in `git.test.mjs` and `bundles.test.mjs` only the four named tests change.
Run targeted tests while working and the full check once at the end, on a Freestyle VM.

On return: send the branch to @tech-lead for owner review.
Live check after the box update: start a small cloud task that commits, amends, and ends; its last commit must be the tip of its branch here, and a follow-up must start.

## Not worth a fix
The clean-up retry every 5 minutes when an end commit is missing: log noise, and it goes away with the cause.

## Unverified
Steps 3 and 4 were not tried. The full suite was not run.
