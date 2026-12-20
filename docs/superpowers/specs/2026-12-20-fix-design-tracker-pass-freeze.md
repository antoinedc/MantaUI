# Fix design: the 15–19 s freeze once per tracker pass (box saturation, round 4) (2026-12-20)

Author: @tech-lead · Status: fix design, root cause CONFIRMED (reproduced offline) · Base: `origin/main` 796e0a09 (= the live server's checkout)
Follows `2026-12-19-box-saturation.md` §9.

**Choice:** add one index, `item_event(item_id, kind, seq)`, through the existing additive-schema seam, and extend the existing query-plan
guard so a per-item query on `item_event` that does not lead with `item_id` fails a test. Plus three small bounded items: spread two
pollers whose request volume buys nothing, and make a freeze visible when the profiler's daily cap is reached.

## 1. Problem and root cause

**Behaviour.** About 1 read in 20 takes 14–23 s. Every source in the same minute shows the same ~12–20 s maximum.

**Root cause (CONFIRMED).** manta-server's own main thread freezes for 15–19 s, once per tracker pass (every 4–6 min). Each pass runs
the "stranded ends" check (`retryStrandedEnds`, `src/server/tracker/engine.mjs:1325`). Its one SQL statement takes **15.1 s** with the SQLite
bundled in the box's Node (3.53.3). The planner answers the per-dispatch `EXISTS (… item_event e WHERE e.item_id=d.item_id AND e.kind='work-ended' …)`
through the index `item_event_kind (kind, at)`, not `item_event_item (item_id, seq)`. So for each of the 2,630 ended dispatch rows it walks
all 2,358 `work-ended` events and parses their JSON. That is about 6 million `json_extract` calls on the main thread, every pass. Every
request in flight (opencode replies, RPCs, HTTP) waits for it, which is the "shared stall".

The cost grows with the square of the tracker's history (ended dispatches × events of that kind), and neither table is ever trimmed. It
was 3.4 s on 19 Dec 21:50: that day's profile shows `get`/`all`/`prepare` in the requests store. It is 15 s today. At 10x the history it
would be about 25 min per pass (inferred from the quadratic shape).

The same planner trap hits the other per-item `item_event` queries of the pass. The code has already worked around it one statement at a
time with 31 `INDEXED BY` hints, for example `work/feedSql.mjs`. So this is the third-or-later case of one class, not a one-off.

### Evidence

| # | Observation | Value | Kind | Source |
|---|---|---|---|---|
| 1 | Event-loop max delay, per minute | 15.5, 16.1, 15.9, 17.0, 17.3, 16.0, 15.7, 15.6, 17.3, 16.1 s; other minutes 1–5 s | MEASURED | `[mem] loopMax` (journal, 13:20–14:08) |
| 2 | Those minutes vs the tracker pass | **10/10** freezes fall in the minute a `tracker-sweep` pass ended or the next one | MEASURED | `[latency] poller` vs `[mem]` lines |
| 3 | Main thread during a freeze (14:02:32–14:02:50, 14:07:31.8–14:07:47.6) | 100% CPU, state R, about 45% user / 55% kernel, **0 page faults**, ~0 context switches, no child process | MEASURED | `/proc/<pid>/task/<pid>/stat` sampled every 0.2–0.35 s |
| 4 | External probe of manta-server | 10 s timeouts at 12:22:30, 12:25:38, 12:29:44, 12:34:41, 12:40:30, 12:45:30, 12:52:09, 12:57:46 UTC (the same freezes) | MEASURED | `~/.manta/stall-recorder` STALL lines |
| 5 | A tracker pass with **every dependency stubbed** (no opencode, git, model or jobs), on a read-only copy of today's request store, with the live server's code and Node | **15.2 / 15.3 / 17.6 s** per pass; profile: 15.4 s of 15.8 s in `retryStrandedEnds` → one `all()` | MEASURED (offline repro) | `node --cpu-prof` on `/tmp` copy |
| 6 | That statement alone | 15,124 ms; plan `SEARCH e USING INDEX item_event_kind (kind=?)` ×2 | MEASURED | `EXPLAIN QUERY PLAN`, `node:sqlite` |
| 7 | Same statement with index `item_event(item_id, kind, seq)` | **46 ms** (no ANALYZE), 31 ms (with ANALYZE) | MEASURED | same copy |
| 8 | Independent statements, same class | stranded-ends sibling `settleHandlerEnds` 331 → 16 ms; landed check `shipCandidates` 953 → 8 ms | MEASURED | same copy |
| 9 | Whole pass with the index | **220 / 161 / 144 ms** (from 15.2–17.6 s) | MEASURED | offline repro |
| 10 | Why no `[cpu-profile]` line | the daily cap (12) is full until ~18:23 today; a capped freeze logs nothing | MEASURED | journal 12:24:28; profile folder |

### The rest of the tail: opencode's own stalls (separate cause, not fixed here)

- **MEASURED:** in the hour 12:20–13:20 UTC the stall recorder saw 22 opencode probes ≥ 5 s, about half of them 10 s timeouts. They fall at
  different moments from manta's 17 freezes. They explain minutes like 13:22, where many sources peaked at about 12 s while
  manta's loop max was 0.9 s.
- **INFERRED** (not traced): memory pressure. Swap is 100% full (4,095/4,095 MB). opencode holds 7.3 GB resident plus 2.2 GB in swap.
  Its database is 14 GB with a 225 MB WAL. PSI io-full runs at 3–17%.
- **Also MEASURED:** the hourly opencode prune job (`opencode-prune.service`, the DB bloat guard) fails every run:
  `no such table: session`. It still reads the V1 schema, so the database has not been pruned since the V2 upgrade.

### What the three pollers in the request really cost

They are **already capped** at 4 in flight and back off on a queue (round 3, `startPoller` default `ocCap`). So none of them can flood the
pool or cause a 20 s stall. What remains is volume with no value:

| Poller | Today | What it needs | Source |
|---|---|---|---|
| `internal-sessions-prune` | 100 session reads every 30 s (≈200/min) over 377 ids: each id checked about every 2 min | an id is dropped only after two "missing" answers **≥ 6 h apart** (`internalSessions.mjs:181`), so one check an hour is plenty | code + `internal-sessions.json` |
| `seat-retry-sweep` | one status read per directory ever seen with a seated session, every minute (58–143/min); many are deleted worktrees whose reads fail ("aborted") | a backstop for lost retry events; retries are minutes to hours apart | `seatRetryWatch.mjs:281`, `opencode.mjs:1210`, journal |
| `tracker-sweep` | 27–210 opencode requests/min at cap 4 | fine once the pass stops freezing; no change | `[latency] oc-req` |

## 2. What exists

- **Additive schema seam:** `ensureWorkSchema` (`src/server/work/schema.mjs:39`), run on every store open (`requests/store.mjs:145`). It already adds
  `item_event_feed` with `CREATE INDEX IF NOT EXISTS`. A new index belongs here.
- **Query-plan guard:** `src/server/work/queryPlan.mjs` (`planOf`, `planProblems`), used by five `*Plans.test.mjs` files with `scaleFixture.mjs`. It only
  flags `SCAN` (whole-table) steps. This bug is a `SEARCH … USING INDEX item_event_kind`, so it slips through. No tracker statement is under the guard.
- **Hand-placed hints:** 31 `INDEXED BY` in `src/server`. Each one patches a statement this index would serve. Leave them alone (see out of bounds).
- **Pollers:** `startPoller` (cap and back-off), the cursor-and-batch shape in `pruneOnce` (`internalSessions.mjs:181`).
- **Block watchdog:** `src/server/blockWatchdog.mjs:63` returns silently when the cap is reached (one line at boot only).

## 3. Options

| Option | Right on the failing case and its neighbours | Cost / limits | Fit | Build / run | Verdict |
|---|---|---|---|---|---|
| **A. Composite index `item_event(item_id, kind, seq)` + plan guard over the tracker's per-item statements** | Failing statement 15.1 s → 46 ms; neighbours 331 → 16 ms and 953 → 8 ms; whole pass 15 s → 0.2 s. Fixes every current and future `item_id=? AND kind=?` read, whatever the planner version | One index on 22k rows: about 1 MB, built in milliseconds at open; one extra index write per event (a few a minute) | Same seam as `item_event_feed`; the guard extends the existing helper | S; nothing new to run | **Choose** |
| B. `INDEXED BY item_event_item` on the slow statement(s) | 15.1 s → 0.3 s (still 300 ms per pass and growing with each item's history); only the statements someone hints | none | the existing habit (31 hints) | XS, but whack-a-mole | Reject as the fix (it is the pattern that let this one through) |
| C. Rewrite `retryStrandedEnds` (mark rows checked on the dispatch row, scan only recent ends) | Fixes this one statement; its siblings stay slow | a schema field and a backfill | touches the retry logic that has its own gate | M | Reject now (more change, less coverage) |
| D. Move the tracker's SQL off the main thread (worker, like `dbTasks.mjs`) | Removes freezes of any cause in the tracker | the tracker's transactions and `wrote()` hook assume one synchronous connection | large rework of a component with many gates | L | Not now; the root rule already exists (a slow read belongs off the main thread). Revisit if a pass still costs > 1 s after A |

Option 1 of the skill (an established tool) is SQLite's own planner fed the right index. Nothing outside the stack is needed.

## 4. Choice and why

A. It turns a quadratic per-pass cost into an index lookup for every per-item read of the event log. It lives in the seam that already adds
this table's indexes. The guard makes the next statement of this shape fail in CI instead of freezing the box. B and C each fix one statement
and leave the class. D is the right long-term shape for any heavy tracker read, but nothing measured today needs it.

## 5. Build brief for @dev

Ready to launch. When @dev returns the branch, send it to @tech-lead for owner review.

```
Task: remove the 15–19 s main-thread freeze that every tracker pass causes, and trim two pollers' wasted opencode reads.
Spec: docs/superpowers/specs/2026-12-20-fix-design-tracker-pass-freeze.md (read §1 and §3 first). Base: origin/main.
Work on your own branch; commit as you go; do not merge, deploy or restart anything.

1. Index (the fix). In src/server/work/schema.mjs ensureWorkSchema, add
   CREATE INDEX IF NOT EXISTS item_event_item_kind ON item_event(item_id, kind, seq)
   next to item_event_feed. Do not drop or change existing indexes. Do not remove existing INDEXED BY hints. Do not run ANALYZE.
2. Plan guard (makes the class fail in CI). Extend src/server/work/queryPlan.mjs with one helper: in a statement's plan, a SEARCH step on
   item_event whose constraint list does not start with item_id= while the statement filters that alias by item_id. Keep the rule
   table-and-column driven (no per-statement exceptions). Add src/server/tracker/trackerPlans.test.mjs. It builds a store with the work
   scale fixture (or a tracker-sized one: ≥2,000 ended dispatch rows, ≥2,000 work-ended events, ≥900 items) through the real store
   open (so ensureWorkSchema runs) and checks the plans of the tracker pass's per-item item_event statements: at least retryStrandedEnds,
   settleHandlerEnds, shipCandidates, lapseHolds' three item_event reads, latestHeld/lastSeq. Expose the SQL the same way the
   work parts do for their plan tests; do not duplicate SQL text in the test.
   - Must fail without step 1: the retryStrandedEnds plan uses item_event_kind.
   - Also add one timing assertion on the fixture: one engine.tick() with stubbed deps under 2 s (today ≈15 s on real data).
3. Real-data gate (committed script + its report). scripts/tracker-pass-gate.mjs <copy of state.sqlite>:
   - copies the store, opens it through createRequestStore (MANTA_STATE_HOME pointed at a temp dir), and builds createTrackerEngine with
     default stubbed deps;
   - times 3 tick() calls, then the three statements of §1 rows 6–8;
   - prints plans and ms.
   Run it on a fresh read-only copy of ~/.manta/requests/state.sqlite
   (sqlite3 "file:…?mode=ro" ".backup /tmp/…") with the box's Node (/home/dev/manta/runtime/node/bin/node) and the server checkout's
   node_modules. Commit the output as docs/reviews/2026-12-20-tracker-pass-gate-report.md. Expected: pass ≤ 0.5 s (was 15–17 s);
   retryStrandedEnds ≤ 100 ms; settleHandlerEnds and shipCandidates ≤ 50 ms. Never open the live file for writing.
4. internal-sessions-prune: interval 30 s → 5 min, batch 100 → 50 (index.mjs:2738). Each id is then checked about every 40 min; the
   6 h two-answer rule is unchanged. Update its comment and any test that pins 100/30 s.
5. seat-retry-sweep: cap and spread the directory scan like pruneOnce. Per sweep, at most 15 directories, round-robin with a cursor,
   so every directory is still visited within a few minutes. Skip a directory that no longer exists on disk (async stat; a gone worktree
   is the cause of today's repeated "aborted" status reads). Keep the 60 s cadence, the back-off and the event path unchanged.
   Test: 40 directories → three sweeps visit each once; a missing directory is not asked.
6. Visible freezes when the profiler is capped. In src/server/blockWatchdog.mjs, when a freeze is not profiled because of the daily cap
   or the cooldown, still log one line with its length: "[cpu-profile] main thread frozen 16.2s (not profiled: daily cap)". At most one
   line a minute. No change to the cap itself.

Out of bounds: response shapes (iOS reads them), any user-facing control or step, opencode calls of the tracker pass, the 31 INDEXED BY
hints, moving tracker SQL to a worker, the tracker's retry semantics, opencode's own process or database.
Tests: targeted only while iterating (the new plan test, internalSessions, seatRetryWatch, blockWatchdog, tracker engine tests).
Run them on Freestyle (~/.local/bin/fs-run.sh mantaui <worktree> '<cmd>' dev-manta-base, background), not on this box. Run the full check
once at the end, on Freestyle. No builds or full suites on this box. Never restart the live server.
Report: commit, the gate report path, before/after numbers, and which tests fail without step 1.
```

**Size:** S–M (steps 1–3 are the fix; 4–6 are small and independent; split them only if review is slow).

## 6. Acceptance (owner review will check)

- **Failing case:** on a fresh copy of the live store, a tracker pass with stubbed deps takes ≤ 0.5 s (was 15.2–17.6 s); `retryStrandedEnds`'s statement takes ≤ 100 ms.
- **Independent case (same principle, not the trigger):** `shipCandidates` and `settleHandlerEnds` drop from 953 / 331 ms to ≤ 50 ms with no code change of their own, only the index.
- **Class guard:** the new plan test fails on `origin/main` and passes on the branch.
- **Must not change:** no response shape, tracker decision, retry count or hold changes. Existing tracker gates (`tracker-holds-gate`, `tracker-wait-gate`, `needs-you-gate`) give the same outcomes on a store copy.

## 7. Live check after merge and release (the lead runs it)

Within 30 minutes of the restart, `journalctl --user -u manta-server`:
- `[mem] loopMax` **< 5 s in every minute**, including the minute after each `[latency] poller … tracker-sweep` line (today: 15–17 s once per pass).
- `grep -h STALL ~/.manta/stall-recorder/*.log`: no `manta=000/10.0` timeouts.
- `[latency] rpc`: `agents:conversations` and `agents:needs-you` **p95 < 8 s** (today up to 18–23 s). Anything left above that lines up with opencode probe stalls in the recorder, not with loopMax.
- `[latency] oc-req`: `internal-sessions-prune` n ≤ 15/min (today 100–234); `seat-retry-sweep` n ≤ 20/min (today 58–143).
- No `[cpu-profile] main thread frozen` line over 5 s.

## 8. Decisions for the user (recommendation first)

1. **opencode's own stalls** (about 20 probes ≥ 5 s an hour, independent of this fix). Recommended: fix the hourly prune job so it reads the V2 schema. It has failed every run since the V2 upgrade, and the database is 14 GB. Then decide on restarting opencode at a quiet hour to give back its 2.2 GB of swap. Both touch the box, not MantaUI code, and a restart interrupts running sessions, so it is your call. (Not filed: the tracker refused new items today, daily limit.)
2. None needed for the fix itself: no user-visible change.

## 9. Also seen, not in this fix (not filed: tracker daily limit)

- **Opening a project chat** (`agents:open-project-chat`) made 134–362 opencode requests in a minute and took 44–73 s. It reads every chat window to find the most recently active one. A person waits on that click, so it needs its own fix design.

## Unverified

- Whether older SQLite versions chose the same plan: the box's `sqlite3` CLI (3.45.1) runs the statement in 0.9 s, Node's 3.53.3 in 15 s. The fix does not depend on the version.
- The 10x figure (about 25 min a pass) assumes the cost stays proportional to ended dispatches × `work-ended` events, as the plan implies.
