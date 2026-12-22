# Fix design: a person's read waits behind background history scans (2026-12-22)

Reviewed: `67e716102` (live), box logs 09:35-10:04, live thread sample across 10:00, probes in `evidence/db-read-lane/`.
Choice: **separate workers for the short reads a person waits on, with a limit that counts queue time; and one endpoint scan at a time.**
Follows the lane opencode requests already got on 2026-12-19 (`ocLane.mjs`). No production code was changed.

## Problem and root cause

**General cause (CONFIRMED):** short indexed reads and multi-minute scans of opencode's database share one first-in-first-out queue with two workers
(`src/server/dbOffload.mjs:32,40,103-125`), and a job's time limit starts when it gets a worker, not when it is asked (`:111`). Two scans at once
stop every read until one ends; the 5 s limit on the chat-window read (`index.mjs:3104`) never starts.

What fills both workers: the endpoint-reliability scan the model router uses (14 days, budget 240 s, `modelLedger.mjs:969`).
- Its answer is only in memory, so every restart runs it again.
- Its memo and its "already running" check are keyed on a quarter-hour bucket of a moving start time (`modelLedger.mjs:970-987`). Past each
  :00/:15/:30/:45 the key changes, and a **second full scan starts beside the first**.

| 2026-12-22 | |
|---|---|
| 09:43:37 | restart, the memo is empty |
| ~09:44:34 | first router call: scan 1 (router line at 09:44:42, after its 8 s wait) |
| 09:45:00 | quarter-hour mark |
| ~09:45:11 | next router call: scan 2 (router line at 09:45:19) |
| 09:47:02 | `agents:conversations` asked; fails at 09:48:02 after 60 s |
| ~09:48:34 | scan 1 reaches 240 s, a worker frees, the queue drains (slowest open-project-chat: 69.6 s) |

Scan start times are derived from the router lines, not logged.

Evidence:
- **Live repeat.** Worker thread 3303575 was idle at 10:00:19 and busy from about 10:00:24 to 10:04:34 (its whole budget). Small reads went to the other worker
  meanwhile. That one had used ~52 s of CPU by 09:56, about one full scan at the rate measured at 10:00, and almost none since. (`threads-10h00.txt`)
- **Overlap probe.** Two asks inside a quarter hour: 1 scan. One more 15 s later, past the mark: 2 scans, both workers held, a user's read queued.
- **Not opencode.** In the 09:48:44 minute open-project-chat waited 407 s in total and no opencode request is listed under its name; the unnamed rest of that line totals 4.4 s.
- **Not git.** Folder lookups ran in the 09:44 and 09:49 minutes; none is listed in the stalled one.
- **Since when.** The chat-window read moved to this queue in #2040 (2026-12-20), the conversation lists in #2043. My B4 sign-off measured the query (16 ms) and
  missed who else uses the queue.

Refuted from the hypothesis: it is two workers, not one; the transcript index is not on this queue (it reads on its own thread, `transcriptIndexWorker.mjs:23`).

### The other stalls in the report
- **Context and cache meters (59-64 s): a different cause, CONFIRMED in code.** Each reads the whole conversation from opencode, 200 records at a time, one page after
  another, to use the last answer only (`rpc.mjs:1037,1741`; `opencode.mjs:598`). 31 s again at 10:01. They don't hold up the chat. Tracker #270.
- **Home and its counts (92 s at 09:45): NOT EXPLAINED.** It started before scan 2, and Needs you, which it reads, answered in under 3 s that minute. Left: the cold
  folder-to-project lookups (`realProjects.mjs`). HYPOTHESIS. This fix does not claim it. Tracker #271.

### #2097 and the jobs store: not material
The parsed store is shared and re-read only when the file changes (`delegate.mjs:397`, `fileSnapshot.mjs`). Snapshot code on a copy of the live store (294 records):

| 20 windows classified | time | file parses |
|---|---|---|
| store unchanged | 2-7 ms | 0 |
| store changed just before | 449 ms | 1 |
| store changed before every window (forced worst case) | 3.3 s | 20 |

The live file changed twice in 40 s, so a normal pass meets at most one re-read, which the next reader would pay anyway. No fix.
#2097 also asks for the project of ~20 more folders, at most ~65 ms per git command measured warm, then cached. Cold cost unverified.

## Options

| Option | Failing case and neighbours | Cost | Fit | Verdict |
|---|---|---|---|---|
| **A. Own workers for short user reads + limit from the ask** | Right for any background scan, present or future | 2 more threads, ~17 MB each (measured), started on first use | Same idea as `ocLane.mjs` | **Chosen** |
| B. Priority in the one queue | Wrong: both workers are already held; nothing to jump ahead of | none | small | Rejected |
| C. Only count queue time in the limit | Fails after 5 s, then ~60 single reads through opencode, 4 at a time, under the same load | more load on opencode | small | Part of A, not enough alone |
| D. Only stop the duplicate scan | Fixes this trigger; any other two long tasks (knowledge 60 s, search 20 s) block again | less disk load | small | Do it too, second commit |
| E. Lane from the call chain, as `ocLane` does | Wrong here: a user's click can join a pass a background sweep started, and would inherit the slow lane | none | looks consistent | Rejected: name the lane at the read |

At 10x: the chat-window read is a primary-key lookup (1-12 ms for 60 sessions on the live 14.9 GB file); the conversation list walks the session table, 16 ms at 24k
sessions, ~160 ms at 10x. Both stay short. The scan already spends its whole 240 s, so 10x history only makes its answer cover less.

## Measured

| Real queue and workers, synthetic database | now | with reserved workers (probe P3) |
|---|---|---|
| the read alone | 9 ms | |
| 13 reads while two scans hold the workers for 3.9 s | 3,918-3,971 ms | 10-62 ms, one at 583 ms |
| a read with a 300 ms limit, same situation | 4,134 ms | must be about 300 ms (to build) |

P3 is a second instance of the same module, not the fix. P1 and P2 are the tests that must turn green.

## Brief for @dev (ready to launch)

- **To:** @dev. **Goal:** opening a project or chat never waits behind a background history scan, whatever the scan.
- **Read first:** this note, `dbOffload.mjs`, `ocLane.mjs`, `modelLedger.mjs:955-1045`, `docs/repo-notes/opencode-v2-upgrade.md`.
- **Commit 1, lanes in `dbOffload.mjs`:**
  - `runDbTask(task, args, { timeoutMs, lane })`; `lane: "user"` or the default `"background"`.
  - Each lane has its own workers (2 each, started on first need), queue and count of abandoned workers. Background timeouts must never make user reads fail as "busy".
  - In the user lane `timeoutMs` runs from the call. A job that expires while queued leaves the queue with code `timeout`; no worker is stopped for it. Background limits are unchanged.
  - Shutdown and `closeDbWorkers` close both lanes (the history rebuild depends on it).
  - Mark as user reads: chat-window records, conversation lists, session emptiness (`index.mjs:1813,3104,3106`), topic history (`topics/wiring.mjs:189`) and the app's
    text search (`messageSearch.mjs:196`). Everything else stays background, `box_read`'s search included.
- **Commit 2, one endpoint scan at a time in `modelLedger.mjs`:** key the memo and the in-flight check on the window's LENGTH (14 days), not its moving start. Past a
  quarter-hour mark the last answer (up to 1 h old, as today) is returned while one scan renews it.
- **Out of bounds:** scan budgets, the CPU profiler, any UI, saving the scan to disk, the meters, Home, a general scheduler.
- **Settled:** the lane is named at the read, not taken from the call chain; no borrowing of workers between lanes; the per-session fallback stays.
- **Done when:**
  1. P1 and P2 are real tests, red on `67e716102`, green on the branch (P1 through the user lane, P2 at about its limit).
  2. With three background workers abandoned, a user read still answers.
  3. A user read that expires in the queue leaves both workers alive and the next read answers.
  4. **Independent case:** two long knowledge scans (`sessionSearch`), no endpoint scan: the conversation list still answers in under 1 s.
  5. Two endpoint asks either side of a quarter-hour mark start one scan; the second gets the earlier answer when there is one.
  6. `closeDbWorkers` leaves no worker in either lane.
  7. **Must not move:** existing `dbTasks`, `dbTasksSessionsById`, `modelLedger`, `messageSearch`, `sessionStatus`, `historyShrinkGate` and `agents*` tests, unedited unless the report says why.
  8. Before/after table in the report; related tests while iterating, the full check once at the end on Freestyle (`fs-run.sh mantaui ... dev-manta-base`).
- **Size:** small. **Report:** branch, commit, results, deviations.
- **On return:** send the branch to @tech-lead for owner review.

## Live check after the update
Restart, then open two projects in the minutes after the next quarter-hour mark. `agents:open-project-chat` and `agents:conversations` must stay under 5 s in the
`[latency] rpc` lines for the first 10 minutes, with no "did not answer within 60 s" for conversations.

## Decisions for the user
None for this fix: no control, setting or visible change.

## Unverified
- The exact start of both scans on 09:44-09:45 (derived), and which task held which worker (inferred from CPU use; the queue logs nothing).
- Why Home stalled for 92 s.
- Memory per worker was measured in a small process, not in the live server.
