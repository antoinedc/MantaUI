# Owner review: the five pilot fixes for own servers (#486) (2026-12-26)

```
VERDICT: SIGN OFF
COMMIT: add7c7fcae (ship-486-pilot-fixes, on main e80e2667a6)
CORPUS: none applies (no captured inputs); real coordinator and job engine parts over a simulated server
UNVERIFIED: the lead's full run at this head; a real server for fixes 2 to 5
CHANGES: none left. One blocking finding (three failing tests) is fixed by the sixth commit
NEXT: lead merges when the full run passes; then PR 3 (2026-12-26-dev-brief-own-servers-pr3.md)
```

Read at 0907e0c4. The five commits at the new head are identical (`git range-diff`); the sixth changes one test line.

## Verdict per fix

| Fix | Verdict | Why |
|---|---|---|
| 1. A failed save is tried again | Good | Passes the case I set on 25 Dec: failed save, next call, restart after 31 minutes, server kept |
| 2. A failed install is tried again after 6 hours | Good, one follow-up in PR 3 (below) | Launches keep the old copy meanwhile. Nothing is lost |
| 3. A cut-off round keeps its branch | Good | The name is built from the same two parts as the branch the server was given. A branch that never reached the box is made again at the task's start commit, as before |
| 4. An unsafe server gets no task and is named | Good for one server | The conflict resolution kept both sides. With several servers it asks the wrong one: PR 3, step 1 |
| 5. A waiting task is offered with its model | Good | See "The tracker waits" below |

## The blocking finding, closed

Three of fix 5's tests failed at 0907e0c4: a launch to a server asks one question more since #2391, and the tests' stand-in did not answer it.
Production code was right. With add7c7fcae the 250 tests of the seven related files pass here (0 fail).

I also broke each fix in turn (seven breaks). Every break made its own tests fail.

## The two points to weigh

**Fix 2, the place it takes: acceptable, no change before the merge.**
- It happens at most four times a day per project, only while that project's install keeps failing. A task turned away runs on the box.
- **What is not right yet:** on a server with one place, a task can hold that place when the retry comes, often the very task whose launch set it off
  (how often is not measured). Reproduced (`evidence/own-servers-2026-12-26/one-place-retry.mjs`): the retry is refused, waits another 6 hours, **and the server takes no new task for 10 minutes**.
- Cause: "this server has no room" is treated like a full Freestyle account. Preparing for a new release or lock file already had the same problem.
- Harm: small. Tasks run on the box, as they did before the fix. The smallest change is in PR 3, step 2.

**Fix 5, the tracker waits: acceptable, no change.**
- A chat's waiting task goes before a tracker launch by an earlier decision. Until now that never applied to waiting chat tasks on a server, because their model wasn't read.
- The wait is short: the queue starts that chat task when the server has room. If the server refuses it, the tracker goes ahead for the next 5 minutes. A task held by the budget doesn't count.

## Notes (none blocks)

1. While the box's disk is full, a server's calls now fail until a save works; before, only the first one did. Running tasks go on and it mends itself.
2. For up to about 30 s after an update or a repair the server reports its safety check as not passed, because it is being run again. New tasks go to the box meanwhile. PR 3 must not show this as "Not safe for tasks".
3. If a safety check fails and passes again within the 10 minutes, the lost task is still said to be lost to a silent server.
4. A waiting task that names no model still waits for the box. Its model is only chosen at its start.

## My own spec, tested against the result

- "Tried again after a while" didn't say what happens when the server is busy at that moment. PR 3's step 2 settles it.
- "A server whose walls fail gets no task" was written for one server.

## Not checked

- The full suite and typecheck (the lead's run). Fixes 2 to 5 on a real server. Power loss of the server.
