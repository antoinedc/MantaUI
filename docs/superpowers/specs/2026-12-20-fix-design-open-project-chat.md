# Fix design: opening a project chat takes 44–73 s (2026-12-20)

Author: @tech-lead · Status: fix design, root cause CONFIRMED (code + live counts) · Base: `origin/main` 03695bf5
Follows `2026-12-20-fix-design-tracker-pass-freeze.md` §9 (branch `box-saturation-round-4-remaining`).

**Choice:** answer "which chat windows hold which sessions, and how recently was each active" from opencode's own database in ONE
primary-key query (off the main thread, through the existing `dbTasks` worker), instead of one opencode HTTP read per chat window.
Keep today's HTTP pass as the fallback when the database can't be read. No response shape changes.

## 1. Problem and root cause

**Behaviour.** Clicking a project's Conversation tab (also the Sessions tab and "Tell Manta…", which make the same call) waits 44–73 s.

**Root cause (CONFIRMED).** To pick "the most recently active chat Manta leads in this project", the box reads the session record of
**every chat window of every workspace**, one opencode HTTP request per window, four at a time, and only then sorts them by last update:

- `openProjectChat` → `projectChat` (`src/server/agents.mjs:9414–9428`) → `ledChatsByActivity` (`:9315`) → `chatWindowsByActivity()` with
  the default `maxAgeMs = 0` (`:9318`, `:9358`): a **fresh** pass, never the 30 s-old one.
- The pass (`startChatWindowsPass`, `:9339–9356`) lists all tmux windows, keeps those with a session id, and calls `oc.readSession` for each
  (`:9343–9346`, `CHAT_WINDOW_READS = 4`).
- A fresh caller that arrives while a pass is under way **waits for it to end and then starts another one** (`:9363–9368`), so one click can
  cost two full passes.
- The sort needs every record before it can answer, so `limit: 1` saves nothing: all reads happen first.

The cost grows linearly with the number of open windows on the whole box, not with the project's own chats. 88 of the 187 windows are
background-job windows (`@manta-owner=job`) that never win for most clicks but are still read.

The same pass also serves `ledChatsByProject` (sidebar nesting, chat supervisor; `:9380`, 30 s cache) and the routine chat lookup
(`:9495`), so the box pays the same ~187 reads in the background up to twice a minute (INFERRED from the code; those reads carry the
caller's label, not "open-project-chat").

### Evidence

| # | Observation | Value | Kind | Source |
|---|---|---|---|---|
| 1 | Chat windows with a session id on the box | **187** of 190 windows, 17 workspaces (88 job, 2 view, 97 user) | MEASURED | `tmux list-windows -a -F '#{@manta-session-id}…'`, 14:3x UTC |
| 2 | opencode reads per click | 13:58 + 13:59 = 133 + 54 = **187**; 13:48 + 13:49 = 52 + 134 = **186**; 13:45 = **362** for **2** calls | MEASURED | `[latency] oc-req … rpc:agents:open-project-chat n=…` |
| 3 | Click duration | 44.2 s and 45.0 s (13:45), **72.9 s** (13:49), **73.5 s** (13:59); 19 Dec: 3.9–16.7 s | MEASURED | `[latency] rpc … agents:open-project-chat` |
| 4 | Time spent in those reads | 157.7 s + 26.2 s = 184 s of request time for the 13:59 click; at 4 in flight ≈ **46 s** of its 73 s | MEASURED (sum) / INFERRED (÷4) | oc-req `sum=` |
| 5 | Per-read latency under today's load | p50 222–562 ms, p95 1.2–5.5 s, max 18.6 s | MEASURED | oc-req lines above |
| 6 | The rest of the 73 s | waiting for a pass already under way (the "fresh caller waits, then runs its own" rule) and for the opencode pool queue | INFERRED | code `:9363`; not traced per call |
| 7 | Same facts from opencode's DB, read-only, live 14 GB `opencode-v2.db` | `SELECT id, parent_id, directory, agent, metadata, time_created, time_updated FROM session_v2 WHERE id IN (186 ids)`: **185 rows, 70 ms cold, ~11 ms warm**; plan `SEARCH session_v2 USING COVERING INDEX sqlite_autoindex_session_v2_1 (id=?)` | MEASURED | `node:sqlite` with the box's Node, `readOnly: true` |
| 8 | Fields the decision reads | `time.updated` / `time.created` (order), `directory` (project), `parentID`, `metadata.manta.{internal,routineId,runId}`, `agent` (internal marker) | CONFIRMED | `classify` `:2577–2622`, `isMarkedInternal` (`internalSessionMarker.mjs:20`), `routineRunOf` `:853` |

All of row 8 exists as columns of `session_v2` (row 7). The HTTP record is opencode's mapping of that same row (`sessionFromV2`,
`src/shared/opencodeV2.mjs:515`); the field-by-field equivalence on live data is checked by the gate in §5 (not checked here: the opencode
API needs credentials this pass didn't use).

## 2. What exists

- **Worker seam for opencode-DB reads:** `src/server/dbTasks.mjs` (`TASKS`) run through `runDbTask` (`src/server/dbOffload.mjs:131`), with a
  timeout, a `no_db` rejection on a box without `node:sqlite`/V2 schema, and an inline mode for fixtures. The topics planner already reads
  per-id session facts this way (`topicSessionFacts`, `dbTasks.mjs:226`, wired at `topics/wiring.mjs:142`).
- **Other per-id readers of `session_v2`:** `readSessionMetaFor` (`modelLedger.mjs:469`), `topicSessionFacts`, `boxReadContext.mjs:835`. Each
  returns its own shape for its own caller. This fix adds a fourth that returns the **opencode record shape**; see §6 on factorisation.
- **The pass and its coalescing** (`agents.mjs:9335–9369`) and its test (`agentsTracker.test.mjs:493`, "300 chat windows are read four at a time…").
- **Test fixture:** `src/server/fixtures/opencodeV2DbFixture.mjs` (`withFixtureDb`, real 2.0.30 `session_v2` schema, live-DB canary).

## 3. Options

| Option | Right on the failing case and its neighbours | Cost / limits | Fit | Build / run | Verdict |
|---|---|---|---|---|---|
| **A. One DB query for all window sessions** (new `dbTasks` task returning opencode-shaped records; the pass uses it, HTTP pass only as fallback) | Click: 187 HTTP reads → 0, ~11–70 ms of DB (row 7). Same win for `ledChatsByProject` and the routine chat lookup with no code of their own. Same decision inputs, so same answer | One indexed IN-query; chunked by 400 ids. 10x (1,870 windows): ~5 chunks, est. < 0.5 s; HTTP today at 10x ≈ 1,870 reads ≈ 8 min | Plugs into the existing worker seam; the pass keeps its shape and coalescing | S–M; nothing new to run | **Choose** |
| B. Keep HTTP, add a per-session cache kept fresh by opencode's `session.updated` events | Warm: 0 reads. Cold start and any missed event: 187 reads again, or a wrong "most recent" | Memory per session; correctness depends on never missing an event | New state beside the event pump; a second source of truth | M; must be watched | Reject: more moving parts than A, worse failure mode |
| C. Walk opencode's session list (ordered by last update) and stop at the first led match | 1 request when the project's chat is among the newest 100 of 24,057 sessions; a project whose chat is old walks hundreds of pages | Unbounded worst case (35-day walk ≈ 130 requests, `opencode.mjs:1270`) | Uses an existing call | M | Reject: fast only in the easy case |
| D. Direct: let the click use the 30 s-old pass, then re-read only the winner | Warm cache: ~1 read. Cold cache (first click after 30 s idle): 187 reads, same 45 s. Can pick a chat that was overtaken in the last 30 s | none new | trivial | XS | Reject as the fix (leaves the cold click and the background pass) |
| E. Raise the 4-at-a-time cap | Shorter click, more pressure on the pool that round 3 capped on purpose | Adds to the box saturation | against round 3 | XS | Reject |

Option kind 1 (established tool): opencode's own store, read the way the project already reads it. Nothing outside the stack.

## 4. Choice and why

A. It removes the per-window fan-out at its source, for the click and for the two background users of the same pass, and it does not
depend on cache warmth or event delivery. B and D trade correctness or a cold-path regression for a smaller change; C has an unbounded
tail; E moves load around. The HTTP pass stays only as the degraded path (box without a readable opencode DB), so behaviour there is today's.

## 5. Build brief for @dev

Ready to launch. When @dev returns the branch, send it to @tech-lead for owner review.

```
Task: make "open the project's chat" (agents:open-project-chat) answer in under 2 s by reading the chat windows' session records from
opencode's database in one query instead of one opencode request per window.
Spec: docs/superpowers/specs/2026-12-20-fix-design-open-project-chat.md (read §1 and §3 first). Base: origin/main.
Work on your own branch; commit as you go; do not merge, deploy or restart anything (never restart manta-server or opencode).

A parallel @dev task is implementing the round-4 tracker fixes (tracker index in work/schema.mjs, queryPlan.mjs, internalSessions,
seatRetryWatch, blockWatchdog, and the internal-sessions-prune poller line in index.mjs ~2738). Do not touch those files/lines.

1. DB task. In src/server/dbTasks.mjs add a task `sessionsById({ ids })`: one `SELECT id, parent_id, directory, agent, metadata,
   time_created, time_updated FROM session_v2 WHERE id IN (…)` per chunk of ≤ 400 ids (primary-key lookups only; no count(*), no
   message reads). Return `{ [id]: record }` where record has the SAME shape `oc.readSession` gives in `session` (after sessionFromV2):
   `{ id, parentID, directory, agent, metadata (parsed object, or undefined when null/unparsable), time: { created, updated } }`.
   Missing column (older schema) → leave that field out, never throw. Register it in TASKS.
2. Wire it. Give createAgentsEngine an optional dep `readSessionRecords(ids)` (index.mjs agents engine block:
   `(ids) => runDbTask("sessionsById", { ids }, { timeoutMs: 5_000 })`).
3. Use it in the pass. In startChatWindowsPass (src/server/agents.mjs ~9339): when the dep exists, read all window session ids with it
   in one call; an id absent from the answer is a missing session (same as a 404 today: dropped from the list). Build each entry exactly
   as today (`rs = { state: "found", session }`, `at = time.updated ?? time.created`), same sort, same coalescing and maxAgeMs rules.
   If the dep is absent, nothing is logged. If it rejects (no_db, timeout, busy, worker_failed), log ONE warn line per pass,
   "[agents] couldn't read the chat windows from opencode's database (<code>): reading each session", and run today's
   HTTP path unchanged. Do not mix the two sources within one pass.
4. Leave alone: classify, ledChatsByActivity, ledChatsByProject, projectChat, the RPC and its response `{ tmuxSession, windowIndex }`
   (iOS reads it), CHAT_WINDOW_READS, the 30 s cache.
5. Tests (node:test):
   - dbTasks: `sessionsById` on withFixtureDb (opencodeV2DbFixture): shape matches sessionFromV2's mapping of the same row; metadata parsed;
     unknown id absent; > 400 ids chunked; assertNoLiveDbFallback().
   - agents: extend the agentsTracker pass test: with readSessionRecords given, 300 windows → 0 oc.readSession calls and the same
     answers as the HTTP path (newest led chat per project, project filter, internal/routine/job/subagent rules); with it rejecting →
     today's 4-at-a-time HTTP behaviour and one warn.
   - Existing tests for openProjectChat (agentsTracker.test.mjs:845–862) pass unchanged.
6. Live parity gate (committed script + its report). scripts/led-chats-parity.mjs: read-only. Lists tmux windows (read-only tmux
   commands only), runs `sessionsById` against the live DB (opened read-only through opencodeDb), and the HTTP readSession path for the
   same ids (cap 4, once). Prints: per id, any field that differs among parentID, directory, agent, metadata.manta, time.updated
   (allowing time.updated to differ only by a write that landed between the two reads: re-read that id once); the chosen chat per
   registered project from both sources; DB time and HTTP time. Run it with the box's Node (/home/dev/manta/runtime/node/bin/node) at a
   quiet moment and commit the output as docs/reviews/2026-12-20-open-project-chat-gate-report.md.
   Expected: 0 field mismatches (except the race above), identical chosen chat for every project, DB ≤ 200 ms vs HTTP tens of seconds.

Out of bounds: response shapes; any new user-facing control or step; classify's rules; which windows count (do NOT filter job windows
out: that changes which chat wins); opencode's process or database (read-only, never write); the tracker files of the parallel task.
Tests: targeted only while iterating (dbTasks, agentsTracker, the new tests). Run them on Freestyle
(~/.local/bin/fs-run.sh mantaui <worktree> '<cmd>' dev-manta-base, background), not on this box. Full check once at the end, on
Freestyle. No builds or full suites on this box.
Report: commit, the gate report path, before/after numbers, which new test fails on origin/main.
```

**Size:** S–M (one task, one dep, one branch in the pass, tests, one script).

## 6. Factorisation

This is the fourth per-id reader of `session_v2` (`readSessionMetaFor`, `topicSessionFacts`, `boxReadContext` by id). They return different
shapes for different callers, and none returns the opencode record shape this caller needs. Recommendation: build `sessionsById` as the one
"opencode record by id" reader and let the others move onto it later, one at a time, when they are touched; do not refactor them in this
fix (they belong to other areas and one is being changed by the parallel task's neighbours). No shared helper with per-caller flags.

## 7. Acceptance (owner review will check)

- **Failing case:** `[latency] rpc agents:open-project-chat` p95 < 2 s, and `[latency] oc-req rpc:agents:open-project-chat` n ≤ 5 per minute
  with a click in it (today 133–362).
- **Independent case (same principle, not the trigger):** `ledChatsByProject` (sidebar nesting / chat supervisor) makes **0** opencode session
  reads per pass and returns the same `{ project: sessionId }` map as the HTTP path in the parity gate; no code change of its own.
- **Degraded path:** with the DB task rejecting, behaviour and test results are today's (one warn line per pass).
- **Must not change:** the `{ tmuxSession, windowIndex }` answer, which chat is chosen for each project (parity gate: identical), the new-chat
  path when none is open.

## 8. Live check after merge and release (the lead runs it)

Within 30 minutes of the restart, `journalctl --user -u manta-server`:
- Open three projects' Conversation tabs. `[latency] rpc`: `agents:open-project-chat` max < 2 s (today 44–73 s).
- `[latency] oc-req`: `rpc:agents:open-project-chat` n ≤ 5 in those minutes (today 133–362).
- No `couldn't read the chat windows from opencode's database` warn line (the fallback did not fire).
- Each click opened the same chat as before (the project's newest chat with Manta).

## 9. Decisions for the user (recommendation first)

None needed: no user-visible change except speed.

## Also seen, not in this fix

- `agents:conversations` makes 83–170 opencode reads a minute (one session list per agent home, every few seconds) and `agents:needs-you`
  44–92. Different shape (per-agent lists, not per-window reads); worth the same DB treatment in a later pass. Not filed here.

## Unverified

- Field-by-field equality of the HTTP record and the DB row on live data (gate §5.6 checks it).
- That the remaining ~27 s of the 73 s click was waiting on a pass already under way (INFERRED from the coalescing rule; the fix removes
  both parts, so the build does not depend on it).
- 10x figures assume the primary-key lookup stays linear in ids, as the plan shows.
