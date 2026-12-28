# @dev brief: remove tmux, step 1

Launch once the notifications change (#2427) and the agent model picker have shipped. When @dev returns the branch, send it to @tech-lead for owner review. The text to paste is below the line.

---

**Goal.** The box keeps its own list of workspaces and windows from Manta's own actions, and compares it with tmux on every real listing. tmux still decides everything. Nothing changes for the user. Off by default.

**Read first:** `docs/superpowers/specs/2026-12-26-remove-tmux.md` ("Step 1: design" is the contract), `src/server/tmux.mjs`, `src/server/jsonStore.mjs`, `src/server/topology.mjs`, `src/server/tmuxListCache.test.mjs`, `src/server/fixtures/tmuxChainFake.mjs`. Base: latest `origin/main`.

**Files you own**
- New: `src/server/windowsStore.mjs`, `src/server/windowsStore.test.mjs`, `src/server/windowsStore.e2e.mjs`, `scripts/windows-store-gate.mjs`, `scripts/windows-store-gate.test.mjs`, `docs/repo-notes/windows-store.md`.
- Edit: `src/server/tmux.mjs`; `src/server/index.mjs` (wiring only); the notes index in `AGENTS.md` and `docs/repo-notes/README.md`; existing tmux tests only where a fake must accept the longer listing format.
- Nothing else. In particular not `topology.mjs`, `status.mjs`, `rpc.mjs`, `handoff/`, the apps or the iPhone code.

**Build**
1. **Store** (`windowsStore.mjs`): state in memory plus `statePath("windows.json")`, `{version: 1, tmuxStartedAt, workspaces: [...]}`, fields as in the spec. Write with `writeJsonAtomic(..., {mode: 0o600, flush: true})`, only when the serialised content differs from the last saved. One write running, one waiting, the newest content wins. `flush()` waits for both.
2. **Injection.** `tmux.mjs` holds one variable, null by default, set by `setWindowsShadow(shadow | null)`. Null means today's code path.
3. **Mirror.** One helper wraps each tmux change: count it as running, await tmux, apply the change to the record, then count it as finished. If tmux failed, don't apply it; mark it as a failed command and rethrow exactly as now. Put it in the lowest function that runs the command, so direct callers are covered:
   - `newSessionGetIndex`, `newWindowGetIndex`, `createStampedChatWindow` (window and chat id together), both branches of `restoreChatWindow` including `move-window`;
   - `setWindowOption` (all five `@manta-*` marks), `renameWindow`, `renameSession`, `killWindow`, `killSession`, `selectWindow`, `rebaseHolder`;
   - `addOwnedSession` and `removeOwnedSession`, for "made by Manta".
   - Use the number tmux returned. Closing the last window removes the workspace, as in tmux. A new window becomes the active one. Store the folder's real path.
4. **Compare**, in `listProjectsUncached`, on the parsed list **before** the install folder is filtered out:
   - add `#{@manta-forge-issue}` and `#{pane_current_command}` at the end of the window format, and `#{start_time}` at the end of the session format. What `listProjects` returns must stay identical;
   - placeholder = created in chat mode or re-based by Manta, or on import the command is `sh` or `sleep`;
   - skip when a change was running at the start or began before the end; never compare a swallowed listing;
   - kinds: `missing` (tmux has it, the record doesn't), `extra` (the reverse), `moved` (same chat id, other number), `chat`, `name`, `folder`, `owner`, `worktree`, `armed`, `issue`, `owned`, `workspace`, `active`;
   - origins, "never empty over full" and what counts as a failure: as in the spec. Then take tmux's version.
5. **First run:** no file means import from tmux, not a difference. A file means compare it, origin `start`, or `tmux-restart` when tmux's start time changed.
6. **Log**, counts and kinds only:
   - at once: `[windows] diff origin=manta op=new-window kind=name chat=1 n=1`. `op` is a fixed word from the code;
   - hourly and on a normal stop, for the time since the last line: `[windows] sum compared= skipped= saves= saveFailed= ops=new-window:3,kill-window:2 fail=0 other=1`;
   - `[windows] start imported=54`, or `[windows] start compared=54 diffs=0`;
   - `[windows] off reason=config|error`.
7. **Switch.** `index.mjs` reads `windowsStore` from the box config at start and once a minute, unref'd. `"shadow"` is on, anything else off. Off deletes `windows.json`, also at a start with it off. Add its `flush()` to the existing shutdown flush. The hourly line uses the same timer.
8. **Never in the way.** Every entry point catches its own errors, logs `off reason=error` once, and stays off until a restart. A failed save is counted and logged once, and tried again at the next change. No action waits for a save.
9. **Gate script:** log lines on stdin; prints PASS, FAIL or NOT PROVEN, the counts, each failing line, and the operations never seen. The rules are the spec's table. "Windows given a new chat" counts changes of the chat id on a window that already had one: give that its own `op` word.

**Not in this step:** reading anything from the record, number allocation, fewer tmux calls, new controls, renamed calls or fields, `topology.json` and `tmux-sessions.json` changes.

**Tests** (`windowsStore.test.mjs`, with the tmux fake)
- each function in point 3, then a listing: no difference, including a fork through `newWindowGetIndex` plus a mark, and a restore at a given number;
- **the test can fail:** leave out one mirrored change: `origin=manta`, right kind, counted once;
- five chats opened at once: no false difference, and the next quiet listing is compared;
- a window killed by hand: `outside`, not a failure; a chat id changed by hand: a failure;
- restart with the same list: `diffs=0`; with one window gone meanwhile: `start`; tmux restarted: reported, not a failure;
- failed listing, and no chats in tmux: the file is unchanged; Manta closing the last chat does empty it;
- 100 identical listings: no save; a burst of 20 changes: at most a few saves, last content right;
- a throwing store and a full disk: the tmux function returns exactly what it does today;
- `listProjects` returns the same with the trial on, off and before this change;
- a source scan: no other file in `src/server` runs a tmux command that changes windows (the config commands in `local.mjs` are allowed);
- no log line contains a workspace name, window name, folder or chat id.

`windowsStore.e2e.mjs`, not part of `npm test`: the same functions against a real tmux with a private `TMUX_TMPDIR` and `MANTA_STATE_HOME`. Open 60 windows in 6 workspaces, ten at a time; rename, mark, re-base, delete a folder, use a symlinked folder, close, restart the store. Expect no failing difference. Print the time of one comparison: at most 0.5 ms at p95.

**Commands**
```
npm run test:file -- src/server/windowsStore.test.mjs
npm run test:file -- scripts/windows-store-gate.test.mjs
npm run test:file -- src/server/tmux.test.mjs src/server/tmuxListCache.test.mjs src/server/topology.test.mjs
npm run test:file -- src/server/handoff/*.test.mjs src/server/sessionMaterialize.test.mjs
node --import ./scripts/testSandbox.mjs src/server/windowsStore.e2e.mjs
```
Only these while iterating. Once at the end, on a remote VM and not on the live box: `npm run typecheck` and `npm test`.

**Never** touch the live tmux, restart anything or turn the trial on. Public repo: no real workspace names, paths or logs in code, tests or notes.

**Done when**
- the commands above pass, the end-to-end run shows no failing difference, and its output is in your report;
- with the setting absent, no new file, no log line, and the same tmux command count;
- the note says how to turn it on and off, what each log line means and how to run the gate.

**Size:** medium, one PR: about 350 lines of code and 400 of tests (estimate).

**Report:** commit, test and end-to-end output, comparison time, and any function where Manta and tmux disagreed and why. Don't hide such a case with a special rule: it is what this step is for.

**Live check, by the lead after merge and update**
1. Set `windowsStore` to `"shadow"` in the box config through `config:update`. Within a minute the log shows `start imported=` with the right number.
2. After 24 h, including two normal server updates: `journalctl --user -u manta-server --since "<start>" -o cat | node scripts/windows-store-gate.mjs`.
3. PASS: ask @tech-lead for the step 2 brief. FAIL: send the failing lines to @tech-lead. Trouble: set it to `"off"`.
