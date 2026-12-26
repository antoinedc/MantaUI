# Remove tmux: spec

26 December 2026. Base: `26aab25a`. Study: `docs/reviews/2026-12-26-tech-review-remove-tmux.md`. Step 1 brief: `2026-12-26-remove-tmux-step-1-brief.md`.

**Decided by the user (26 Dec):** remove tmux entirely, starting once the notifications change (#2427) and the agent model picker have shipped. Programs left in tmux are reachable only over SSH and no longer listed in Manta.

**Why:** simpler code and one family of window bugs gone. Not speed.

## Today, on the live box (measured by the lead, read-only, 26 Dec 19:48)
- 54 windows in 6 workspaces. 45 run the idle placeholder. 7 have no chat: Manta's own and six of the user's, three of them running development servers.
- So 2 chats run something else than the placeholder. Forked chats do this by design: a fork opens a shell, not the placeholder (`opencode:fork-session` calls `newWindowGetIndex` without chat mode).
- About 74 tmux starts a minute (29 + 29 + 16), 0.3-0.5 ms each: some 30 ms a minute. tmux itself uses 4 MB.

## Rules for every step
1. No program the user runs is ever closed, typed into or renamed.
2. Every chat keeps its workspace, position number, name, folder and marks. The apps' calls and answers keep their shape.
3. No new control, setting or step for users.
4. Each step ships alone, through a normal update, and can be undone by going back one version.
5. The names `tmux:list`, `tmuxSession` and `windowIndex` stay. Renaming them is not part of this work.

## The five steps
| # | What | Done when | Way back | Size | App release |
|---|---|---|---|---|---|
| 1 | **Record alongside.** The box keeps its own window list from its own actions and compares it with tmux. tmux decides | The gate below says PASS | Turn the trial off; nothing reads the list | M | no |
| 2 | **Record decides.** Lists, names, order and marks come from the record. Every change is still written to tmux, at the same number | An update keeps every chat's workspace, number and name; a week with no lost or mixed-up chat | tmux still holds the same list: go back a version | M | no |
| 3 | **Stop creating windows and polling tmux.** Close only windows running Manta's placeholder. Peers and status stop reading screens. The user's windows leave Manta's lists and keep running | No tmux start in the server's minute log; the user's programs still run | The record rebuilds the windows on the previous version (existing restore) | S-M | no |
| 4 | **Remove terminals.** Claude sign-in as a plain process first (designed 24 Dec, branch `needs-tech-check-remove-the-term-job_9d9aa632…`), then the terminal code in the apps and the server | A real sign-in works on Linux and Mac; no terminal code left | Previous version | M-L | desktop, web, iPhone |
| 5 | **Remove tmux from install, update, service files, tests and notes** | A machine without tmux installs, updates and restarts with its chats | Previous version | S | no |

**Order.** 4 can run beside 2 and 3. 5 comes last.

**To settle in the later briefs, not now**
- Step 2: a closed window's number is never given out again. tmux does reuse it (tested), and pins and typed history are stored by number, so today a new chat can inherit a closed one's. Step 2 also replaces `tmux-sessions.json` and `topology.json`.
- Step 2 starts after the one-conversation handoff has settled: it moves windows.
- Step 3: forked chats run a shell, so "close only placeholders" leaves those shells running. That is right: a program may be running there. One has `aws` running now.
- Step 5: updates rely on `KillMode=process`, for more than tmux. Check before changing it.

## Step 1: design

### What is stored and where
One file, `~/.manta/windows.json`, version 1, mode 0600, about 20 kB for 54 windows (estimate).
- Workspace: name, start folder, made by Manta or not.
- Window: number, name, folder, chat id, worktree, owner, viewer mark, linked issue, active, and whether it runs the placeholder.
- tmux's own start time, to recognise a tmux restart.

| Where | Verdict |
|---|---|
| **New JSON file through the shared atomic writer** (`jsonStore.mjs`) | **Chosen.** Small, read once at start, already covers temp file, rename, one writer at a time and flush to disk |
| Extend `topology.json` | Chats only, and it is today's restore point. A trial must not touch it |
| Table in `state.sqlite` | Ties the sidebar to a large store with its own migrations. No query needs it |
| Its own SQLite file | Nothing gained for one small list that is always read whole |

### Libraries considered
npm, read 26 Dec 2026.

| Library | Verdict |
|---|---|
| `node:sqlite` (in Node, already used) | See above |
| `better-sqlite3` 13.2.0, MIT, Nov 2026, 17.4M downloads a week | Native build, for a list of 54 rows |
| `lowdb` 8.0.3, MIT, Dec 2026, 1.8M | A wrapper around reading and writing one JSON file: we have it |
| `write-file-atomic` 8.0.0, ISC, Sep 2026, 128M | Same job as `jsonStore.mjs` |

None added.

### How it stays an honest test
The record must come from **Manta's own actions**, not from copying tmux on each poll: a copy always matches and proves nothing.
- Each function in `tmux.mjs` that changes tmux also applies the same change to the record, once tmux has accepted it.
- Each real tmux listing is then compared with the record. No extra tmux start: three fields are added to the listing Manta already asks for.
- After a difference is logged, the record takes tmux's version, so each is counted once.

| Origin | Meaning | Counts as |
|---|---|---|
| `manta` | First comparison after one of Manta's changes | **Fail** |
| `start` | The saved file differs from tmux when the server starts | **Fail** |
| `outside` | They matched, Manta did nothing, tmux changed: a window closed or renamed by hand | Reported. **Fail** if a chat's number, chat id, owner, folder or other mark changed, or a chat appeared: nobody does that by hand |
| `failed-command` | The tmux command itself failed or timed out | Reported |
| `tmux-restart` | tmux's start time changed: a reboot | Reported |

- The active window is reported, never a failure: people move it by attaching.
- Name and folder are compared only for windows running the placeholder: a shell can change its own.
- Folders: tmux gives the real path and adds " (deleted)" when the folder is gone (tested on tmux 3.4). The record stores the real path and the comparison ignores that ending.

### Several changes at once
A listing is compared only if no change was running when it began and none started before it ended. Otherwise it is counted as skipped and the next one is compared.

### Never empty over full
- A listing that failed, or found no tmux, is never compared or saved.
- If tmux shows no chat while the record has some, and Manta didn't close them, the record stays as it is.
- After a reboot, tmux comes back with few windows and the record follows it. Harmless in this step: nothing reads it, and `topology.json` is still the restore point.

### Cost
- Saved only when the content changed; a burst gives at most one write running and one waiting. Nothing waits for the disk.
- Comparison: at most 0.5 ms at p95 for 60 windows, no tmux process added.

### Turning it off
- Off by default: box config `windowsStore`, on only when it is `"shadow"`. Server-only and not on screen, like `asks.trialProjects`. Read once a minute, so no restart is needed.
- Off: no code of it runs and its file is deleted. Nothing to migrate back.
- Any unexpected error in it turns it off until the next restart, with one log line. It can never fail or delay an action.

### The gate
`scripts/windows-store-gate.mjs` reads the server's log and prints one word and the counts. The log carries counts and kinds only, no names, folders or ids.

| Result | When |
|---|---|
| **FAIL** | Any failing difference above, a save that failed, or the record turning itself off |
| **PASS** | None of these over 24 h, with at least 10,000 comparisons, 20 windows opened, 20 closed, 5 windows given a new chat (a clear or a handoff) and 2 server restarts |
| **NOT PROVEN** | No failure but too little seen. Go on, at most three days; then the lead does the missing actions by hand |

The comparison bar is under half of what 16 listings a minute give in a day. The others are my choice; the normal updates should give the restarts.
