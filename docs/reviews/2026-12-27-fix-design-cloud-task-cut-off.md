# Fix design: cloud tasks cut off while opencode was still running (2026-12-27)
Reviewed: 8f16a4c52a. Choice: a memory kill no longer stops our worker, and an opencode that is slow is no longer taken for dead.

## What happened
Two machines, three cut-offs: job_62b73fa7 is run 2 of job_816e76d3 (same machine and conversation). Machine times are UTC (CET - 1 h).

| Run | Memory kills | Worker stopped by systemd | Declared "gone" | Was opencode alive? |
|---|---|---|---|---|
| job_72c86a37:1 | 4, 01:13:32 to 01:20:57 | 4 times | 01:25:09 | **Yes**: the old one logged an orderly shutdown at 01:25:15 |
| job_816e76d3:1 | 8, 01:27:32 to 01:38:59 | 8 times | 01:43:53 | **Yes**: same, at 01:43:59 |
| job_816e76d3:2 (job_62b73fa7) | 2, 02:18:55 and 02:19:13 | twice | 02:22:50 | Not proven: same signs, but the saved disk ends there |

job_72c86a37:2 had 3 more memory kills and worker stops, and still finished.

**Memory (CONFIRMED, kernel log).** 4 GB, no swap, 3.7 to 3.9 GB in use at each of the 17 kills. The project's browser tests used most of it: test processes 1.1 to 1.2 GB, the web server 1.1 to 1.3 GB, Chrome 1.0 to 1.2 GB (in two kills, test processes alone 3.4 GB).
Ours: opencode 0.2 to 0.32 GB, the worker about 0.065 GB. The kernel never killed opencode or the worker; it killed 14 Chrome, 2 test and 1 web-server processes.

**Our two mistakes (CONFIRMED)**
1. `scripts/worker/snapshot/manta-worker.service` has no `OOMPolicy`. systemd then stops the whole worker when any process under it is killed for memory ("Failed with result 'oom-kill'"). The unit for users' own servers already has `OOMPolicy=continue` (`scripts/worker/server/units/walls.conf`).
2. `src/worker/runner.mjs` `engineCheck`: three health checks in a row without an answer within 5 s (`engine.mjs` `alive`) count as dead, also when the process exists. It then kills the task's commands, fails the task, and starts a second opencode beside the first.
   The worker itself was starved: it logged gaps of over 10 s ("the clock jumped") just before each cut-off.

Mistake 2 ended the runs. Mistake 1 did not end one by itself: opencode survived all 17 worker stops and each new worker found it again.

**Ruled out**
- Box restart at 03:21: the first two cut-offs came before it, the third has the same signs as they do.
- "its new login is not there yet": a retry just after a box start; absent from the first two.
- 25 s calls to `/worker/v1/server/…`: the users'-own-servers poll, held up to 25 s by design (`ownServers.mjs`).

## Work
None lost, nothing to rescue.
- The 24 and 3 uncommitted files reported at the first cut-offs are the 24 and 3 files of the first commit of each next run.
- Both branch tips on the box equal the machines' (f293e95, 02eb3ee). All 25 and 31 files those branches add or change are byte-identical on the machines.
- Files outside those lists were not compared; the worker's own last check reported none uncommitted.

The chat was told of each cut-off and which files were uncommitted. It started run 2 of both. The first finished. The second had made all its commits but not its report; the chat sent it to an owner review.

## Options
| Option | Verdict |
|---|---|
| Both corrections below | **Chosen.** Small, general, no setting |
| `OOMPolicy=continue` only | No. The slow-answer verdict that ended the runs stays |
| Longer timeout for every case | No. A dead opencode would be noticed late |
| Resume the cut-off run automatically | No. Hides a false alarm and still kills the running tests |
| Larger machine, swap, other test set-up | Out of scope by the user's decision |

## Build brief for @dev
Goal: a machine short of memory loses the process the kernel killed, not the task. Size S, one pull request.
1. `scripts/worker/snapshot/manta-worker.service`: add `OOMPolicy=continue` with a one-line reason.
2. `engine.mjs`: let the caller tell "process gone" from "process there, no answer". `alive()` keeps its meaning for its other callers.
3. `runner.mjs` `engineCheck`:
   - process gone: as today (three checks);
   - process there, no answer: keep the task, log once when it starts and once when it answers again; lost only after 10 minutes without one answer. Then end the old opencode's process group before starting another, so two never run together.
   - One answer resets both counts.
4. `attached.mjs` (opencode that isn't ours) judges by process only: behaviour unchanged.

Settled: 10 minutes is a judgement, not a measurement. The starved spells seen lasted about 3 to 5 minutes; the task's own time limit still applies.
Out of bounds: machine sizes, swap, memory limits, projects' tests, new settings or screens, the error's wording, `attach()` at worker start (it found opencode 17 of 17 times).

Tests:
- `runner.test.mjs`: process there but silent for 3+ checks, then answers: task goes on, no restart (fails today). Process gone: `engine-lost` as today. Silent past 10 minutes: old one ended first, then one start. The two "a dead engine" tests stay green.
- `workerUnit.test.mjs` (real systemd, throwaway machine): a child killed for memory leaves the same worker running; control without the line: it restarts.
- Independent case, on a `dev-` 2 CPU / 4 GB machine with the shipped unit: a command that fills memory (no browser, no project of the user's). The worker keeps its process, opencode its process, the task ends "done". Delete the machine.
Targeted tests while working, the full check once at the end, on a Freestyle VM.

On return: send the branch to @tech-lead for owner review.
Live check after the box update and image rebuild: the next cloud task whose machine log shows a memory kill has no "Failed with result 'oom-kill'" and no "the engine is gone".

## Limits
- A test whose browser is killed still fails or hangs. These projects' browser tests don't fit in 4 GB with the web server; the agent sees that and must run fewer at once.
- Whether a run would have finished had it been left alone is not proven.
- Why the old opencode shut down once a second one started was not traced (likely its registration file was replaced).

## Decisions for the user
None.
