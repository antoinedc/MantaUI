# Machine parity step 3 (secrets), joined with step 2: real-machine results (29 Dec 2026)

Only made-up values, in an isolated state folder. Checks compare SHA-256 prefixes. No real secret was read, the live box was not touched.

## Setup

- **Own server stand-in:** a systemd container joined as a user's own server, on one throwaway VM that also runs the box
  (`detached.sh <tree> server <log>` → `whole.sh` + `secrets-tail.mjs.txt`).
- **Rented sandbox:** the product's code builds an image from this branch and starts a task VM from it (`sandbox.mjs`); the
  scenario runs on that VM, and the box outside it pauses and restarts it with the product's `rest`. One difference: the
  command's network cut (`ss -K`) is left out, because the test's box runs on that same VM.
- The model is a scripted stand-in; the tools, the files, the service and the walls are real.

## Result (last run of each, all checks passed)

| | Rented sandbox | Own server |
|---|---|---|
| a. changed worker service starts | pass | pass |
| b. secrets folder is in memory after a start | pass (from the image) | pass, in each workspace, at both home paths |
| c. script uses own-project and shared secret, same paths as on the box | pass, also by the box's full home path | same |
| d. second project's secret absent, asking refused | pass | pass, both projects |
| e. two projects' workspaces can't read each other | n/a (one task per sandbox) | pass, as the task user, outside and inside the walls |
| f. files gone after a normal end | pass | pass |
| f. after Manta's pause / stop | pass: pause after a round and pause mid-task (0 files, also seen by the running engine) | pass: stop mid-task |
| follow-up after a pause reads both again | pass | pass |

The same steps run on the box give the same answers.

## Faults found on the real machines, fixed with tests

1. **Own server:** the box's full home path (`/home/<user>/.manta-secrets/…`) did not exist; only `~/…` worked.
2. **Sandbox after Manta's pause:** a follow-up saw no secret file. The engine left running held the folder that the stop had
   removed. The folder is now kept over a stop and emptied by the pause.
3. **Follow-up after the box tidied its task list** (step 1 behaviour, already on main): the machine was sent none of the
   task's rules: no secrets tool, and on a new machine no "Never" rules. A record whose next round may run on a machine now
   keeps them.
4. Read while fixing 3, covered by a unit test only (no real-machine run): a box task moving to a machine got rules naming
   its old conversation's secrets folder.

Each new test was run without its fix (failed) and with it (passed).

Not covered: records already tidied before this change have no rules left; the own-server run has no pause mid-task other
than the stop.

## Old worker (step 3's seam)

A worker that does not say it knows `secrets` gets no path: asking is refused with "This task's machine runs an older version
of Manta that can't receive secret files, so no secret can be given to it there." Unit test only.

## Question 4: the box is unreachable when a round starts (from the code, not run)

- The worker tries for 2 minutes, then fails the round. The user sees the task failed: "could not start: this task's secrets
  could not be fetched (…)". The box learns it when the connection is back.
- No fallback to the box, no automatic retry. A follow-up can be sent; the model never received that round's message, so it
  has to be said again. (The spec said it falls back; corrected.)
- No work is lost: nothing ran in that round, earlier rounds' commits are already on the box, and the machine is paused and
  kept as after any round.

## Question 5: secrets left in a paused sandbox's memory (not built)

The case: the worker hangs or dies and the provider pauses the sandbox at its time cap; files can stay up to 7 days. No few
lines close it: `Restart=always` restarts a dead worker but does not remove files; `WatchdogSec` needs heartbeat code in the
worker and still leaves the files; `RuntimeMaxSec` is one fixed value while time limits differ per task and get extended.

Smallest option for the security review: when a sandbox is made, started, woken or extended, arm a one-shot root timer on it
(task limit + 10 minutes, before the provider's + 15) that empties the secrets folder.
