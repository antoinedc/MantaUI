# Activity poller, status freshness, /events filter

Read this on demand: status.mjs, sidebar status dots, /events kinds. Moved out of the root AGENTS.md with the text unchanged.

## Per-window activity poller (`src/server/status.mjs`)

Runs **on the server** (the Linux box), not on the desktop. Polls every 2s via
local `tmux list-windows -a` + `tmux capture-pane -p -S -40` for every window,
then parses the captured text. No SSH hop — the server IS the box. Publishes
`WindowStatus[]` batches on the in-process bus; the desktop consumes them over
`GET /events` SSE.

**One tmux process per question, not one per window** (#59). Every spawn costs the
server's main thread a fork whose price grows with the server's memory (12 ms at
0.8 GB), so a tick is 2 processes: the `list-windows`, then ALL the captures in
one `capture-pane -t T … ; display-message -p <sep><i> ; …` invocation. tmux stops a
`;` chain at the first failing command, so one window closed between list and
capture fails the batch; that tick falls back to one capture per window. `listProjects`
likewise asks `list-sessions ; display-message ; list-windows` in one process (random
separator per call). Keep new tmux queries batched the same way; `run()` treats a
`;` chain as read-only only when every command in it is.

Detection rules — these are **heuristics over Claude's TUI rendering**, not
a contract. They will break the next time Claude rewords its status line:

- **Running** (`BUSY_RE`): a line matching
  `^[✻✳✶✽✢·*]\s+\S+…[^\n]*\([^)\n]+·[^)\n]*\)` — spinner glyph + verb with
  Unicode ellipsis + parens-with-`·`. The `^` anchor matters: assistant
  messages and code blocks are always indented, so a chat reply that quotes
  `✻ Ruminating… (10s · ...)` does not match.
- **Done** (no match): same line becomes `✻ Cogitated for 39s` — past
  tense, no ellipsis, no parens. Requiring `…` is what distinguishes live
  from done.
- **Subagents**: `^●\s+Task\(` lines whose next ⎿ child within 3 lines is
  `⎿  Running…`. Other tool calls (Bash, Read, etc.) also briefly render
  `⎿  Running…` but they don't get counted because their parent header is
  not `Task(`. Column-0 anchor again — same self-reference trap.

If the indicator goes dark across all windows after a Claude update, dump
`tmux capture-pane -p -S -40 -t <session>:<idx>` while a window is busy and
compare against the regexes. The bottom of an alt-screen has the spinner
~10 lines above the input box, so a naive tail-line check misses it; the
regex matches anywhere in the captured body.

**Chat-mode windows are NOT served by this poller — it skips them.** Their tmux
pane runs `sleep infinity` (the holder); `capture-pane` returns blank output, so
the poller lists windows with their `@manta-session-id` stamp and captures only
unstamped (terminal) ones (`terminalTargets`). Capturing every chat window used
to cost one process spawn per window every 2 s on the server's main thread —
measured 2026-11-02 at ~64% of manta-server's main-thread time with ~50 chat
windows, and a cause of the server going unresponsive under memory pressure.
Do not reintroduce per-chat-window captures. Sidebar status for chat-mode flows through a separate
path: an `onOpencodeEvent` subscription in `App.tsx` calls
`setChatRunning(sessionId, running)` on `session.status` / `session.idle`
and `setChatAttention(sessionId, kind)` on `question.asked` /
`permission.asked` / `*.replied` / `*.rejected`. `applyStatusBatch`
preserves chat windows' prior status across poller ticks (looking up
`w.opencodeSessionId`) so the poller never clobbers the live SSE state.
Attention kinds: `"idle"` (running→idle while user wasn't on the window,
amber dot), `"question"` (Question tool blocked the turn, pulsing red
dot + `?`), `"permission"` (permission.asked blocked a tool, pulsing red
dot + `!`). `chatAutoAllow` suppresses `permission.asked` at the bus
layer in both transports, so the sidebar naturally stays quiet in trust
mode.

## Status freshness + the `/events` filter (spec 2026-11-17-ios-stability-and-status-freshness)

- **`/events` filter (C1).** A WS connection may pass `?kinds=a,b` and send `{"type":"kinds",…}` /
  `{"type":"focus","sessions":[…]}` messages; the heavy stream subs (`flush`, `toolOutput`, `messageChanged`)
  then reach it only for focused sessions. Pure logic: `createEventFilter` in `events.mjs`. The desktop sends
  neither, so it still gets everything. iOS derives its kinds from its raw-frame registrations (see
  `mobile/native/AGENTS.md`), so a new kind an iOS store consumes must be registered there or it never arrives.
- **Status is reconciled, not only event-driven.** `statusReconcile.mjs` re-reads opencode's active sessions and
  pending asks on every (re)connect and every 45 s, publishing only differences through the normal path; the
  opencode event reader aborts and reconnects after a stall (no bytes for 90 s, armed only after a heartbeat).
  Row status carries `attentionBelow` (an ask somewhere beneath the row); clients show "waiting" from
  `attention ?? attentionBelow`. Every client treats a `runningSet` frame as the start of the replay and clears
  ask badges first.
- **`status` batches are published only when they change** (plus once per new subscriber).
- **`POST /api/diagnostics/ios`** stores the iPhone's MetricKit reports (OS kills, hangs, CPU/memory/disk
  exceptions, which Crashlytics never sees) under `~/.manta/ios-diagnostics/` (500 files / 50 MiB / 30 days).

