# Owner review: own servers (#486), PR 3 "Add, list and remove" (2026-12-26)

```
VERDICT: SIGN OFF
COMMIT: 74096453a2 (own-servers-pr-3-add-list: 8bb6f0b520 and the commit that adds `box` to the list)
CORPUS: none applies. End to end on throwaway machines: Debian 12 and Ubuntu 24.04 servers, evidence/own-servers-2026-12-26/result-pr3.txt
UNVERIFIED: the lead's full check on this head; two real servers at once; a real Freestyle task; a power cut
CHANGES: none blocking. PR 4 must change two sentences (point 1)
NEXT: lead merges when the full check passes, then PR 4; release both together; then the checks by hand below
```

## What was tested

- **Line 5 as one run**, with a real box server, a real joined server and a scripted model:
  - Removed with a running task, box killed and started in between: the task ends there, one result, its commit on the box. Then the server is clean, and the row and the coordinator's files are gone.
  - Clean-up made to fail: the row says so. Remove again cleans it.
  - Remove pressed 0.3 s into a launch: one result.
  - Silent with a running task: the chat is told once. Continued from the chat, the task goes on once on the box with its delivered commit. Heard again, the server stops it.
- **Line 2, a real repair refused by the safety check:** ends as `not_isolated`; new tasks and the follow-up of a task it holds run on the box. A good repair never shows it.
- **Line 9, servers without their own npm:** a good npm install at a task's start works; a broken one reaches the agent once. pnpm is found, but no pnpm install was run at a task's start.
- **Servers joined before the update:** a store written by main's code and read by this branch gives reconnecting, updating, ready. The server takes tasks again with nothing to redo.
- 484 tests of the 17 related files pass at 8bb6f0b520, the three flaky ones included, and 214 of the four files around the last commit. None of the flaky failures points to this branch.
- Twelve deliberate breaks: ten were caught. One was harmless, as a second guard holds. One was missed (note 1).

## Your questions

| Question | Answer |
|---|---|
| Unreadable list | Never counts as "all removed": at start, at a removal and in the app, which gets an error and not an empty list |
| Unsafe server | Gets no new task and no follow-up. A server that sends no readings counts as ready, but it still refuses by itself without a proven safety check |
| Box without a server | No process, file or timer. Placement and Freestyle take the same path as before |
| Freestyle's login shell | Its command is unchanged. It gets two extra variables that nothing there reads. By reading, not run on Freestyle |
| Starting tasks counted by the box (deviation) | Right. A count in the coordinator could stick after a failed launch and block a removal. After a box restart the launch is asked again and refused, as the server is being removed |
| 1.5 GB per recent task, not built | Doesn't matter now. Places already reserve 1.5 GB each, launches on their way are counted, and the server refuses when it has no place or under 1 GB free. Left over: for about 30 s after a start, two servers may be ranked on old numbers |
| `box` in the list | For showing only: not read by placement, removal or the coordinator. A failed disk, memory or processor reading is `null`. Unreadable task records do fail the whole list |

## 1. My brief was wrong: a lost task doesn't go on by itself

- The brief, the spec (US-4) and the design say that a silent server's running tasks "go on elsewhere". **They don't.** The chat gets one message that the task was cut off, and it goes on when the chat continues it.
- Cause: an earlier safety rule (#2350, after my review of 25 Dec). Part of a lost server's record never reached the box, so repeating could send something twice. It holds for Remove and for 10 minutes of silence, and is older than this branch.
- Keep the rule. **PR 4 changes the words:**
  - Unreachable row: "If it isn't back by U, its N tasks are stopped and your chat is told."
  - Remove dialog, no contact: "Its N tasks are stopped. Your chat is told and can continue them from their last saved work."

## Notes (none blocks)

1. **The guard for a launch on its way has no test.** Without it, a server could be cleaned under a starting task. One test in `workers.test.mjs`.
2. **Repairing a server that is being removed, or whose clean-up failed, doesn't cancel the removal.** It is then cleaned all the same, or stays "Not removed". PR 4 must not say "repaired" for such a row.
3. **A box reachable only over Tailscale:** if its last server is removed while silent and the box restarts in the seconds before the task's end is stored, nothing starts the coordinator again and the task stays "running". Reproduced in part (it isn't started). Fix: use the address kept in the coordinator's list.
4. **Workspaces kept from before the update** run the older worker. If a follow-up there has to install and that fails, the round fails instead of going on. Reproduced with the setup command alone. Only boxes that already had a server. Fix: default the marker file to `/dev/null`.
5. If storing a removal fails (disk full), the app says it failed but the removal goes on until the box restarts.

## By hand, after PR 4

1. A stock Ubuntu server joined from Settings over the box's public address.
2. Two servers: load one, the other is chosen. Never done with real servers.
3. The box updated during a task: the task ends normally and the server is never shown as unsafe.
4. The server rebooted during a task, then once with its power cut.
5. Remove with a running task, then once with the server off: read both dialogs against point 1.
6. The box that already has a server: after the update it is listed, with nothing to redo, and takes ordinary tasks.
7. One task on Freestyle whose project installs packages.
8. On a Mac box: the page says why it can't add, and "This box" shows no memory figure.
