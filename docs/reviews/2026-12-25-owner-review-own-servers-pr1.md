# Owner review: own servers (#486), PR 1 "Safe to join" (2026-12-25)

```
VERDICT: CHANGES
COMMIT: 3e72dafa (branch needs-build-add-your-own-servers-job_32bf50a6-e456-4aff-a4b4-20f37f5486e5)
CORPUS: evidence/own-servers-2026-12-25/ (two scripts, run by me on throwaway VMs), plus the shipped machine test
UNVERIFIED: after a reboot; a server without eBPF (simulated only); a server behind a router; a box behind its public address
CHANGES: 1 to 8 below (7 and 8 come from @reviewer, round 1; 3, 4 and 5 were found by both)
NEXT: the @dev brief in section 5; on return, @tech-lead
```

The design holds. The port, the token, the walls, the locks and the update work on a real machine.
What fails is the edges of joining and leaving: most stock servers can't join, and one ordinary sequence leaves a server that can no longer be removed.

## 1. What ran

| Check | Result |
|---|---|
| Merge with main 6f7a6b8f | No conflict. Server scripts, worker and coordinator tests on the merged tree: 632 tests, 0 fail, 2 skipped. Typecheck printed no error |
| Join on Ubuntu (libatomic already there) | Works, 19 s |
| Network wall switched off, then join | Refused, nothing left, no row on the box. The reason is not shown (change 3) |
| The same command twice | Refused as expired |
| Another user hammers the port while a workspace is made (42,000 files, 1.5 GB) | Took it only in the short gap when `start` stops the workspace; `start` moved to another port before anything ran |
| Same attack while the daemon is killed about 15 times | 970 connections, 0 refused, port never taken |
| Update with a workspace running | 52 s; the workspace went on, on its own release |
| Plain remove | 1.4 s, nothing left |
| Shipped machine test (`vm.e2e.mjs`, main phase) | All passed, on this commit |
| Rocky 9 and Debian 12, libatomic added by hand | Join, walls and remove work |
| **Rocky 9, Fedora 41, Debian 12 as they come** | **Fail (change 1)** |
| **Remove during an update** | **Fails for good (change 2)** |

## 2. Changes, all required before merge

1. **Stock servers can't join, and the failure leaves things behind.** REPRODUCED on Debian 12, Rocky 9 and Fedora 41.
   - The box's Node 26 needs the system library libatomic. `scripts/release/bundle-libatomic.mjs` already records that stock Ubuntu up to 24.04 and Debian up to 12 lack it.
   - `join.sh` drops its cleanup just before it starts Node. Node can't load, so nobody cleans: `/opt/manta-releases` stays, and the box keeps a server that never answers.
   - Fix: (a) name libatomic in the "Install these first" check, with its package names (`libatomic1`; `libatomic` on Fedora and Rocky); (b) prove that the unpacked Node starts while the script's own cleanup is still armed. (b) covers every other reason, such as an old system library.

2. **Remove during an update breaks the server for good.** REPRODUCED.
   - Every box release makes every server update, for about a minute. `uninstall` takes no lock against it. It deleted the units and our programs, failed on a folder still being written, and answered "Try removing it again".
   - Trying again can't work: the program it needs is gone. The by-hand cleanup command uses the same deleted program.
   - Fix: `uninstall` waits for the `release` and `probe` locks. It deletes the programs last, so a cut or failed uninstall can always be run again.

3. **A refusal doesn't say why.** REPRODUCED: "The server was not added: … manta-workspace failed (1):" and then nothing.
   - The reason is in the program's answer on standard output; the caller reads only standard error. The same goes for a failed update in the box's log.
   - Fix: show the answer's `error`.

4. **When the update can't be described, the server gets no commands at all.** REPRODUCED: with nodejs.org failing, each poll answers 500, and a command had no answer in 25 s.
   - `poll` waits for the packing and for nodejs.org before it answers. A remove then waits 15 minutes and fails.
   - Fix: prepare the update beside the poll. A failure is logged and tried again after the existing 10 minutes.

5. **A repair cut half way disconnects a working server.** REPRODUCED at the box's routes.
   - The box replaces the server's credential at once; the server keeps the old one until its setup ends. If a download fails between the two, the running link is refused with 401.
   - After five refusals in a minute, every other server behind the same address is refused too, joins included.
   - Fix: the earlier credential works until the new one is first used, then it goes.

6. **A repair asks for 20 GB free again.** READ, `join.sh`. A server in use can hold less than that, and then the command that should repair it refuses. Ask 20 GB for a first join only; for a repair, only what a release needs (about 2 GB).

7. **An ordinary user of the server could take over root** (@reviewer). READ: the four `tar` calls in `join.sh` and `release.mjs`.
   - Unpacked as root, files keep the archive's owner number. Node's is 1000, usually the first person's account on a server. That user could rewrite programs that root runs.
   - Fix: `--no-same-owner` in all four. I missed this one.

8. **A failed download leaves everything behind** (@reviewer). REPRODUCED in bash: when a command fails, the cleanup runs after the function's variables are gone and stops at "unbound variable".
   - Fix: the cleanup must not depend on the function's local variables. Test it with a real failing download, not only with `die`.

## 3. Not blocking

- With root's umask at 027 a fit server is refused (@reviewer).

- An answer that isn't ours (a proxy's error page) makes `join.sh` end with an empty line. Say that the box gave an unexpected answer.
- `.ws-<name>.lock` files stay after a workspace is removed: one empty file per task. Delete them in the hourly cleanup, under the lock.
- The `ssh` way into `manta-workspace` is unused now that there is no SSH. The machine test still calls it. Remove both.

## 4. Against the brief, and against my own note

- Met: port and token (#674), routes, one-time code, hashes only, wall probe at join, update and boot, locks split, readings without a lock, nothing created when no server exists.
- Partly met: update and uninstall (changes 2, 4), refusals that leave nothing (change 1).
- Missing: the independent case I asked for, a second distribution. It is what found change 1.
- My note was incomplete: it didn't mention Node's libatomic need, already known in this repository, nor what happens when a remove meets an update.
- At boot, a workspace that was running starts a moment before the walls are proven again, and is stopped if they fail. Accepted: the walls worked before that boot.

**For PR 2** (add to its brief)
- For a moment after an update, the old link's program is already deleted and a command fails with "could not be run" (seen in the log). A launch must take that as "try again", not as a failed task.
- Settles the note from #672: ignore a new question or permission request whose id another task already holds, in the live event and in the re-read. It is a condition for the first task on a user's server.
- `make` keeps 10 GB free after the copy.

**For PR 3: the designer's five requests** (`docs/screens/servers/contract.md`, branch `needs-design-add-your-own-server`). All accepted; they replace spec §7 where they differ.
- Reasons as codes, `until` and `addedAt` in each row, `addId` and `tailnetOnly` with the command, `joined` in the change event.
- Remove answers once the removal has begun. "Removing" is stored with the server, so it survives a restart of the box, and the box goes on with it by itself.

## 5. Brief for @dev

- **Goal:** any supported server can join, and joining, repairing, updating and removing can each fail or meet another without leaving a server that is broken or can't be removed.
- **Start from:** the branch above. Merge main first (no conflict on 25 Dec).
- **Read first:** this review, `2026-12-25-tech-review-own-servers.md`.
- **Build:** changes 1 to 8 and section 3. The round that started on 25 Dec from @reviewer's list covers 3, 4, 5, 7 and 8; **1, 2 and 6 are new**. Each reproduced change gets a test that fails without the fix.
- **Settled:** everything in the tech review; the library is asked for, not shipped to the server.
- **Out of bounds:** PR 2 work, new user-facing controls, installing packages on the user's server.
- **Done when**
  - `other-distributions.sh`: Debian 12, Rocky 9 and Fedora 41 as they come are refused with the package's name and nothing left; with it installed, they join and are removed cleanly.
  - `join-update-remove.sh`: step 1 shows the wall's reason; step 5 answers a command; step 7 ends with nothing left.
  - No file under `/opt/manta-releases` belongs to anyone but root. A download that fails leaves nothing and no row on the box.
  - An uninstall cut at each of its steps, then run again, leaves nothing.
  - A repair cut after the join: the old link still polls, and another server can join from the same address.
  - `vm.e2e.mjs`, both phases, the second after a real reboot.
  - Related tests while building; the full check once at the end. Machine runs only on throwaway `dev-` VMs, always deleted.
- **Report:** branch, commit, output of the two scripts, deviations.
- **On return:** send the branch to @tech-lead for owner review.

**Live check after the merge and release** (lead): one small rented Ubuntu server, joined over the box's public address, updated once, rebooted, removed. Nothing of Manta is left, and the list is empty.

## 6. Decisions for the user

None new. Asking for one system package before joining works like the existing check for git, curl and xz.
