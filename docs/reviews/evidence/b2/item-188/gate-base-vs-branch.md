# Item #188 corpus gate: base 39f527b1 vs branch (2026-12-21)

Probes: `review-probe.mjs.txt`, `lock-probe.mjs.txt` (this folder), run unchanged except the import (base copy imports the 39f527b1
`spawnHelper.mjs`). Freestyle VM (4+ vCPU, Ubuntu, git 2.43), Node v22.22.2 (the VM's default Node 26 was replaced), one run per probe unless
the count is given. Raw rows: every value below is copied from the run output.

| Probe (mode) | Base 39f527b1 | Branch | Expected to move? |
|---|---|---|---|
| slow-sigterm (direct) | ends 4510 ms, code 1, lock removed | ends 4513 ms, code 1, lock removed | no (same) |
| slow-sigterm (helper) | ends **2505 ms, SIGTERM**, lock still there at callback and after 5 s | ends **4512 ms, code 1**, lock removed at callback | **yes**: ended by the command's exit, not the 2 s grace |
| orphan-pipe (direct) | orphanHoldsPipe 507 ms SIGTERM; noOrphanSlowTrap 2516 ms code 1 | 507 ms SIGTERM; 2520 ms code 1 | no |
| orphan-pipe (helper) | orphanHoldsPipe **2506 ms** SIGTERM; noOrphanSlowTrap 2503 ms **SIGTERM** | orphanHoldsPipe **509 ms** SIGTERM; noOrphanSlowTrap **2521 ms code 1** | **yes**: exit reported when it happens (no grace clock), real code |
| lock-probe (direct) | callback 4510, lock removed at 4520, traps 1, lock at 14 s: none | callback 4512, lock removed 4525, traps 1, none | no |
| lock-probe (helper) | callback 2504 SIGTERM, lock never removed, **traps 2**, lock at 14 s: **present** | callback 4516 with no signal, lock removed 4522, **traps 1**, lock at 14 s: none | **yes**: one signal, cleanup completes |
| freeze-no-condemn ×3 | ok, timeoutCall SIGTERM/killed, restarts 0 (×3) | same (×3) | no |
| freeze-after-connect ×3 | both runs ok, restartsAdded 0, in-flight `sleep 4` code 0 (×3) | same (×3) | no |
| hang ×2 | execFile 1 s timeout ends 2008/2010 ms SIGTERM; spawn ESPAWNHELPER; state down→ready, restarts 1 | 2010/2006 ms SIGTERM; ESPAWNHELPER; restarts 1 | no (frozen helper still ends at timeout + grace) |
| hang-after-start ×2 | ends 3006/3008 ms SIGTERM, child killed from the server | 3010/3009 ms SIGTERM | no |
| server-dies SIGKILL | git in flight, late child finished, no index.lock, helper gone after children | same | no |
| server-dies SIGTERM | same | same | no |
| connect-race | 20 ok, direct 20 | 20 ok, direct 20 | no |
| lost-no-listener | 20 closed ok, 0 uncaught | 20 ok, 0 uncaught | no |
| zombie | child state Z | Z | no |

Moved values explained:
- **slow-sigterm / lock-probe (helper)**: the call used to end at the 2 s grace clock with an invented SIGTERM and drop the connection; the helper then
  treated that as "caller gone" and SIGTERMed/SIGKILLed the command mid-cleanup. Now the helper acknowledges the kill, the client waits for the
  EXITED frame, and no second signal is sent.
- **orphan-pipe orphanHoldsPipe (helper)**: was ended by the grace clock after the pipes' close would never come; the exit frame ends it at 0.5 s.
- **orphan-pipe noOrphanSlowTrap (helper)**: the 2 s cleanup used to be reported as SIGTERM; it is now its own exit code 1.
- **A second cause found while building**: `execFile` through the helper ran two timeout clocks (its own `collectOutput` timer and the look-alike's
  `timeout` option timer), so a timed-out command received two kill requests at once. Node's `execFile` does not pass `timeout` to `spawn`; the
  look-alike now runs its own timer only for `spawn` callers.

Tests (VM, Node 22.22.2, ×3): `spawnHelper.test.mjs` + `spawnCounter.test.mjs` + `knowledge/identity.test.mjs`: 76 tests, 76 pass, 0 fail, 0 cancelled, three times.
