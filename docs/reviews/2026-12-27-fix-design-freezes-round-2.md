# Fix design: what still freezes the server, round 2 (2026-12-27)

Reviewed: `2ba7022d3` (live from 06:07 to 11:36). Scripts: `evidence/freezes-2026-12-27/`. Read-only; no production code changed.

**Choice: build one small fix.** Three database look-ups cause 94% of the freezes (307 of 325 in 21.5 h). Each reads 15-30 MB of history to find a handful of rows, and stops the server while the
disk delivers it. Two indexes and one reordered query stop that. No worker, no new cache, no setting. **Under 5 freezes an hour is realistic on this box as it is.**

## 1. Own work or host pressure? Both, in the same freeze

**CONFIRMED**, measured on 16 freezes (27 Dec, 11:07-11:36) by reading the main thread's kernel counters every 100 ms. Before the profiler starts, a freeze is:

| | share |
|---|---|
| Asleep, waiting for the disk | **54%** |
| Ready, waiting for a free CPU | 24% |
| Working | 23% |

- **Our look-ups are the cause; the busy box makes them slow.** Outside the server, the launch look-up took 2.5 s the first time (0.3 s of CPU, 40 MB from disk), then 0.04-0.05 s. Ten minutes later: 2.8 s again.
- **Not swapped-out memory.** About 2 memory pages per freeze came back from disk.
- **It follows memory, not disk pressure.** Freezes per hour, quarter of the time with the most free memory against the quarter with the least: 6.5 against 33.6. By disk pressure: flat, 14-16. When memory is short, Linux
  drops our file from its cache (331 MB), so the next look-up goes back to the disk. The step from short memory to dropped cache is a HYPOTHESIS; the repeated slow reads are measured.

## 2. The causes

What the thread was doing when V8 could first interrupt it (the first sample of each profile). 26 Dec 14:00 to 27 Dec 11:40:

| Look-up | Freezes | An hour | Data read | Runs |
|---|---|---|---|---|
| **B. Launch**: which message started this task? No index on the task's session | 161 (50%) | 7.5 | 29 MB | for each newly launched task |
| **A. Tracker pass**: which finished tasks still owe something? Two queries walk all 5,710 finished tasks, then keep those of the 341 open items | 126 (39%) | 5.9 | 19 + 18 MB | every tracker pass |
| **C. Agent report**: which task is reporting? Loads all 4,431 task records | 20 (6%) | 0.9 | 21 MB | for each report |
| Everything else, no group over 1% | 18 (6%) | 0.8 | | |

- **B is CONFIRMED.** The exception at 10:46:09 is this query: 3.28 s in one read. It was caught whole because the profiler was already running for a tracker freeze.
- **A and C: CONFIRMED as the place** (first sample, disk sleep, read size; A also reproduced at 3.4 s cold). Which of A's two queries is slower is unknown: an interrupt lands just after a query, in the next function. Both have the
  same fault and get the same fix.
- **Why the old list was wrong.** V8 cannot interrupt a database read. The profiler starts when the read is over and samples what comes next, so "top self time" names the catch-up work (routines, jobs, topics).

## 3. The same mistake elsewhere

The mistake: asking for a few rows by a route that reads the whole history. Searched: every query on the task's session column, every "load all records of a kind" call, and each query of a tracker pass (6 places).

| Place | Verdict |
|---|---|
| `topics/requestFacts.mjs:105, 126` (message and title of a launch) | same fault, fix here (one index serves both) |
| `tracker/engine.mjs` `settleHandlerEnds`, `retryStrandedEnds` | same fault, fix here |
| `requests/delivery.mjs:530` (report) | same fault, fix here |
| `requests/delivery.mjs:756` (a task handed to a new session) | same shape, rare, 0 freezes seen: leave |
| `requests/snapshots.mjs:117, 152` (saved code versions) | same shape, clean-up every 6 h, 3 freezes in 21.5 h: leave |
| `topics/requestFacts.mjs:147` (title by message) | full read of a small table, 1.3 MB: right as it is |

What the bug already saved: nothing. The answers were right, only slow.

## 4. Options

| Option | Effect | Cost | Verdict |
|---|---|---|---|
| **Index two look-ups, start the tracker's queries from the open items** | B 29 MB → tens of KB. A 19 and 18 MB → 1.9 and 1.8 MB. C 21 MB → one task's records | ~25 lines | **Build** |
| Move these reads to a worker thread | server stays free, the waste stays | large: the tracker mixes reads and writes in one pass | Reject |
| Bigger database cache in the server | helps A only (B opens a new connection each time) | tens of MB on a box short of memory | Reject |
| Give the server CPU priority over other programs | at most the 24% spent waiting for a CPU | changes the service on every box, takes from tasks | Reject now |

At 10 times the history, A grows with open items and B and C stay flat; today all three grow with everything ever done.

**Checked.** The reordered queries give the same rows as today's on the live store. Both return 0 rows today, so I also compared with the filters loosened: 94, 28, 293 and 100 rows, identical.
The two indexes are chosen by the planner on an empty copy of the tables. Their effect on B is inferred from the sister query that already has an index (11 pages instead of 7,138).

## 5. Host pressure

CPU and load over 18 minutes (27 Dec, 11:17-11:36), 6.5 of 8 cores busy, mean load 14:

| | Cores | Share of CPU | Share of load |
|---|---|---|---|
| Commands run by tasks and chats (tests, git, scripts) | 1.5 | 24% | 23% |
| OpenCode itself | 0.5 | 8% | 12% |
| Manta's server (coordinator included) | 1.0 | 15% | 16% |
| Its helpers and other Manta services | 0.4 | 6% | 4% |
| **One other project's database and services** | **1.9** | **30%** | **29%** |
| Other containers, Docker, CI runners, the rest | 1.2 | 18% | 16% |

Load counts running threads plus threads stuck on disk. This is one short window that includes my own sampling (about 0.1 core), and commands of chats and of tasks can't be told apart.

- **Biggest single source: that database.** It started on 22 Dec at 23:50, has averaged 1.1 cores since, and in a 90 s look read 2,000 times a second (38 MB/s) while holding 3.5 GB of memory. It competes for exactly what our look-ups need.
- **Memory:** 15.6 GB, swap full. OpenCode holds 3.5 GB plus 2.3 GB in swap; the Manta server unit 2.0 GB.
- **No simple Manta change relieves the host.** The fix above makes the server need the disk far less.

### Can more cloud tasks lower the load?
**Yes, but not by much, and the last three days could not show it.**
- **Ceiling:** the commands are about 1.5 of 6.5 busy cores. Moving every task saves less, because chats keep theirs and the server still coordinates cloud tasks.
- **What hid it (HYPOTHESIS):** the new database arrived between the two periods. Average busy cores: 4.7 and 5.2 on 21-22 Dec, 5.4 and 5.0 on 25-26 Dec. Taking off its 1.1-core average leaves 4.3 and 3.9, so everything else fell by about
  0.8 core. That assumes it was equally busy every day, which nobody recorded.
- **21 and 22 Dec can't be split by program.** The system log starts on 24 Dec. From then on only Manta's and OpenCode's totals exist: about 1 core for Manta's server unit on 25 and 26 Dec, about 1.7 for OpenCode with its commands from 24 to 26 Dec.
- **Fair measure:** CPU time of OpenCode's service minus OpenCode's own process, per day, next to the number of tasks run here and in the cloud. The kernel already counts it, short commands included. Total load should not decide: a third of it
  has nothing to do with tasks.

## 6. The profiler

- **Cost:** 2.3 s per start, 89% of it real CPU work. In 21.5 h: 28 s an hour on top of 37 s an hour frozen, so it adds about 77% to the wait.
- **Leave when it starts alone.** With the fix, its cost should fall with the freezes, to about 2 s an hour. The decision of 20 Dec stands.
- **Fix what it says.** Add to the log line where the thread was when first interrupted. A few lines, no extra cost, and it would have named these causes at once.
- Reopen only if starts still cost over 10 s an hour a day after release.

## 7. Target

Removing A, B and C from the last 21.5 h leaves 0.8 freezes an hour. Expect more: other reads that ride on the data these three pull into memory will pay for themselves. **Keep under 5 an hour**, and add the number people feel:
**seconds stopped per hour, profiler start included**. Today 65 (106 between the 06:07 and 11:36 restarts); target under 15.

## 8. Brief for @dev

To: @dev. Goal: the three look-ups read only the rows they need, with the same answers, so they no longer freeze the server.

- **Read first:** this note; `requests/store.mjs:118-157`; `requests/delivery.mjs:40-85, 505-535`; `topics/requestFacts.mjs:90-135`; `tracker/engine.mjs` `retryStrandedEnds`, `settleHandlerEnds`; `tracker/trackerPlans.test.mjs`; `cpuProfile.mjs:50-105`.
- **Commit 1, indexes:**
  - `CREATE INDEX IF NOT EXISTS operation_child ON operation(child_session_id)`, with the other additive statements in `store.mjs`. `requestFacts.mjs` stays as it is.
  - A partial index on `request_delivery(json_extract(data,'$.childSessionId')) WHERE kind='job'`, beside `request_delivery_open`. A journal method returns the job records of one session in rowid order; `report` uses it and keeps its
    `attemptId` check.
- **Commit 2, tracker:** both queries become `FROM item i CROSS JOIN dispatch d ON d.item_id=i.id WHERE … AND +d.state='ended' …`, other conditions unchanged, plus `ORDER BY d.next_at, d.rowid` (today's order).
  **The `+` is required:** without it SQLite picks the state index for each item and the query is about 50 times slower (3-5 s warm, MEASURED).
- **Commit 3, log line:** the `[cpu-profile] main thread frozen` line gains `stopped in: <up to 3 server functions from the first sample>` before `top self time`. Correct the two header comments that say the profile names who froze the thread: after a
  database read it names the function that ran next.
- **Settled:** no worker, no cache size, no change to when the profiler starts, no schema version bump. Don't use the session-binding record for reports: it gives another record for 488 of 4,431 tasks (those with a follow-up round).
- **Out of bounds:** `repoint`, `snapshots.mjs`, the topics floor's rules, any screen or setting.
- **Tests:**
  - Plans: on a store opened by the real code, the launch and title look-ups search `operation_child`, the report look-up searches its index, and neither tracker query starts from `dispatch_state`. Extend `trackerPlans.test.mjs`.
  - Same rows, old query against new, on a fixture with open, held and closed items, removed labels, several rounds, failed and already checked ends.
  - A report from a first round and from a follow-up round finds the same record as before.
  - A store created before this change gets both indexes on first open, and a second open changes nothing.
  - The log line names the first sample's functions, and still works when that sample has none of ours.
- **Before/after:** `evidence/freezes-2026-12-27/query-cost.mjs` on a synthetic store of about 6,000 tasks with 3 KB launch texts. Launch look-up under 50 pages, tracker queries at least 5 times fewer. Don't copy the live store: it holds chat text.
- **Limits:** related tests while iterating, one full run at the end on Freestyle. No new control, setting or message.
- **Deploy note:** the first start builds both indexes once, about 2-5 s (estimate: one cold read of 29 MB and one of 21 MB). Automatic, nothing to do by hand.
- **Report:** branch, commit, results, before/after, deviations. **On return:** send the branch to @tech-lead for owner review. Size: small.

## 9. Live check: wording for routine 221ca2bd

Its "led by" method has the fault described in section 2. Replace the instructions that count freezes "led by" a function (S1, S1b, S3) and add the new row:

> **Which work caused a freeze.** Don't use "top self time" on the `[cpu-profile]` lines: a database read can't be interrupted, so that list shows what ran after it. Use the first sample. If the line has `stopped in:`, use that. Otherwise save the
> lines with `journalctl -o short-iso-precise --since '-24h' | grep cpu-profile > <scratch file>` and run `node docs/reviews/evidence/freezes-2026-12-27/first-sample.mjs <scratch file> <start time>` from the live install. A function named there ran the slow read
> or came right after it: before blaming it, check the query before it too. Apply this wherever this prompt says a freeze is "led by" something.
>
> **S5, three look-ups read only what they need (12+ hours live):** tracker pass, launch look-up and report look-up together cause under 1 freeze an hour (baseline 27 Dec: 14.3). All freezes of 2 s or more: under 5 an hour (baseline 15 over a day, 23 on the morning of
> 27 Dec). Seconds stopped per hour, "frozen" plus "starting the profiler cost": under 15 (baseline 65). If profiler starts alone still cost over 10 s an hour, say so: the decision on when to profile is then worth reopening. On a fail, name the largest group and compare free memory and
> load in `~/.manta/stall-recorder` with the baseline day before blaming the fix.

Earlier passes and fails based on "led by" (S1, S1b, S3) are unreliable for causes that are database reads; the total freeze counts remain valid.

## 10. Decisions for the user
**The other project's database (recommended: pause it when it isn't needed, or move it).** It is the largest single load here: about 1.9 of 6.5 busy cores with its services, and 3.5 GB of memory. The fix does not depend on it.

## 11. Unproven
- The freeze rate after the fix is computed, not observed.
- The index's effect on the live store (inferred, see section 4) and its build time.
- What remains once these three are gone, beyond the 18 freezes seen.
- Whether the load split of one 18-minute window holds for a whole day.
- Pauses under 2 s are not logged, so they are not in these counts.
