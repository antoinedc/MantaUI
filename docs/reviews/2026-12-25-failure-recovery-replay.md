# Failure recovery: replay of past failures (spec §13)

25 Dec 2026. The recovery engine of this branch, switch still off, run over past failures from copies of this box's own records.
Every case ends **recovering, asking, settled or waiting**. Nothing was started, sent or notified, and the live server was not contacted.
The copy was deleted afterwards.

## How it was run

- One throwaway store per failure, rebuilt as of just after it failed: the task's item, its steps and history, and its earlier runs.
- Every action (resume, hand off, run a routine, tell the lead, choose an account) only recorded its name.
- **Stubbed, so not proven here:**
  - The "what already went out" check. No session history was read and no model called. The table shows the answer "nothing went out"; "can't tell" is described below.
  - Sign-ins (one usable), accounts (two organisations), the other model, project folders (main folder there, the deleted folder still gone), and the time of the OpenCode restart.
  - Whether a routine is on: **today's** setting, not the one at the time.
- Each case stops at the engine's first decisive move.

## Records that no longer exist

- **Task records: 64 of 64 failures have none left.** The box has since cleaned them up.
- **Run rows: 25 routine failures have none** (only the routine's own run entry is left).
- **Tracker launch rows: 13 runs have none,** so their repeat shows as a plain hand-off rather than a tracker rerun.
- Two passes, because of this:
  - **Records as they are:** nothing is filled in. The engine can't see what a run did, so it asks.
  - **With a stand-in record:** built only from fields the run row and the routine's run entry still hold (ids, times, end reason, the routine's error). No task brief, no typed refusal category.
- The work store is `~/.manta/requests/state.sqlite`. `~/.manta/state.sqlite` is an empty file.

## Counts

65 rows below, 64 different failures (one 22 Dec routine failure is in two sets).

| Set | Pass | Recovering | Asking | Settled | Waiting |
|---|---|---|---|---|---|
| A (10) | as they are | 0 | 10 | 0 | 0 |
| A (10) | stand-in | 6 | 4 | 0 | 0 |
| B (3) | as they are | 0 | 0 | 3 | 0 |
| B (3) | stand-in | 0 | 0 | 3 | 0 |
| C (27) | as they are | 0 | 26 | 1 | 0 |
| C (27) | stand-in | 25 | 1 | 1 | 0 |
| D (25) | as they are | 0 | 25 | 0 | 0 |
| D (25) | stand-in | 9 | 13 | 0 | 3 |
| All (64) | as they are | 0 | 60 | 4 | 0 |
| All (64) | stand-in | 39 | 18 | 4 | 3 |

## Differences from what happens today

"Today" means what the box did when each one failed: **all of them but the moved-on ones were a red Failed row** (or, for runs with no run row,
a failed routine run only), with nothing done unless the tracker retried or someone clicked. By now all are older than 24 h, so switching on
today would treat every one as history and touch none.

| Difference | Cases | Why |
|---|---|---|
| "Couldn't check what had already gone out" instead of a red row | Nearly all, records as they are | No task record, so the check can't say anything. It never repeats blind |
| Starts again by itself | Lost launches and folder failures, stand-in | The box's own record says nothing started, so nothing can have gone out |
| A deleted-folder routine asks "Try again?" | 3 of 8 folder rows | Those routines are off today. A routine you turned off is not started by the box. **Spec expected 7 runs and no question**; this comes from using today's setting |
| 10th row in set A | 1 (23 Dec 08:04) | A folder failure with no run row: it never counted, so the spec's 9 is these 10 minus it |
| The box's own Resume, 10 minutes | 7 cut off by the 22 Dec restart, stand-in | Today they wait for a click or the tracker. The Resume itself is not run here |
| Tracker tasks left alone | The 3 moved-on ones and Leasebot #325 | The next step had already taken over |
| Lead first, then "Try again?" | Unknown causes | The lead gets one hour; today nobody is told |
| Waits for the reset | 3 plan limits | The reset time is in the error |
| Never-started routine asks | Set D, stand-in | The routine is off today |
| Hands off again although nothing ran later | Leasebot #462, MantaUI #315, #271 | Today they stayed dead. **#462 failed because its branch was gone:** a new hand-off may be refused, and would then be asked |
| Starts again, and really failed again next | manta-agents 15–16 Dec ("Box has no folder") | The cause is read as "never started". Recovery would retry, fail the same way, and only then ask |

## The four real cases

- **Outreach cut off (Leasebot #230, 23 Dec).** The spec says all emails had gone out.
  - With the check answering "nothing went out", **the routine would run again.** Only a correct check prevents it. This is the largest risk (spec §14).
  - With "all" or "can't tell", it asks. It is not settled as "already done" here because that needs verified counts matching the brief, and neither is left.
- **Refused audit (Ethernal #83).** The spec expects one more try first. Here it asks at once: the refusal's category is not in any record left, and an unreadable category is never retried.
- **Folder routines.** See above: they start, except the ones that are off.
- **Restart cuts.** The box's Resume goes first.

## With the check answering "can't tell"

Every run that had begun and that the engine itself would start again asks instead. Never-started runs are unchanged: they need no check. The box's Resume asks its own check, which was not replayed.

## Found, not fixed

- **The 25 routine failures of set D get no recovery on a real box.** Recovery only sees failures that have a run row, and only a background task gets one. These runs (outside a project, or failed before their task was made) ask nothing and stay failed, as today. The replay gave them stand-in rows, so set D and the totals that include it show what would happen if such runs had a row.
- **A failure that waits long enough to lose its task record** (a plan limit of several days) would then ask "couldn't check".

## Every case

### A. The failures that counted on 23 Dec (spec §1), plus one folder failure that never counted

| Work | Failed (UTC, Dec) | Kind | Cause (with stand-in) | Records as they are | With a stand-in record | What really ran next |
|---|---|---|---|---|---|---|
| mantaui | 12-23 08:04 | routine | folder-missing | asking: couldn't check, run it again? | asking: folder deleted, try again? | done |
| mantaui #145 | 12-23 09:17 | routine | folder-missing | asking: couldn't check, run it again? | recovering: runs the routine again | done |
| mantaui #208 | 12-23 09:18 | routine | folder-missing | asking: couldn't check, run it again? | recovering: runs the routine again | done |
| mantaui #146 | 12-23 09:26 | routine | folder-missing | asking: couldn't check, run it again? | recovering: runs the routine again | done |
| mantaui #148 | 12-23 09:39 | routine | folder-missing | asking: couldn't check, run it again? | asking: folder deleted, try again? | done |
| mantaui #149 | 12-23 09:44 | routine | folder-missing | asking: couldn't check, run it again? | recovering: runs the routine again | done |
| mantaui #150 | 12-23 10:04 | routine | folder-missing | asking: couldn't check, run it again? | asking: folder deleted, try again? | done |
| mantaui #340 | 12-23 15:39 | routine | folder-missing | asking: couldn't check, run it again? | recovering: runs the routine again | done |
| leasebot #230 | 12-23 17:43 | routine | time-limit | asking: couldn't check, run it again? | recovering: runs the routine again | none recorded |
| ethernal #83 | 12-23 18:50 | task | refused | asking: couldn't check, run it again? | asking: refused: run it on the other account? | none recorded |

### B. Three tracker tasks that had moved on

| Work | Failed (UTC, Dec) | Kind | Cause (with stand-in) | Records as they are | With a stand-in record | What really ran next |
|---|---|---|---|---|---|---|
| mantaui #305 | 12-23 07:00 | tracker | - | settled: work had already moved on | settled: work had already moved on | done |
| mantaui #333 | 12-23 07:00 | tracker | - | settled: work had already moved on | settled: work had already moved on | done |
| leasebot #384 | 12-22 22:28 | tracker | - | settled: work had already moved on | settled: work had already moved on | done |

### C. The 27 failures of 22 Dec

| Work | Failed (UTC, Dec) | Kind | Cause (with stand-in) | Records as they are | With a stand-in record | What really ran next |
|---|---|---|---|---|---|---|
| mantaui #117 | 12-22 00:01 | task | never-started | asking: couldn't check, run it again? | recovering: hands the task off again | done |
| mantaui #72 | 12-22 00:02 | task | never-started | asking: couldn't check, run it again? | recovering: hands the task off again | done |
| leasebot #325 | 12-22 06:26 | tracker | - | settled: work had already moved on | settled: work had already moved on | done |
| ronda #184 | 12-22 07:39 | tracker | never-started | asking: couldn't check, run it again? | recovering: hands the task off again | done |
| ronda #191 | 12-22 08:31 | tracker | never-started | asking: couldn't check, run it again? | recovering: hands the task off again | done |
| leasebot #380 | 12-22 09:59 | tracker | never-started | asking: couldn't check, run it again? | recovering: hands the task off again | done |
| mantaui #263 | 12-22 09:59 | tracker | never-started | asking: couldn't check, run it again? | recovering: hands the task off again | done |
| mantaui #310 | 12-22 11:21 | task | never-started | asking: couldn't check, run it again? | recovering: hands the task off again | done |
| mantaui #315 | 12-22 11:28 | task | never-started | asking: couldn't check, run it again? | recovering: hands the task off again | none recorded |
| leasebot #446 | 12-22 11:49 | tracker | never-started | asking: couldn't check, run it again? | recovering: hands the task off again | done |
| mantaui #325 | 12-22 11:54 | task | never-started | asking: couldn't check, run it again? | recovering: hands the task off again | done |
| mantaui #272 | 12-22 12:19 | tracker | never-started | asking: couldn't check, run it again? | recovering: hands the task off again | done |
| leasebot #395 | 12-22 12:24 | tracker | never-started | asking: couldn't check, run it again? | recovering: hands the task off again | done |
| leasebot #381 | 12-22 12:26 | tracker | never-started | asking: couldn't check, run it again? | recovering: hands the task off again | done |
| leasebot #462 | 12-22 13:44 | task | never-started | asking: couldn't check, run it again? | recovering: hands the task off again | none recorded |
| mantaui #301 | 12-22 14:19 | tracker | never-started | asking: couldn't check, run it again? | recovering: hands the task off again | done |
| envie #377 | 12-22 14:47 | task | unknown | asking: couldn't check, run it again? | asking: lead first, then cause unknown, try again? | done |
| mantaui #356 | 12-22 14:48 | task | restart | asking: couldn't check, run it again? | recovering: the box's own Resume has 10 minutes | none recorded |
| cantina #80 | 12-22 14:48 | task | restart | asking: couldn't check, run it again? | recovering: the box's own Resume has 10 minutes | done |
| mantaui #361 | 12-22 14:48 | task | restart | asking: couldn't check, run it again? | recovering: the box's own Resume has 10 minutes | done |
| mantaui #362 | 12-22 14:48 | task | restart | asking: couldn't check, run it again? | recovering: the box's own Resume has 10 minutes | none recorded |
| mantaui #271 | 12-22 14:49 | tracker | never-started | asking: couldn't check, run it again? | recovering: hands the task off again | none recorded |
| mantaui #363 | 12-22 14:50 | task | restart | asking: couldn't check, run it again? | recovering: the box's own Resume has 10 minutes | none recorded |
| leasebot #510 | 12-22 14:50 | tracker | restart | asking: couldn't check, run it again? | recovering: the box's own Resume has 10 minutes | done |
| leasebot #441 | 12-22 14:50 | tracker | restart | asking: couldn't check, run it again? | recovering: the box's own Resume has 10 minutes | done |
| mantaui #145 | 12-22 14:57 | routine | never-started | asking: couldn't check, run it again? | recovering: runs the routine again | done |
| leasebot #230 | 12-22 15:23 | routine | time-limit | asking: couldn't check, run it again? | recovering: runs the routine again | failed |

### D. The routine failures of 12 to 22 Dec (the 25)

| Work | Failed (UTC, Dec) | Kind | Cause (with stand-in) | Records as they are | With a stand-in record | What really ran next |
|---|---|---|---|---|---|---|
| ronda | 12-12 08:30 | routine | never-started | asking: couldn't check, run it again? | asking: never started, try again? | done |
| ronda | 12-14 09:15 | routine | never-started | asking: couldn't check, run it again? | asking: never started, try again? | done |
| manta-agents | 12-15 08:02 | routine | never-started | asking: couldn't check, run it again? | recovering: runs the routine again | none recorded |
| manta-agents | 12-15 08:02 | routine | never-started | asking: couldn't check, run it again? | asking: never started, try again? | failed |
| manta-agents | 12-15 08:05 | routine | never-started | asking: couldn't check, run it again? | recovering: runs the routine again | failed |
| manta-agents | 12-16 08:00 | routine | never-started | asking: couldn't check, run it again? | asking: never started, try again? | failed |
| manta-agents | 12-16 08:02 | routine | never-started | asking: couldn't check, run it again? | recovering: runs the routine again | failed |
| manta-agents | 12-16 08:03 | routine | never-started | asking: couldn't check, run it again? | asking: never started, try again? | done |
| Leasebot | 12-16 10:06 | routine | unknown | asking: couldn't check, run it again? | asking: lead first, then cause unknown, try again? | done |
| manta-agents | 12-17 08:00 | routine | never-started | asking: couldn't check, run it again? | recovering: runs the routine again | done |
| manta-agents | 12-17 08:01 | routine | never-started | asking: couldn't check, run it again? | asking: never started, try again? | done |
| manta-agents | 12-17 09:00 | routine | never-started | asking: couldn't check, run it again? | recovering: runs the routine again | done |
| manta-agents | 12-17 09:30 | routine | never-started | asking: couldn't check, run it again? | asking: never started, try again? | done |
| Leasebot | 12-17 15:33 | routine | plan-limit | asking: couldn't check, run it again? | waiting: waits for the plan's reset | done |
| ronda | 12-18 08:05 | routine | unknown | asking: couldn't check, run it again? | asking: lead first, then cause unknown, try again? | done |
| Leasebot | 12-18 09:19 | routine | unknown | asking: couldn't check, run it again? | asking: lead first, then cause unknown, try again? | done |
| ronda | 12-18 09:19 | routine | unknown | asking: couldn't check, run it again? | asking: lead first, then cause unknown, try again? | done |
| envie | 12-18 09:21 | routine | plan-limit | asking: couldn't check, run it again? | waiting: waits for the plan's reset | done |
| azcat | 12-18 09:21 | routine | plan-limit | asking: couldn't check, run it again? | waiting: waits for the plan's reset | done |
| box | 12-21 08:00 | routine | never-started | asking: couldn't check, run it again? | recovering: runs the routine again | done |
| mantaui | 12-22 09:04 | routine | never-started | asking: couldn't check, run it again? | recovering: runs the routine again | failed |
| leasebot | 12-22 14:02 | routine | unknown | asking: couldn't check, run it again? | asking: lead first, then cause unknown, try again? | timed_out |
| leasebot | 12-22 14:02 | routine | unknown | asking: couldn't check, run it again? | asking: lead first, then cause unknown, try again? | done |
| mantaui #145 | 12-22 14:57 | routine | never-started | asking: couldn't check, run it again? | recovering: runs the routine again | done |
| leasebot | 12-22 15:30 | routine | never-started | asking: couldn't check, run it again? | recovering: runs the routine again | done |
