# @dev brief: remove tmux, step 2 (the record decides)

Step 1 passed: `docs/reviews/2026-12-27-tech-review-windows-trial-ruling.md`. When @dev returns the branch, send it to @tech-lead for
owner review. The text to paste is below the line.

## Approach chosen
| Option | Verdict |
|---|---|
| Serve every list from the record, ignore tmux | No. Windows without a chat would vanish now; that belongs to step 3 |
| **Chats from the record, windows without a chat from tmux** | **Chosen.** Outside windows (about 270 a day on the live box) keep showing as today, and no longer look like faults |
| Leave tmux in charge, only stop reusing numbers | No. Keeps the lost-window bugs this work is for |

Behind the existing setting first, on by default only after a good week: going back is then a setting, not a downgrade.

---

**Goal.** With box config `windowsStore: "decide"`, a chat's workspace, number, name, folder and marks come from Manta's own record. tmux
gets every change too, at the same number. A chat no longer disappears because its tmux window did.

**Read first:** `docs/superpowers/specs/2026-12-26-remove-tmux.md` (rules for every step), `docs/repo-notes/windows-store.md`,
`src/server/windowsStore.mjs`, its test and `windowsStore.e2e.mjs`, `src/server/tmux.mjs`, `src/server/topology.mjs`,
`src/server/syncState.mjs`, the restore calls in `src/server/rpc.mjs`. Base: latest `origin/main`.

**Settled, don't reopen**
- Modes: `"shadow"` as today, `"decide"` new, anything else off. The default stays off in this PR. No new screen, control or setting on screen.
- With the setting off or `"shadow"`, behaviour and tmux commands stay exactly as they are.
- tmux is changed first, then the record. No action waits for the disk.
- Still one tmux listing per refresh. Fewer tmux calls is step 3.

**Build**
1. **The list.** In `"decide"`, what `listProjects` returns is built from the record, same shape as today:
   - a window with a chat: everything from the record, except `active`, which follows tmux;
   - a window without a chat, and a workspace that has only such windows: from the last good tmux listing, as today. Never logged as a failure;
   - "attached" from tmux. Workspaces in the record stay listed, with their "made by Manta" mark, when tmux doesn't have them.
     `reconcileOwnedSessions` must not drop those, and `listSessionNames` must count them as taken;
   - a listing that failed or overlapped a change: the record plus the last known windows without a chat. No empty list.
2. **Chats tmux and the record disagree on** (compared only on a clean listing, as today):
   - only tmux has it: add it to the record, log it as a failure. A closed chat can't come back this way: closing changes tmux first;
   - only the record has it: keep it, and give it a window again (point 5);
   - they differ in number, name, folder, mark or chat id: the record stays. Log it;
   - exception: the last tmux command on that window failed or timed out. Then the next clean listing decides for that window only.
3. **Numbers are never given out twice.** The record keeps the next number per workspace name, above every number it has seen there,
   windows without a chat included. It survives closing the workspace and follows a rename.
   - Every create (`newWindowGetIndex`, `createStampedChatWindow`, the path in `newWindow` that remakes a missing workspace) asks tmux for
     that number. Taken in tmux: use the next one, at most a few tries. Two creates at once never get the same number.
   - A workspace name never seen before keeps tmux's own first number. A known one: create, then move the window to its number, as
     `restoreChatWindow` does.
4. **Never touch a stranger's window.** Another program can take a chat's number in tmux once the chat's window is gone. So the record
   stores tmux's own window id (`#{window_id}`, from the create command or the listing), valid only for the tmux start time stored with it.
   - Every tmux command about a chat (rename, close, select, mark, re-base) targets that id, not workspace and number.
   - No valid id, or tmux says the window is gone: change the record, send nothing to tmux, no error to the user.
   - A different tmux error: as today, thrown (or swallowed) as each function does now, and the record is not changed.
   - A window without a chat: workspace and number, as today. If one sits on a chat's number, the chat keeps the number and the other is
     left out of the list; it keeps running.
5. **Repair in the background.** A chat without a tmux window gets the holder window at its number, detached (`-d`), with all its marks.
   One at a time, never delaying a list or an action. Reuse `restoreChatWindow`'s parts. If it fails (folder gone, number taken), the
   chat stays listed; try again only after a server or tmux restart. This also covers a reboot.
6. **Start.**
   - No file, or an unreadable one (keep a copy as `windows.json.bad`): import from tmux, then decide.
   - A version 1 file: use it, fill in the ids and next numbers from the first listing.
   - **Another Manta version ran in between:** `topology.json` is newer than the record's last save and its chats (workspace, number,
     name, chat id) differ. The record is out of date: take tmux's version once. Never when tmux has no chats.
   - Changing the setting while running: `shadow` to `decide` only after a clean listing without a chat difference; `decide` to `shadow`
     lets tmux decide again; off deletes the file.
   - An unexpected error in the store: as today, off until the next restart, tmux decides, one log line.
7. **Keep for the way back:** `topology.json` and `tmux-sessions.json` are still written. "Restore" in Settings still works and normally
   finds nothing to do. Removing them is a later step.
8. **Log**, counts and kinds only: the lines of today, plus `repaired=`, `unrepaired=` and `chats=` on the hourly `sum` line, and
   `[windows] start decide chats=N diffs=D`. The gate script accepts both modes. In `"decide"` it fails on any difference on a chat
   window except `active` and except one that a repair fixed after tmux lost the window, on a failed save, and on `off reason=error`.
   It prints the repairs. Its `shadow` rules don't change.

**Files you own:** `src/server/windowsStore.mjs`, `src/server/tmux.mjs`, the wiring in `src/server/index.mjs`,
`scripts/windows-store-gate.mjs`, their tests, `windowsStore.e2e.mjs`, `docs/repo-notes/windows-store.md`. If another file has to change,
say why in the report. Not the apps, not `handoff/`, not `delegate.mjs`.

**Out of bounds:** fewer polls, closing holder windows, hiding windows without a chat, renaming `tmux:list`, `tmuxSession` or
`windowIndex`, deleting old code, special rules for a program's or workspace's name.

**Tests** (each must fail without the change it covers)
- off and `"shadow"`: same results and same tmux commands as before;
- `"decide"`: every operation in `OPERATIONS`, then a listing: the list equals the record and tmux, no failure;
- a chat's tmux window killed by hand: still listed, same number, name and marks; repaired;
- the same, then another program takes that number: closing and renaming the chat never reaches that program;
- tmux gone, then back empty: the list never shrinks; all chats repaired; one with a deleted folder stays listed;
- close the highest and a middle chat, open two: new numbers. Again after a server restart and after closing the whole workspace;
- ten chats opened at once while another program opens windows: ten different numbers, no failure;
- windows without a chat opened and closed right after a Manta change: they appear and go, no failure logged;
- a close or rename that times out but happened: no closed chat comes back, no old name;
- another version ran in between and opened, closed and renamed chats: its result is kept. The same file but tmux empty: the record is kept;
- broken file, full disk, throwing store: the actions still work;
- no log line contains a name, folder or chat id.

**Real tmux run:** extend `windowsStore.e2e.mjs` to run in both modes with a private socket and state folder: all operations (eight were
never seen live: `chat-window`, `move-window`, `set-armed`, `set-issue`, `rename-session`, `kill-session`, `rebase`, `disown`), a killed
window, a killed tmux server, a stranger on a chat's number, a server restart. Building the list for 60 windows: at most 0.5 ms at p95.

**Commands.** While iterating, only:
```
npm run test:file -- src/server/windowsStore.test.mjs
npm run test:file -- scripts/windows-store-gate.test.mjs
npm run test:file -- src/server/tmux.test.mjs src/server/tmuxListCache.test.mjs src/server/topology.test.mjs src/server/syncState.test.mjs
```
Once at the end, on a short-lived remote VM that you delete: the real tmux run, `npm run typecheck`, `npm test`.

**Never** touch the live tmux, restart anything or change the live setting. Public repo: no real workspace names, paths or logs.

**Done when** the tests and the real tmux run pass, off and `"shadow"` are unchanged, and the note explains the three modes, how to go
back, and each log line.

**Size:** medium to large, one PR.

**Report:** commit, test and real-run output, list-building time, every deviation, every case left unhandled.

**On return:** send the branch to @tech-lead for owner review.

## For the lead, after merge and update
1. Before: check that no handoff change is being built. Step 2 waits for that work to settle.
2. Set `windowsStore` to `"decide"`. The next hourly line must show `chats=` equal to the number of chats in tmux, `unrepaired=0`.
3. Create a routine at that moment: daily for seven days, the gate on that day's log, plus the chat count before and after each update.
4. Seven days without a failure, at least two updates: ask @tech-lead for the small change that makes it the default for everyone, then step 3.
5. Trouble: set it back to `"shadow"`; tmux decides again. First check `unrepaired=0`; if not, use Restore in Settings afterwards.
