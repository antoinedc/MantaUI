# Can Manta drop tmux? (2026-12-26, base 26aab25a)
**Verdict: yes, remove it entirely, in steps. Do it for simplicity, not speed.**

**Not measured:** this ran on a separate machine with no access to the live box. Live counts below come from earlier dated notes. The whole-server test failed to run (wrong request format) and was dropped. M = measured today on a private tmux, D = earlier note, E = estimate.

## 1. What uses tmux
| Use | Needs tmux, or a record? |
|---|---|
| Chats, agents' and tasks' windows | Record. The window only runs `sleep infinity` (`tmux.mjs`, `CHAT_HOLDER_CMD`) |
| Workspaces, names, order, active window, owner, worktree stamps | Record |
| Window identity (workspace + index): pins, prompt history, task records, iPhone routes | Record; indexes must never be reused |
| Restart / reboot | Chats live in OpenCode. `topology.json` already copies the chat list |
| Peers tools, status dots | Record for chats; tmux screen capture only for terminals |
| Terminals and AI CLIs | A real terminal, but hidden in the apps since #2324 (merged; release state not checked) |
| Claude sign-in, CLI install | node-pty, not tmux |
| Setup scripts, service file, Mac smoke test | Only because of the above |
| Own servers (worker) | No tmux use found in `src/cli` |

## 2. What users lose
- Windows left running in tmux are no longer listed by Manta. They keep running and SSH still reaches them.
- `tmux attach` no longer shows Manta's workspaces. Chats only ever showed an empty pane there.
- Usage (D): 20 Dec, 187 of 190 windows were chats. 23 Dec, 4 of 41 had no conversation: one was Manta's placeholder, one ran a command. Age and last activity: not measured.

## 3. Performance
| | 41 chats | 190 chats |
|---|---|---|
| tmux part of creating a chat, p50 (M) | 19 ms | 24 ms |
| Full list, p50 (M) | 6 ms | 11 ms |
| Same list from memory, p50 (M) | 0.1 ms | 0.2 ms |
| Status poll without terminals, p50 (M) | 5 ms | 7 ms |
| Processes / memory, incl. one test shell (M) | 84 / 19 MB | 382 / 52 MB |

- Two 2-second polls mean at least about 60 tmux starts a minute (E, from code). The apps' list is already served from memory.
- **Faster for the user: nothing noticeable.** Slow parts are elsewhere (D): OpenCode calls and saves (a handoff took 21 s), rebuilt answers on the server's main thread (63% busy on 23 Dec), a full machine. The old tmux cost, 54 ms of blocking per process start, was already cut to 0.2 ms.

## 4. Simplicity
- Goes: most of `tmux.mjs` (997 lines), `status.mjs` (238), restore in `topology.mjs` (358), their tests (about 2,450), locale, timeout and empty-list special cases, the install dependency.
- Bugs of this class: empty session lists (#794, #591), windows in the wrong place (#1849), all sessions killed on restart (#1207), reused indexes (guards in `delegate.mjs`, `sessionMaterialize.mjs`).
- New: one store with the same functions, about 400-600 lines plus tests (E). 63 non-test server files mention tmux, mostly as a name; don't rename them now.

## 5. Options
| | Verdict |
|---|---|
| a. Keep | Works, but keeps the bug class |
| b. Chats leave, terminals stay | Two sources of truth for a hidden feature. Only as a stage |
| **c. Remove** | **Choose** |

If lasting terminals return: OpenCode 2.6.7, the version we pin, has an experimental persistent-terminal API with its own helper process (seen in the binary, survival not tested). Others: shpool 0.11.8 (18 Dec 2026, Apache-2.0, 2,053 stars), zmx 1.0.2 (24 Nov 2026, MIT, 2,352 stars). abduco and dtach look dormant. node-pty 1.1.0 (Dec 2025, MIT, 7.8M downloads a week) does not outlive the server by itself. Sources: npm and GitHub, 26 Dec 2026.

## 6. Steps
| # | Step | Size (E) | App release? |
|---|---|---|---|
| 1 | Store behind today's functions, filled from tmux and compared on every listing; tmux still decides | M | no |
| 2 | Store decides. Import all chats once with the same workspace, index, name, folder and stamps. tmux windows stay for one release as the way back; changes are written to both | M | no |
| 3 | Stop creating windows and polling; close only Manta's own `sleep` windows. Never touch others | S-M | no |
| 4 | Sign-in without a terminal (designed: branch `needs-tech-check-remove-the-term-job_9d9aa632…`), then delete terminal code | M-L | yes |
| 5 | Drop tmux from setup, service file and tests; review `KillMode=process` separately, since updates rely on it | S | no |

Gate before 2: a full day on the live box with no difference between store and tmux.

**Risks:** losing the chat list (atomic writes, backup, never save an empty list over a full one); index reuse (never reuse); code that relies on a window's live folder; a workspace with only terminals disappears from the list; older apps opening a terminal window need a clear refusal.

**In flight:** asks makes it easier (it wants chats with no window). One-conversation handoff: easier later, but it moves windows, so do step 2 after it settles. Notifications: only looks up names, neutral.

## Decision for the user
Accept that programs left in tmux are reachable only over SSH, no longer listed by Manta? Recommended: yes.

## Before building
Lead, read-only on the live box: `tmux list-windows -a -F '#{?@manta-session-id,chat,other} #{pane_current_command} #{window_activity}' | sort | uniq -c`, and the `[latency] spawn` and `poller` lines.

## Added later on 26 December
- **Decision:** the user chose removal and accepts that programs left in tmux are reachable only over SSH. Spec: `docs/superpowers/specs/2026-12-26-remove-tmux.md`.
- **Live counts from the lead:** 54 windows in 6 workspaces, 45 on the placeholder, 7 without a chat, about 74 tmux starts a minute at 0.3-0.5 ms.
- **Correction to section 1:** not every chat window runs the placeholder. A forked chat's window runs a shell.
