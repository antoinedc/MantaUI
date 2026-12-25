# Owner review: own servers (#486), joins under way, failed repairs, box restarts (2026-12-25)

```
VERDICT: SIGN OFF (can be merged)
COMMIT: 76049a3f
CORPUS: evidence/own-servers-2026-12-25/result-joins-on-a-server.txt and result-vm-e2e-main-76049a3f.txt, run by me on throwaway VMs
UNVERIFIED: section 6
CHANGES: none before the merge. Finding 1 before anyone can add a server (PR 3); finding 2 in PR 2
NEXT: lead merges. No live check of its own: no screen or call gives out the Add command yet
```

Measured against `2026-12-25-fix-design-own-servers-joins-and-restart.md`, sections 4 and 5. All ten decisions are built.
The fix is general: one rule (only a real call proves anything) replaces four separate mistakes. No constant is fitted to the triggering case.

## 1. Real-server runs

Ubuntu 24.04.5, kernel 6.1, systemd 255, KVM. The box is a stand-in on the same machine that uses the real routes.

| Check | Result |
|---|---|
| **Independent case:** repair to another release, npm registry cut off when the OpenCode download starts, link stopped before | Repair fails. The link then polls: 200 each time. One row, the same one, release unchanged |
| Run again, still blocked, link running | Same, and a command from the box is answered |
| Run again, not blocked | Same row, new release, newest credential |
| The same with the link running throughout | Same result |
| **Control: the box code before the fix** | Link refused (5 times 401, then 429). The server is locked out, so the case does show the bug |
| `vm.e2e.mjs`, main phase | All passed (87 checks) |
| First join | "Under way" until the first real poll, 2 s after the terminal says "added"; then listed |
| Box restarted, Remove at once (also after 60 s down) | Refused with the agreed sentence. The server is back after 1 s and 25 s. A later Remove leaves nothing |
| Box restarted, server silent | Reconnecting at 85 s, silent at 93 s; stored, and cleared at its next call |
| First join past 30 min, during the install | Refused with the agreed sentence, nothing left on the server |
| First join past 30 min, during the Node download | `curl: (22) … 410`, nothing left on the server |
| Repair past 30 min | Succeeds, same row |
| Command cut while the box prepares its answer | No row; the same command then works |
| The real `manta-server` | Calls `start()`: nothing stored at 80 s, silence stored by 95 s, dated within a second of listening |

"rows=1" after an expired join in the result file counts the stored file, which is only rewritten at the next save. The box itself shows none and answers 410,
also after a restart (checked separately on the box side).

Tests: 59 related tests pass. I broke eleven behaviours in turn; ten were caught. The eleventh (watching a never-called server at start) changes nothing visible.

## 2. Findings (none blocks the merge)

1. **A save that fails at a server's first call is never tried again.** `called()` in `ownServers.mjs` changes the row in memory, then saves. If the save fails, later
   calls see nothing to change. If nothing else is saved and the box restarts more than 30 minutes after the join, the file still says "never called" and the server is dropped.
   Reproduced on the box side: 500, then 200 for as long as the box runs, then 410 after the restart.
   - **How likely:** very rare. It needs a full or unwritable disk at that one call, then no other save (a new command, a repair, any silence over 40 s) before the restart.
   - **How bad:** a working server is cut off and its row goes. Its tasks are stopped, not deleted (kept 7 days on the server); adding it again gives it a new row.
     No user can reach this today. It gets worse once tasks run there.
   - **Smallest fix:** remember that a save failed, and save at the next call. About three lines and one test.
   - **Passes when:** first poll with an unwritable store, store writable again, one more poll, 31 minutes, restart: still listed, poll answers 200.
   - **When:** PR 3, before anything gives out the Add command.
2. **For PR 2: a repair changes the server's address before it is proven.** PR 2 as merged with this commit (38db9ad0) writes `address` on the row at the join.
   A repair that fails still leaves the new address there, and the running task engine keeps the old one until it restarts.
   - **How likely:** only when a repair uses another address (box moved, tailnet to public) and then fails. **How bad:** new tasks there can't reach the box; visible, and a good repair mends it.
   - **Smallest fix:** keep the address in the join's note and move it to the row at the first poll with the new credential; let the task engine take a changed address.
   - **Passes when:** a repair with another address that fails leaves `list()` with the old one; one that succeeds changes it, for the next task too.
3. **Note: a repair refused at the wall proof can end as "repaired" in the app** while the terminal says "not added". The credential is already saved, so the link's next
   poll finishes the join. The connection really is repaired, and the row's state must say "Not safe for tasks". For PR 3 and 4: show that state; don't rely on "repaired" alone.

## 3. Dev's deviations and doubts

| Point | Answer |
|---|---|
| Earlier credential polls during a second try | **Right.** That poll proves the server has called, so it must be listed. It doesn't finish the join: the note stays, now as a repair; both credentials work; the first poll with the new one ends the earlier one and the note. If the second try dies, the row and earlier credential stay after 30 min and a third try gives the same row. Decision 2 didn't cover this case; this is the correct reading |
| Repair slower than 30 min | **Accept.** The server works and the terminal is right. The app will have said "stopped", and the row keeps the `addId` of the join before. Rare, harmless, and the list shows the server in contact |
| Plain download error | **Accept.** Needs 30 minutes to pass before the release download, so a very slow line. Nothing stays behind. My spec left `join.sh` out. When that file is next edited, say the agreed sentence on a 410 |
| `start()` untested | **Accept.** Proven on the real server above. Without the call, contact still works, but a silence that began at a restart would not be stored. Not worth a test that starts the whole server |
| `list()` leaves out never-called servers | See section 4 |

## 4. What PR 2 must check

PR 2 already contains this commit. Read at 38db9ad0:

- **Fine:** `address`, `reachable`, `send` with a file and the project download survived. A server that has called stays listed after a box restart, before it calls again,
  so its tasks are picked up. A failed first join can't hide the working server. The task engine is given the server with each task, so one that appears later is found.
- **Finding 2** above.
- **Test:** joined but never called: no task goes there; after its first poll, one can, without a box restart.
- **Test:** during a repair the server stays listed and keeps its tasks.
- **Test:** with an unreadable server list the box still starts. PR 2 reads `list()` at start, and `list()` throws then; `start()` here only protects its own read.
- The 10 minutes before a task moves must not use `silentSince`. They don't today.

## 5. My spec, tested against the result

- It didn't say what a poll with the earlier credential means during a second try; Dev's reading is right.
- It assumed the agreed sentence could always be shown; it can't while `join.sh` downloads.
- It made one save the only proof of a first call and didn't ask what happens when that save fails (finding 1).

## 6. Not checked

- The full test suite: Dev's report. Main has since gained two commits (#565); they merge without conflict, but I ran nothing on the merged result.
- A box and server on different machines, a public address, a real slow line (the 30 minutes were simulated by moving the box's clock).
- Finding 1 on a real full disk: simulated with a folder that can't be written.
- Finding 2 and the unreadable list in PR 2: read in the code, not run.

## 7. How it ran

- A safety rule refused the first command that wrote the test script; after approval it was created with the file-writing tool.
- The first run of the independent case was useless: a function in my script was named `cut` and hid the standard command, so it called itself for 67 minutes. The lead
  deleted that machine. Renamed, run again with a time limit; only those runs count.
- Four VMs in all, named `dev-better-ui-run-…`; all deleted. No snapshot made.
