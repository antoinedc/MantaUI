# Owner review: cloud launches get 30 s and say where the time went (2026-12-26)

```
VERDICT: SIGN OFF. It can merge to main and go on this box.
COMMIT: 8d6eb3de (7 files), design 2026-12-26-fix-design-launch-limit.md section 4
UNVERIFIED: the full suite and typecheck (CI); a real cloud launch; reading this box's live log (refused to me)
CHANGES: none
```

## Commits to ship, in order
1. PR #2391 is on main already (10063ad2dc), as one squashed commit.
2. **8d6eb3de alone, cherry-picked onto main.** It applies cleanly. Merging the whole branch conflicts in `ownPlugin.test.mjs`, because of the squash.
3. This branch's documents (design, this review, the reading script). Main is merged in.

## Section 4, point by point

| Point | Result |
|---|---|
| 30 s for new machines and wakes | Met. Tested in mocked time: a hello at 25 s is taken; at 30 s one refusal and one delete |
| The time-out names the step | Met, all six steps. A second make after a full account says "making it" again |
| The enrolment signal | Met. It only notes a time, only for a launch under way; an unknown worker's is ignored. `ownPlugin.mjs` hands it on |
| One line per new machine or wake | Met. See below |
| Out of bounds | Kept: launch 45 s; own servers 2 min and 2.5 min; no retry, setting or screen |

## What I ran (one throwaway machine)
- All of `src/coordinator/`: 513 tests, 511 passed, 0 failed, 2 skipped. Dev's 425 is a smaller selection.
- The new tests on the old `machines.mjs`: 7 fail. Without the signal in `main.mjs`: the process test fails. So they do test the change.
- My probes: exactly one line for a refusal, a provider error, an early enrolment, a full account that was freed, and a worker that is too late.
- **Leaks:** none. A provider error made to contain the login, the code and the address put none of them in the log. The line holds the run's key, fixed words and durations; the message holds fixed words and the limit.

An abandoned launch now holds its machine up to about 35 s (30 s, then 5 s for the delete). The clean-up waits up to 60 s for it, so it still fits.

## Dev's points

| Point | Decision |
|---|---|
| The local worker's enrolment isn't passed on | **Right.** That worker has no machine; its other news is kept back in the same way |
| Own servers write the lines too; two of their time-outs end in "(making it)" | **Keep.** Useful there too. The script leaves them out |
| A refusal writes "no machine after 0.x s (account …)" | **No change.** The placement check stops most refusals before this point. The script leaves them out |
| No line for a refusal before any step | **Right.** Nothing was timed |
| "enrolled 0.0" when enrolment comes first | **Right.** That time is counted in "started", and the total stays true |

## Notes, not blocking
1. An error while making the machine writes the same "(account …)" line as a refusal. The real reason is in the "link POST /runs" line that follows.
2. A wake's line starts after the account has answered, as its limit does. A slow account doesn't show in a wake.

## Live check after the box update
At the first cloud launch the log has one `[coordinator] run <key>: machine ready in … s (account …, made …, checked …, started …, enrolled …, engine …)`. If "enrolled" is missing on a ready new machine, the signal doesn't reach the machines: tell @tech-lead.

## The later check: the command
2 days after the update, or at 100 cloud launches if later. Put in the time of the update:

```sh
git -C /home/dev/projects/better-ui show cloud-tasks-often-miss-the-20-se:docs/reviews/evidence/2026-12-26-launch-limit/read-timings.py | python3 - --since "2026-12-26 03:00"
```

- Once the documents are on main, `origin/main:` can replace the branch name.
- It changes nothing. It reads the `manta-server` journal, and the coordinator's store read-only to know which jobs were on an own server.
- It prints: launches under 20 s, in 20 to 30 s and missed; **keep 30 s or go back to 20 s** by section 5's quarter rule; and each launch past 20 s under its case (provider, disk, network, a wake, or unclear).
- Refusals and own servers are left out and counted.
- It compares its misses with the server's own "no machine within 30 s" messages. If the two differ, look at that first: a server that fails before its worker exists, after 30 to 100 s, can't be told from a cloud miss.
- A step counts as slow over 3 s and three times its usual time. That is my choice for sorting, not a measured limit; the lines are printed, so judge by them.
- A miss that never enrolled is "unclear": it can be the disk or the network.
- Tried on made-up lines for each case, with a store written by the real code. Not on the live log. If it says "no coordinator line", save the log the way `misses.txt` was made and add `--log <file>`.
