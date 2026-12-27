# Owner review: cloud tasks cut off while opencode was still running (2026-12-27)
```
VERDICT: SIGN OFF (approve)
COMMIT: 8b7b97da   EVIDENCE: evidence/2026-12-27-cloud-task-cut-off/ (case and results)
UNVERIFIED: a real browser-test run; the real box, model and login; a rebuilt project image
CHANGES: none
NEXT: lead merges, updates the box, then the live check below
```
Design: `2026-12-27-fix-design-cloud-task-cut-off.md`. Every part is met; no deviation.

## What I ran (throwaway machines, all deleted)
1. **systemd tests, as root:** 4 of 4 ran and passed, 0 skipped (systemd 255). With the line, the worker outlived the memory kill. Without it: "Failed with result 'oom-kill'" and one restart.
2. **Independent case, 2 CPU / 4 GB, no swap:** the machine was made by the shipped `provision.sh`, with the shipped unit, worker and opencode 2.6.7.
   A command filled memory (3 fast fills, 1 slow), then opencode was frozen for 170 s.

| | Before (8f16a4c52a) | 8b7b97da |
|---|---|---|
| Memory kills | 4 | 4 |
| Worker | restarted 3 times | same process |
| opencode | replaced while alive | same process |
| Task | failed, `engine-lost` | done, commit delivered |

   Then opencode was frozen for good: lost after 638 s, the old one ended, exactly one new one, the task's command gone, worker unchanged, the next run of the task done.

**What the case leaves unproven.** The model is scripted and the box is the test coordinator (its real endpoint, store and protocol) on the same machine. The silence was made by freezing opencode, not by memory pressure, so that it lasts long enough every time.

## Can `kill()` hit the wrong group?
Not on a realistic path.
- **Whose number:** it comes from opencode's own file, accepted only when it matches the process we started or one that answered with its password.
- **The worker:** opencode is started in its own process group, so never the worker's.
- **The task's commands:** any in opencode's group end with it, and the rest are ended by the existing clean-up: intended, the run is lost by then.
- **A reused number:** opencode would have to end and its number be taken by a new group leader of the same user between two checks (5 to 40 s), then stay silent 10 minutes.
- **An opencode that isn't ours:** never signalled (tested).

## @dev's two doubts: neither blocks
- **Starved while launching:** cut off at once, as before. The task has run nothing yet, so its own tests can't be the cause. Rare and visible.
- **Worker restarts while opencode is silent:** a second one is started. Memory kills of other processes no longer restart the worker, which leaves a crash of the worker during such a silence. Rare and visible.

## Notes (no action)
- A really silent opencode is now noticed after about 10.5 minutes instead of about 1.5. That is the price of the fix.
- After a loss, the new opencode takes one more step of the lost turn before the machine is paused. Already so before this change.
- Correction to my design: three missed checks take about 80 s or more with a task running, not 15 s, as each round also waits for slower reads.

## Live check after the box update
**Images:** they must be rebuilt, and that happens by itself. The service file and the release are part of an image's key, so a project's first launch after the update starts the rebuild. That first task may run on the box if the rebuild takes longer than the 30 s launch limit. Machines kept from before, and follow-ups on them, keep the old behaviour.

1. On a cloud machine made from a rebuilt image: `/etc/systemd/system/manta-worker.service` contains `OOMPolicy=continue`.
2. On the next cloud task whose kernel log shows "Killed process": the system log has no "Failed with result 'oom-kill'" and no "the engine is gone", and the task was not reported as cut off. "does not answer, but its process is there" followed by "answers again" is the fix at work.
