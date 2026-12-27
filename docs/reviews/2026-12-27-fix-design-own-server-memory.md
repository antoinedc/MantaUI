# Fix design: tasks can't use up a user's server's memory (2026-12-27, #486)
Reviewed: 2ba7022d. Choice: one memory limit for all tasks together, kept up to date by the server itself, and one task per 3 GB instead of per 1.5 GB.

## Problem and root cause
Pilot server: 2 CPU, 3.8 GiB, no swap. Two tasks were placed there within 3 minutes. It was almost unusable for about 80 minutes, and the kernel killed 13 task processes in 9 hours (1.3 to 3.2 GB each).

**General cause: the tasks' group has a processor share but no memory limit, and each task is counted at about half of what a test run or typecheck really takes.**

| Claim | Status | Evidence |
|---|---|---|
| No memory limit on tasks | CONFIRMED | `units/mantaworkspaces.slice` has only `CPUWeight=20`; the lead read `MemoryMax=infinity` on the server |
| "Killed first" doesn't help in time | CONFIRMED in code | `units/walls.conf`: `OOMScoreAdjust=800` chooses who dies, not when |
| Two tasks on 3.8 GiB is what our rule allows | CONFIRMED | `workspace.mjs` `capacity`: (total - 1 GB) / 1.5 GB = 2. The 1.5 GB was an assumption (tech review of 25 Dec), never measured |
| For those 80 minutes the kernel kept dropping and re-reading every program's code, the link's too, instead of killing | HYPOTHESIS | Fits the signs (pressure reported every 2 s, clock jumps, few kills). The base run of the VM case below settles it |

**What differs from the lead's description**
- A score of 0.00 is no warning. The formula never gives more than 0 to a server's last free place, even on an idle server (`serverState.mjs` `scoreOf`).
- The 1 GB check looks at the memory free at launch. The first task was 3 minutes old and probably still small: a check of that kind can't see this coming.
- `size.memoryGiB: 4` is a label in the box's records (`ownServer.mjs` `view`). Nothing on the server enforces it.

**The link's 2.9 GB peak.** Everything the box asks for runs as a child of the link, in the link's own group: project copies (`cp -a`), downloads, unpacking, installing a new Manta release (`npm ci`). The file cache of that work counts as the link's memory. So the peak is most likely cache, which the kernel can take back. HYPOTHESIS: I couldn't read the server. A project's own install is not in it; that runs in the tasks' group.

**HTTP 401 after the server came back.** Expected: taking a task off a server ends its access in the same step, so an old copy can't deliver beside a new one. The refusal deletes nothing on the server.

**#2436 (merged today).** It merged after the incident, so it played no part, and it doesn't fix this. On users' servers one killed process already left the task running. Its other half, 10 minutes of patience with a slow OpenCode, is useful inside a limit. Without one, a starving task can press on the server longer. So the limit matters more now.

## Options
| Option | Right on this case and its neighbours | Verdict |
|---|---|---|
| A. Fixed limit: total - 1 GB | Protects this server. Not one where the user's own programs hold 2 GB: tasks may still take what isn't there | No |
| B. Limit computed when a task starts | Right at start, stale when the user's program grows. Needs calls in three start paths, plus the update | No |
| **C. Limit recomputed with every reading (about every 25 s)** | Follows the user's programs, one place in the code, reaches running tasks after an update | **Chosen** |
| `MemoryHigh` (slow down instead of kill) | The systemd manual advises it as the main control. With no swap, a program that keeps growing would crawl instead of failing | No |
| A memory watcher (systemd-oomd, earlyoom), swap | Changes the user's server | Out |
| Stricter placement only | Limits nothing once a task runs | Not alone |

## The change
1. **Limit.** `readings` also sets the limit of the tasks' group:
   `limit = max(0.5 GB, memory available + memory the tasks hold - 1 GB)`.
   "Hold" leaves out their file cache. The 1 GB is the reserve the placement rule already has. On the pilot that is about 2.4 GiB for tasks if everything else holds 0.45 GiB (assumed, not read).
   The link takes readings before every poll, and work only arrives in the answer to a poll. So the limit is there before any task starts, also after a reboot.
2. **No swap for tasks** (`MemorySwapMax=0`): otherwise a task fills the user's swap instead.
3. **Places.** 3 GB per task instead of 1.5 GB (computed):

| Server | Places today | After |
|---|---|---|
| 2.5 GB | 1 | 1 |
| 3.8 GiB (pilot) | 2 | 1 |
| 7.6 GiB | 4 | 2 |
| 15.6 GiB | 10 | 5 |
| 31 GiB | 10 | 10 |

4. **The reason.** One sentence in the text every machine task already gets: a command that ends with "Killed" or exit code 137 ran out of memory; run less at once, or say so in the report. It is for the agent. It also shows in the task's opening text, like the rest of those instructions.

**A task that hits the limit:** the kernel ends a process in the tasks' group, normally the largest (the test run or typecheck). The worker and OpenCode are far smaller and should go on; the agent sees the kill, knows the cause, and the task continues.

**Servers already added:** nothing to do by hand. The box sends its new release at the next call; its install writes the service files, the link restarts, and its first reading sets the limit, on running tasks too. If running tasks hold more than the limit at that moment, one of their processes ends.

## Limits accepted
- A typecheck that needs more than about 2.4 GiB never passes on a 3.8 GiB server. Today it can take the server down instead.
- On a server with several places the limit is shared: the largest process ends, normally the offender's, and a neighbour can be slowed meanwhile. A limit per task isn't built: the pilot server will have one place.
- If the user's own program suddenly takes over 1 GB, about 25 s can pass before the limit follows. Until then tasks are only first in line to be killed, as today.
- A Manta update installing on the server counts as "other programs" and lowers the limit meanwhile.

## Tests
Done here: the 61 existing tests of `workspace`, `link` and `serverState` pass at the base; the numbers above are computed. **Not done: any memory run, and any reading of the pilot server.** This machine has no VM key, and commands with `ssh` or `sudo` were refused. How the kernel behaves under the limit is unproven until the VM case below. No sign-off without it.

## Sources
systemd manual, read 2026-12-27: `systemctl` (set-property: "The changes are applied immediately"; `--runtime` lasts until the reboot) and `systemd.resource-control` (`MemoryMax`: "out-of-memory killer is invoked inside the unit").

## Brief for @dev
**To:** @dev, **on the box** (the runs need the VM key). One pull request, size S plus the VM case.
**Goal:** on a user's own server, tasks that want too much memory lose a process; the server, its link and the user's programs don't notice.
**Read first:** this note; `scripts/worker/server/{workspace,link,install}.mjs`, `units/`, `vm.e2e.mjs`; `docs/reviews/evidence/own-servers-2026-12-25/{lib.sh,box.mjs,reboot-run.sh,reboot-steps.sh}` (a real join, link and update against the real box routes).

**Build**
1. `units/mantaworkspaces.slice`: `MemorySwapMax=0`, with a one-line reason.
2. `workspace.mjs`, called by `readings()` only: compute the limit above.
   - Tasks hold = `memory.current` - `inactive_file` - `active_file` - `slab_reclaimable` of `/sys/fs/cgroup/mantaworkspaces.slice` (the last three from `memory.stat`), never below 0. Don't subtract `file`: it includes shared memory, which can't be dropped. No such folder: 0.
   - Read the present limit with `systemctl show --property=MemoryMax --value mantaworkspaces.slice`. Set it with `systemctl set-property --runtime mantaworkspaces.slice MemoryMax=<bytes>`, only when it is `infinity` or differs by more than 256 MB.
   - A failure fails the reading (the link logs it). The folder is a parameter, for the tests.
3. `capacity`: 3 GB per task. Correct its comment, and FR-11's line and example in `docs/superpowers/specs/2026-12-24-own-servers.md`.
4. `uninstall`: `systemctl revert mantaworkspaces.slice` before the unit files go. Check on the VM that nothing stays in `/run/systemd/system.control/`.
5. `src/server/delegate.mjs` `MACHINE_WHERE`, one sentence: `A command that ends with "Killed" or exit code 137 probably ran out of this machine's memory: run fewer things at once, and if it still doesn't fit, say so in your report.`
6. The VM case below, script and results in `docs/reviews/evidence/2026-12-27-own-server-memory/`.

**Settled:** 1 GB reserve, 3 GB per task, 0.5 GB floor, hard limit only, no limit per task. The 1 GB "Low on memory" rule and its text stay.
**Out of bounds:** settings, screens, messages to the user, swap or packages on the server, Freestyle machines' units, the score formula, the link's own unit. Never touch a user's server. The repository is public: no names or addresses of servers or other projects.

**Tests** (fakes, `workspace.test.mjs`)
- The formula: idle; a task holding 2 GB gives the same limit as idle; the user's programs holding 2 GB more lower it by 2 GB; the floor.
- The tasks' file cache doesn't change it. No group folder yet: still set.
- Set once, not again within 256 MB, again beyond it. `readings` still takes no lock.
- `capacity` at the five sizes above. Tests that make two workspaces on a 4.09 GB fake need a larger one.
- Uninstall, whole and cut at each step, still leaves nothing.
- The delegate tests: the sentence is in a machine task's text, not in a box task's.

**VM case** (2 CPU, 4 GB, no swap: print `nproc` and `free -m`; names `dev-better-ui-…`; deleted by a trap, also on failure)
Real join and link through `lib.sh`. Beside it a stand-in for the user's own service: it holds 300 MB and answers HTTP. Then one workspace whose processes, as its user and in its group:
- **a.** fill memory fast;
- **b.** fill it slowly (50 MB/s) while reading a 2 GB file over and over, close to the incident;
- **c.** as b, but stop growing just under the limit and go on reading for 10 minutes.

Run each at the base commit (stop after 10 minutes; for c use the same amount) and at yours. Every second record the server's available memory and the service's answer time; also every poll, and `readings` asked by the box every 10 s.

Must hold with the change, in a, b and c:
- no gap between polls over 40 s, and every `readings` answered within 5 s;
- the service never restarts and always answers within 1 s;
- each kill in the kernel log names the tasks' group's limit; the worker and OpenCode keep their process in a and b;
- after the hungry program ends, the next command in that workspace works.

Also:
- **Update while a task runs:** join at the base release with a task holding 1 GB, then give the box your release. The limit is set with nobody's help and the task's process goes on.
- **Independent case:** the user's service grows by 1.5 GB while a task runs. The limit follows within 30 s and the service lives.
- **Reboot:** the limit is set before the task starts again.

If the link goes silent in b or c, stop and send me the numbers. Don't add `MemoryHigh`, priorities or a watcher.

**Check commands**
```
npm run test:file -- scripts/worker/server/workspace.test.mjs scripts/worker/server/link.test.mjs scripts/worker/server/release.test.mjs src/coordinator/runs/serverState.test.mjs src/coordinator/runs/ownPlugin.test.mjs src/server/delegate*.test.mjs
~/.local/bin/fs-run.sh better-ui <worktree> 'bash docs/reviews/evidence/2026-12-27-own-server-memory/case.sh' dev-manta-base
~/.local/bin/fs-run.sh better-ui <worktree> 'npm run typecheck && npm test'
```
- The second and third run in the background; the third once, at the end.
- If the case's machine isn't 2 CPU / 4 GB, make one that is, the way `reboot-run.sh` does. The reboot check needs that way anyway.
- `vm.e2e.mjs`, both phases, the way `reboot-steps.sh` runs it. It starts four workspaces, so it now needs a 16 GB machine (`freestyle/ubuntu-lg`). In its "hungry task" part, ask for `readings` once the user's service holds its memory.

**Report:** branch, commit, results at the base and with the change side by side, deviations, what stayed unproven.
**On return:** send the branch to @tech-lead for owner review.

## Live check after the merge and the box update (reading only)
1. `systemctl show mantaworkspaces.slice -p MemoryMax -p MemorySwapMax`: about 2 to 2.6 GiB, and 0.
2. The app's server list says "of 1 task".
3. At the next memory kill there: the kernel names the tasks' group, the server stayed in contact, and the user's service has the same start time.
4. The link's memory, to test the cache explanation: `systemctl show manta-link -p MemoryCurrent -p MemoryPeak`, and `anon`, `inactive_file`, `active_file` in `/sys/fs/cgroup/system.slice/manta-link.service/memory.stat`. `anon` over 0.5 GB would speak against it.

## Decisions for the user
None needed to build. Worth telling them: the pilot server will take one task at a time instead of two.
