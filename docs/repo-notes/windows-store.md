# The box's own window record (remove tmux, steps 1 and 2)

Spec: `docs/superpowers/specs/2026-12-26-remove-tmux.md` and `2026-12-27-remove-tmux-step-2-brief.md`. Code:
`src/server/windowsStore.mjs` (the record); the tmux side is in `src/server/tmux.mjs`. The record is built from Manta's own changes
and compared with each real tmux listing.

A new tmux command that changes a window or a workspace goes in `tmux.mjs`, inside `mirrored`, with a case in the store's
`apply`. A test fails if another server file runs one.

## The three modes

Box config `windowsStore`, set through `config:update`. Read at boot and once a minute, so no restart is needed. An unexpected
error turns the record off until the next server restart (tmux decides).

| Value | What happens |
|---|---|
| anything else (default) | Off. `~/.manta/windows.json` is deleted |
| `"shadow"` | tmux decides; nothing reads the record. After a difference is logged the record takes tmux's version |
| `"decide"` | Chats come from the record; windows without a chat from tmux |

**"decide":**
- A chat's workspace, number, name, folder and marks are the record's; only "active" follows tmux. tmux still gets every change.
- Commands about a chat go to tmux's window id, valid only for the tmux server (start time and pid) it came from. No valid id, or
  the window is gone: only the record changes.
- A workspace's numbers are never given out again.
- A chat whose window tmux lost gets one again in the background, one at a time. If that fails (folder gone, number taken) the chat
  stays listed, and it is tried again after a server or tmux restart.
- A window without a chat that sits on a chat's number is left out of the list. It keeps running.
- When the last tmux command on a window failed or timed out, the next listing takes tmux's version of that window.
- Start: no file or an unreadable one (copied to `windows.json.bad`) imports from tmux. If `topology.json` is newer than the record
  and its chats differ (another version ran in between), tmux's version is taken once, unless tmux has no chats.
- From `"shadow"`, it switches at the first listing where no chat differs.

**Going back:** set `"shadow"` (or remove the setting); tmux decides again at once. Check `unrepaired=0` first. If `unrepaired`
isn't 0, first put the missing folder back and restart the server while still in `decide`. Otherwise that chat leaves the list; its
conversation is kept. Restore in Settings can't bring it back. `topology.json` and `tmux-sessions.json` are written in every mode.
Numbers already closed are forgotten on going back.

## Log lines (server log, counts and kinds only)

| Line | Meaning |
|---|---|
| `[windows] start imported=N` | The record was read from tmux (N windows) |
| `[windows] start compared=N diffs=D` | `"shadow"`: first comparison after the file was loaded |
| `[windows] start decide chats=N diffs=D` | `"decide"` took charge (server start, or the setting changed) |
| `[windows] start unreadable` | `"decide"`: the file couldn't be read; kept as `windows.json.bad` when it was broken |
| `[windows] start topology-unreadable` | `topology.json` couldn't be read, so "another version ran" was not checked |
| `[windows] diff origin= op= kind= chat= n=` | n differences of one kind. `chat=1`: windows with a chat. `mode=decide` is added in `"decide"`, where a difference is logged once, when it appears |
| `[windows] repaired n=1` | A chat got its tmux window again |
| `[windows] unrepaired reason=folder\|taken\|tmux n=1` | It couldn't |
| `[windows] listing-failed` | `"decide"`: tmux couldn't be listed; the record answers (once per run of failures) |
| `[windows] sum compared= skipped= saves= saveFailed= ops= fail= other=` | Hourly and on a normal stop, since the last line. `ops`: Manta's changes by word; `fail` / `other`: differences that count against the gate / only reported. `skipped`: listings that overlapped a change. `"decide"` adds `repaired=` (since last line), `unrepaired=` (chats without a window after a failed repair, now) and `chats=` (now) |
| `[windows] save-failed code=` | The file couldn't be written (logged once; tried again at the next change) |
| `[windows] delete-failed code=` | The file couldn't be deleted when turning off |
| `[windows] off reason=config\|error` | Turned off by the setting, or by an error |

`origin`: `manta` (first comparison after Manta's change), `start` (saved file against tmux at server start), `outside`
(changed with no Manta change), `failed-command` (a tmux command failed since the last comparison), `tmux-restart`.

`kind`: `missing` (tmux has it, the record doesn't), `extra` (the reverse), `moved` (same chat, other number), `chat`, `name`,
`folder`, `owner`, `worktree`, `armed`, `issue`, `owned`, `workspace` (same chat in another workspace, or another start folder),
`active`. Name and folder are compared only for windows running Manta's placeholder.

While tmux shows no chat and the record has some that Manta didn't close, the record is kept and the differences are logged once.

## The gate

```
journalctl --user -u manta-server --since "<start>" -o cat | node scripts/windows-store-gate.mjs
```

Prints PASS, FAIL or NOT PROVEN (exit 0 only on PASS), the counts, each failing line and the operations never seen. FAIL: a
failing difference, a failed save, or `off reason=error`. PASS needs 10,000 comparisons, 20 opens, 20 closes, 5 windows given a
new chat and 2 server restarts; pick `--since` so that it covers 24 hours. A closed workspace (`kill-session`) counts as one close.
In `"decide"`, FAIL is any difference on a chat window except "active" and except a lost window that a repair then fixed, any
`unrepaired`, a failed save, or `off reason=error`. It prints the repairs.

## Real-tmux run

`node --import ./scripts/testSandbox.mjs src/server/windowsStore.e2e.mjs` (private tmux socket and state folder; not in `npm test`;
run it on a throwaway machine).
