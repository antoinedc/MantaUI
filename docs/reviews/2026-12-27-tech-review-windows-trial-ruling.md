# Window record trial: ruling on the line of 27 Dec 09:33:55

**Harmless. Step 1 passes.** An agent's script opened a tmux window of its own 0.6 s before the comparison, in the same gap as a
switch of window made by Manta. The record had not lost anything. No product fix, no second trial, no new set-aside.

Next: `docs/superpowers/specs/2026-12-27-remove-tmux-step-2-brief.md`.

## What happened at 09:33:55
Sources: server log, systemd log (one line per window tmux opens), the agent's stored command with its times, the scripts' own log files.

| Time | What |
|---|---|
| 09:33:49.1 - 55.5 | An agent of another project runs a command that starts a build in its own tmux session |
| 09:33:54.516 | tmux opens one window, the only one between 09:33:35 and 09:34:09 |
| 09:33:55.093 | The line: `origin=manta op=select-window kind=missing chat=0 n=1` |
| 09:34:11.05 / 11.69 | The same agent starts a second script: `outside missing 1` |
| 09:35:03.65 / 05.86 | The build writes its last log line, its window closes: `outside extra 1` |
| 09:44:22.17 / 25.22 | The second script ends, its window closes: `outside extra 1` |

- **"Opened by the manta-agents tmux server" says nothing about who asked.** There is one tmux server for all workspaces; it was started
  for that workspace, so its command line carries the name.
- **Why it was marked `manta`:** the origin is the last thing that happened since the previous comparison. Manta selected a window in
  the same gap, so the script's window was put down to Manta. Selecting a window only moves the "active" mark; it can't add one.
- **It came right at once:** the record took the window at that comparison; both windows then left with the two scripts. The saved file
  matched tmux with 0 differences at the next restart (11:36:26).

## Why the set-aside script still counted it
It compares the lowest number of outside windows in the 3 hours before and after. At 10:00 the same agent restarted two servers:

| Time | Lines | Total |
|---|---|---|
| 09:57 | before | -1 |
| 10:00:10 | two servers closed, the restart script's own window | -2 |
| 10:00:22 | two servers opened again | 0 |
| 10:00:38 | the restart script ends (its log ends at 10:00:37.8) | -1 |

So "-2 after" is a 12-second dip 26 minutes later, back at -1. It is not a lasting change.

**My rule was weak both ways.** Such a dip can also hide a lasting +1. So I did not rely on it for the other lines either:

## Checks that do not use that rule
1. **All nine failing lines have a named cause.** Seven are windows opened by an agent's script or a server restart script (the opening
   is in the systemd log within 8 s before each line). Two are closings: a script whose log ends 3 s before the line, and one that ended
   while Manta's server was restarting (16:51:02, line at 16:51:06).
2. **The windows add up.** tmux opened 953 in the trial: 681 by Manta, 266 the record reported as outside, 6 left over. In the hour of
   the line: 45 = 38 + 7, none left over. The 6 were never in a comparison as missing; the likely reason is a window that
   opened and closed between two listings.
3. **Manta opened no window without a chat:** each hourly line has as many windows opened as chats set.
4. **No chat was ever wrong.** 48,090 comparisons, 681 opens, 684 closes, 103 new chats in an existing window, 10 restarts: 0 differences
   on a window with a chat, except the active mark (known, reported only). A lost Manta window would show there.
5. **Now** (27 Dec, after the 23:20 restart): 56 windows in the record, the same 56 in tmux, same numbers and chats.

No failed save, no switch-off by an error, no failed tmux command.

**The pass rule is not loosened.** The gate script still prints FAIL on these lines. The verdict task's own rule says a line that still
counts is looked up, and fails only if nothing explains it. This one is explained.

## What the trial did not show
Eight operations never ran live: `chat-window`, `move-window`, `set-armed`, `set-issue`, `rename-session`, `kill-session`, `rebase`,
`disown`. The real-tmux run of step 1 calls them all; I did not run it again. Step 2 must run it with the record deciding.
