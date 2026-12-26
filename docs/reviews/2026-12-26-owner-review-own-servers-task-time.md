# Owner review: an own server gets 2 minutes to make a workspace (#486) (2026-12-26)

```
VERDICT: SIGN OFF (approve with notes)
COMMIT: 2525365531 (branch own-servers-give-a-task-time)
CORPUS: none applies (no captured inputs); real coordinator parts over a simulated server
UNVERIFIED: a real server; the full suite, typecheck and lint (CI's; Dev reports the last two passed)
CHANGES: none
NEXT: lead merges, updates the box, then the pilot checks below
```

**Ship, in order:** `2525365531`, then this note's commit (documents only).

## What was asked

| Point | Result |
|---|---|
| 1. 2 min and 2.5 min on own servers only | Met. The 2.5 min count from the launch's start and begin only once the task is going to the server. Freestyle keeps 20 s and 45 s; the local worker's path is not touched |
| 2. Unreachable, full or unprepared answers as fast | Met, by reading: all three are decided before the longer limit starts. A follow-up asks the server a short question first, so a silent one still fails within about 35 s. Exception: note 1 |
| 3. No other limit cuts, doubles or leaves something | Met; see the next table |
| 4. Tests that fail without the change | Met. Five breaks, one at a time: server limit back to 20 s, limit not passed on, launch limit not raised, Freestyle check removed, Freestyle's default raised. Each made the matching test fail |

## What Dev had not tested

Checked with throwaway tests (not committed), using the real coordinator and job engine code over a simulated server or machine.

| Case | Result |
|---|---|
| Stop during the make | The task ends at once. It did not start on the box, also when the server then refused it. Giving the run up during the make removed the workspace when the make finished |
| Box restart during the make, server back | The same run is asked again: the half-made workspace is removed, one new one is made, the task is started once |
| Box restart, server not back yet | Refused at once, so it goes to the box. The leftover went at the 10-minute cleanup; nothing was started on it |
| The hand-off call | It has no limit of its own. OpenCode's own runtime and Node both waited 227 s for a slow answer. If a call is lost all the same, asking for the same work again is refused while the first is starting |
| More time asked while a follow-up wakes | Harmless. It is refused at once with "still being started, try again in a minute" and nothing changes. The 30 s message is not reached this way |
| Older coordinator meets the new question | Can't happen in an update: the server process starts its own coordinator, which ends with it. The user's server never sees the question. A failed question sends the task to the box, once |

**Ran here:** 398 related tests in 11 files, 0 failed.

## Notes (none blocks)

1. A server that dies during a make is noticed after 2 minutes instead of 20 s; the task then goes to the box. This is the price of the longer limit.
2. Stop on a **follow-up** that is waking shows as ended only once the wake is over: up to 2 minutes at worst, 20 s before. It does not run on.
3. Stop on a first launch gives the run up only when the launch answers. The task can therefore be offered to the new workspace for a moment before it is removed. Same as before, not new.
4. After a restart during a launch, one check of running tasks can take up to 2.5 minutes instead of 45 s. Three of its four places stay free for other tasks.
5. A launch holds its place on the box for up to 2.5 minutes while the server is asked.

**The separate cloud-machine task:** no conflict, each kind of machine has its own limit. If that task raises Freestyle's limits, the tests here that hold 20 s and 45 s change with it.

## On the pilot, after the update

1. Wait until the server runs the box's new release **and** the project's copy is prepared again: a new release makes a new copy.
2. Start task 1. It must run on the server, with no "no machine within" line in the log. Note the seconds from start to first activity (the copy alone took about 17 s).
3. Send one follow-up: same workspace, no second one.
4. Start one more marked task and stop it within 10 s. It ends at once, no copy appears on the box, and its workspace is gone from the server within a minute.
5. At the end, the server lists no workspace without a task.
