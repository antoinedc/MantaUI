# The box's own window record (trial, remove tmux step 1)

Spec: `docs/superpowers/specs/2026-12-26-remove-tmux.md`, "Step 1: design". Code: `src/server/windowsStore.mjs`; the changes are
mirrored in `src/server/tmux.mjs`. tmux decides everything: nothing reads the record. It is built from Manta's own changes and
compared with each real tmux listing; after a difference is logged the record takes tmux's version.

A new tmux command that changes a window or a workspace goes in `tmux.mjs`, inside `mirrored`, with a case in the store's
`apply`. A test fails if another server file runs one.

## Turn it on and off

Box config `windowsStore`: `"shadow"` is on, anything else off. Set it through `config:update`. Read at boot and once a minute,
so no restart is needed. Off deletes `~/.manta/windows.json`. If the trial hits an unexpected error it turns itself off until the
next server restart.

## Log lines (server log, counts and kinds only)

| Line | Meaning |
|---|---|
| `[windows] start imported=N` | No file: the record was read from tmux (N windows) |
| `[windows] start compared=N diffs=D` | First comparison after the file was loaded |
| `[windows] diff origin= op= kind= chat= n=` | n differences of one kind. `chat=1`: windows with a chat |
| `[windows] sum compared= skipped= saves= saveFailed= ops= fail= other=` | Hourly and on a normal stop, since the last line. `ops`: Manta's changes by word; `fail` / `other`: differences that count against the gate / only reported. `skipped`: listings that overlapped a change |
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

## Real-tmux run

`node --import ./scripts/testSandbox.mjs src/server/windowsStore.e2e.mjs` (private tmux socket and state folder; not in `npm test`;
run it on a throwaway machine).
