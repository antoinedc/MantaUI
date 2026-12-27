# Owner review: one memory limit for all tasks on a user's own server (2026-12-27, #486)
```
VERDICT: SIGN OFF
COMMIT: 95ce731d (base e123bc9d17)   EVIDENCE: the VM runs of 2026-12-27, numbers below
UNVERIFIED: the real outage (not reproduced); two tasks at once; the pilot server; real model and box
CHANGES: none
NEXT: lead merges, updates the box, then the live check below
```
Design: `2026-12-27-fix-design-own-server-memory.md`.

## What I checked
- Every changed line, and the callers: the link, the install and the removal.
- The raw files of the VM runs, not only their verdict lines.
- The `workspace`, `link`, `release` and `serverState` tests: pass. `delegateRemote` couldn't load here (a package is missing in this checkout); it is covered by the lead's full run (0 failed).
- Four deliberate breaks of the new code, each caught by a test: what tasks hold ignored; their file cache counted; the limit left behind by a removal; a limit set after a removal.

## 1. Conformance, and the user's own server
All six parts of the design are met. One addition, a good one: a reading that comes during a removal sets no limit, so none is left behind.

**The strongest result is not in the verdict lines.** Least memory available on the 3.8 GiB server:

| Case | Base | Change |
|---|---|---|
| a. sudden grab | 0.19 GB | 1.84 GB |
| b. steady climb while reading files | **0.00 GB** | **1.01 GB** |
| c. held just under the limit, 10 minutes | 1.15 GB | 1.10 GB (same amount held, so no difference expected) |

So the 1 GB reserve holds. The base survived b, but with nothing left.

**Can the user be left worse off?** Not on a path I found. Their programs are outside the limited group, the limit gives way when they grow, and a removal takes it off. If the limit can't be set, the server gives no readings and the link logs why. The price is on our side: one task instead of two on a 4 GB server, and a task that needs more than the limit loses a process.

**The second kill when the user's service grew: acceptable.** Both kills name the tasks' group, so the user's programs were never candidates.
- The process belonged to the workspace itself, most likely its worker: a node program started just before the 1 GB one. The record doesn't name it, so that is an inference.
- Likely reason (not proven): when a limit drops below what is held, the kernel goes on ending processes until its count is under the limit, and the first one's memory is not all counted back yet.
- systemd starts a killed worker again after 1 s, and the task's OpenCode goes on; the end-to-end run shows this with `kill -9`. It needs the user's program to grow by more than the tasks can give up.

## 2. Two tasks at once: no extra case, merge
- The limit is on the group. The kernel adds up what all tasks hold and doesn't look at how many there are.
- After this change the pilot takes one task, so the incident's set-up can't be placed there again.
- Base case c could not have reproduced the outage: it holds the changed version's amount, which leaves over 1 GB free. Its 191 s of silence prove nothing: no sample at all for 210 s, with 1.18 GB available after it.
- **What may be said:** tasks can no longer take a server's last 1 GB. **What may not:** that this is proven to have prevented that outage. My explanation of the 80 minutes stays a hypothesis.

## 3. Removal: 29 s, not caused by this change
- On 25 Dec the box sent the removal at once and answered when it was done. Since #2415 (26 Dec, already on main) it notes the removal, answers at once, and tells the server at its **next call**, which can be 25 s away.
- The numbers fit: the script starts the removal shortly after a call, so up to 25 s of waiting plus a few seconds of cleaning. The rerun: 29 s, nothing left, no row on the box.
- This change adds two short steps to the cleaning (not timed separately; they are within those few seconds).
- Acceptable: the app shows the server as being removed meanwhile, and nothing is lost. No work item.
- The old "4 s" check was wrong for today's main. The script now waits up to 90 s, which is right.

## 4. Public repository
No customer or server names, real addresses, chat text or secrets in the diff. Addresses are loopback, test ranges and stand-ins.

## Notes (not blocking)
- The evidence folder's README still says "Status: not run". Correct it with the merge.
- A server on the older kernel layout for groups (Ubuntu 20.04's default; not among the systems tested) would get a limit that is too low while tasks run. That costs tasks, not the user.
- With several places the limit is shared, as designed: a neighbour can be slowed before the largest process ends.

**Was my design wrong somewhere?** Its base case c was: it could not show the outage. The rest held.

## Live check after the merge and the box update (reading only)
**Before the update,** on the pilot, note the process and start time of the user's main services:
`systemctl show <service> -p MainPID -p ActiveEnterTimestamp -p NRestarts`

**Within about 5 minutes after it** (the server updates by itself; 71 s in the test):
1. The app's server list: in contact, not "update failed", "of 1 task".
2. `systemctl show mantaworkspaces.slice -p MemoryMax -p MemorySwapMax`: a number, not `infinity`, and `0`.
   With no task running it is `MemAvailable` minus 1 GB, give or take 0.3 GB: with 3.2 GB available, about 2.2 GB (2 200 000 000).
3. `journalctl -u manta-link --since "-15min" | grep "readings failed"`: nothing after the new version started.
4. The same services as before: same process, same start time, same restart count.

**At the first real task there:** it finishes, and the server never shows as unreachable. The pilot takes no new task while it has under 10 GB of disk free, so this waits until the user frees some.

**At the first memory kill there:** `journalctl -k -o cat | grep oom-kill:` shows `oom_memcg=/mantaworkspaces.slice`, never `global_oom`; the server stayed in contact; the user's services didn't restart. Only then "live verified".

**Go back** if 3 keeps appearing, or a user's service is killed while tasks run.
