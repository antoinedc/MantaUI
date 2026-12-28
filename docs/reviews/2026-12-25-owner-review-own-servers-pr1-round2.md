# Owner review: own servers (#486), PR 1 "Safe to join", round 2 (2026-12-25)

```
VERDICT: CHANGES
COMMIT: d143eb97 (626062fe + main 47d77f6d + website files restored)
        branch needs-build-add-your-own-servers-job_e397f036-d3a1-4972-8a23-a41967fd1b5a
CORPUS: none run this round (no key for throwaway VMs here)
UNVERIFIED: findings 4 and 5 and the traps in 1 to 3 are READ, not reproduced; everything on a real server since 3e72dafa
CHANGES: 1 to 5 below. 1 to 3 are the open changes 1, 2 and 6 of the first review; 4 and 5 are new
NEXT: @dev, round 3 (already running; the points below are on the item), then @tech-lead
```

The design stands. The item came back a third time because round 2 was started from an older list, not because a fix failed. No change of approach.

## 1. Where the first review's changes stand

| Change | State |
|---|---|
| 3 reason shown, 4 commands go out when the update can't be prepared, 7 files belong to root, 8 failed download cleans up | Fixed: read in the code, each has a test |
| 5 a repair cut half way disconnects a working server | Fixed for a failed download; **still open for a repair refused late** (finding 4) |
| 1 stock servers can't join, 2 remove during an update, 6 repair asks 20 GB | Not built yet |
| Website share image and sitemap carried by the commit | Fixed at d143eb97: no difference with main |

Ran at d143eb97: the tests of `join`, `release`, `workspace`, `link` and `ownServers`. 54 tests, 0 fail.

## 2. Changes

1. **Joining: one clean-up, armed until the end.** `join.sh` drops its clean-up before the setup starts.
   - Keep it armed until `setup` has succeeded. That covers a Node that can't start, a killed setup and Ctrl-C, not only libatomic.
   - A second "leave" after the setup's own is harmless: the box answers 410 and doesn't count it as a failed attempt.
   - Still name libatomic in the "Install these first" check.

2. **Uninstall: three traps in the obvious fix.**
   - Lock order everywhere: `release`, `probe`, `ws-<name>`, `place`. `update` already takes `release` before `probe` and `place`.
   - The lock files live in the state folder. An uninstall cut after that folder went can't take a lock when run again, so recreate the folder first.
   - Delete the programs last. `setup` calls `uninstall` when a first join fails: if `setup` is ever given the `release` lock, it must let go first, or it waits 15 minutes on itself.

3. **Repair and disk.** A repair is a server with a `link.json`. Read it before the disk check, and ask 2 GB.

4. **NEW, required: a repair refused late can cut a working server off for good.** `release.mjs`, `setup`: `link.json` is written before `apply`.
   - If the units or the wall proof then fail, the new credential is on disk while the running link still holds the old one.
   - The next update downloads with the credential on disk. The box takes that as "the new one arrived" and drops the old one.
   - If that update succeeds, the link restarts and all is well. If it fails, the link keeps its old credential and gets 401 until someone restarts it. It is likely to fail: the same wall proof just did.
   - Fix: write `link.json` after `apply`, just before the link is enabled and restarted.

5. **NEW, same edit: adding a removed server again.** Both `join.sh` and `setup` take "there is a `link.json`" to mean "the box already has this server". After a removal made while the server was silent, that is wrong: the box makes a new row, and a failure leaves it there, dead.
   - Two questions, two answers. Tell the box when it gave a **serverId other than the one in `link.json`**. Uninstall only when there was **no `link.json`**: work kept on the server is not this command's to delete.

## 3. Not blocking

- A repair run during an update shares its unpacking folder, `<release>.new`, so both can fail. Running the command again works. A folder name of its own in `join.sh` would avoid it.
- An uninstall that waited for an update runs the old release's list of units. Harmless until a release adds a unit; then it must use the new release's list.
- A remove that waits as long as the box does (both 15 minutes) can clean the server and leave its row. The next Remove clears it. PR 3's stored "removing" settles this.

## 4. Done when

Everything in section 5 of the first review, plus:

- A Node that can't start, and a setup killed part way: nothing left, and the box is told.
- An uninstall cut after the state folder went, then run again: nothing left.
- A repair refused at the wall proof, then an update that fails: the running link still polls.
- A removed server added again, with a failure in the script and one in the setup: no dead row, and its kept work is still there.
- The two scripts and both phases of `vm.e2e.mjs` on throwaway VMs, **by someone who has the key**. A task on a machine without it can't finish this PR. Without these runs, no sign-off.

**On return:** send the branch to @tech-lead for owner review.

## 5. What I got wrong

- Change 1 asked to prove that Node starts. That handles one way the setup can die; keeping the clean-up armed handles all of them.
- Change 5 stopped at the box's side. The server's half, when the new credential is saved, was missing.
- Change 2 didn't say that the locks live in a folder the uninstall deletes.
