# Fix design: what still fills manta-server's main thread (#387, 2026-12-24)

Reviewed: main @ `356fc43f`. Choice: **one small fix: ask whether anything can take a task before preparing its launch, machines included.**
**M** measured, **E** estimated.

## Where the time goes
Neither running tools nor waiting on the disk. It is the server's own repeated work: reading and rebuilding the same stored data although nothing changed.

| Last live measurements | Top two | State on main |
|---|---|---|
| Worst stalls: 437 freezes of 2 s or more, 22 Dec 00:00-11:38 (M) | request tracking redoing finished work, 57%; the 30-day usage summary, 15% | fixed: #2122 and #2227; #2123 and #2233 |
| Steady load: 60 s profile, 22 Dec 23:45, 57 points of a core (M) | topic summaries, 5.0; the "handoff successor" scan, 4.9 | fixed: #2163 |

By kind, from the same steady profile (M, my grouping of its rows):
- **Stored files and agent folders read again:** about 15 points.
- **Screens and summaries rebuilt from the databases:** about 12.
- **Session tree, with the successor scan:** about 7.
- **opencode traffic and answers to the apps:** about 5.
- **Commands run by tasks:** none; they run in other processes. Starting one costs this thread about 0.2 ms through the helper (M, 20 Dec).

**No live figure exists in the repository from after these fixes.** This task ran on a task machine, which has neither the recorder's logs nor the server's journal.

## Top two on today's code
Ranked from the code and older measurements, not from a new live profile.

### 1. Launches prepared for nothing are back (CONFIRMED in code; live cost not measured)
- #2163 made the tracker ask for a free slot before it prepares launches. #2244 (24 Dec, 05:59 CET) made that question answer "yes" whenever machines are on (`delegate.mjs:10341`), because a machine might take the task.
- So with the box and the machines full, or for a task no machine may take, every due launch is prepared and then refused (`agents.mjs:10232` up to the refusal in `trackerMachineRoom`, `delegate.mjs:3167`). Each task that ends makes all waiting rows due again.
- **Probe (M):** 200 waiting rows cause 0 attempts an hour with the guard and 1,200 without it, 20 a minute. The live rate before the guard was 16 a minute.
- **Cost (E):** 2-4 points of the main thread. Inputs: 16-20 attempts a minute, at most 0.22 s each on 22 Dec, less the 0.09 s file read that is now shared. It scales with the backlog, which I can't see from here. Each attempt also asks the machine coordinator, which is new.
- **A small fix covers it.** Brief below.

### 2. The Model ledger card reads the whole history on the main thread (CONFIRMED in code; #408, already waiting for a build)
- `ledgerSummary` (`modelLedger.mjs:1051`) has no time window and no worker. On 22 Dec one call froze the server for 3.4 s (M).
- Rare: only when someone opens the card. A small fix covers it: run it in the existing database worker with a time budget.
- The usage summary now gives way between its steps, so its freezes should be under 2 s. Each step can still take hundreds of ms.

## Options for number 1
| Option | Right on the failing and neighbouring cases | Cost | Verdict |
|---|---|---|---|
| Put the old guard back | No: tracker tasks would stop using machines on a full box, which #2244 is for | one line | Reject |
| Ask the machines too, and nothing else | Only when they are all busy. Tasks no machine may take are still retried each time a task ends | ~10 lines | Not enough |
| **Ask the machines too, and remember for 5 minutes which rows no machine can take** | Yes, both | ~30 lines, 3 files | **Build** |
| Longer back-off | No: a freed slot would stay idle | one line | Reject |

## Brief for @dev (small)
Goal: a full box prepares a tracker launch only when a slot or a machine could take it. Tracker tasks keep using machines.

- **Read first:** this note; `trackerSlotFree`, `trackerMachineRoom` and `machineRoom` in `delegate.mjs`; `holdSlotWaits`, `wakeSlotWaits` and `release` in `tracker/engine.mjs`; `room` in `coordinator/runs/remoteJobs.mjs`.
- **Build:**
  1. `trackerSlotFree` answers `"box"`, `"machine"` or `null`. The box is asked first. Machines are asked only when the box says no, through one new cheap question on the remote (on, under the machine limit, under the daily limit). `room` uses the same check. No snapshot, git or path work.
  2. A launch refused because no machine may take **this** task says so (`machineRoom` answered "no"), as a flag beside the CAPACITY code, through `trackerLaunch`. The tracker keeps those rows in memory for 5 minutes, like `MACHINE_RETRY_MS`.
  3. `holdSlotWaits`: `"box"` holds nothing; `"machine"` holds the remembered rows; `null` holds every row waiting for a slot, as in #2163.
- **Settled:** a coordinator that fails or doesn't answer in 2 s counts as no machine, with one log line per change of state. A pass asks the coordinator again only after a launch. A row with no recorded wait is still tried once, so it gets its reason. The final check at launch stays. A restart forgets the memory; that costs one round of attempts.
- **Out of bounds:** launch order, caps, the tracker's share, which tasks may use a machine, wording, a new table, the chat queue.
- **Tests, red today:**
  - 200 rows waiting, box full, machines at their limit: 0 launches over a simulated hour, including after other tasks end.
  - The daily limit reached instead (independent case): the same.
  - A machine is free, 200 rows no machine may take: each is tried at most once per 5 minutes, and an eligible row behind them starts.
- **Must stay:** all of #2244's tests, except the one asserting `trackerSlotFree() === true`, which becomes `"machine"`. A box slot that frees starts the oldest waiting row at the next pass. A coordinator that never answers delays a pass by 2 s at most. #2163's full-box tests pass with machines off.
- **Related tests only** while iterating (`tracker/engine`, `delegateRemote`, `delegateStoreDiet`, `delegateQueue`, `remoteJobs`), then one full run.
- **Report:** branch, commit, results, deviations.
- **On return:** send the branch to @tech-lead for owner review.

## Live check (on the box, not on a task machine)
No new instrumentation is needed. The stall recorder gives the times and the pressure; by its description it does not name what ran, so the cause comes from the server's own freeze lines and profiles. #274 already asks for this measurement.

1. `[cpu-profile]` lines since the running version started: freezes an hour (target under 5) and their causes, with `evidence/freezes-2026-12-22/causes.mjs`. Match the recorder's worst times to them.
2. One 60 s capture with about 10 tasks running, through `2026-12-22-server-load/profile-split.mjs`. Target: 46% of a core or less (62.9% before #2163).
3. Tracker launch attempts a minute (sum of `dispatch.attempts`) against real launches, before and after this fix.

## #2163, checked after its merge
No owner review of it is recorded, so I compared the merged server code with the five briefs. All five are there, and 12 related test files pass (591 tests). Only the tracker's guard was undone since. This is not a full owner review: the live gain is unmeasured.

## Decisions for the user
None.

## Not verified
- Whether the live server already runs #2244, how many rows wait, and how many of them may use a machine.
- The live cost of one refused attempt today.
- What the worst stalls after 22 Dec 20:28 were.
