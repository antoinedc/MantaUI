# manta-server load, step 2: why the first fix missed, and what to build next (2026-12-23)

Reviewed: `origin/main` @ `b4562bee23` (the live server runs `4b5de53e4d`; the files cited are identical), the 60 s profile of 23:45, and my own 15-minute live window, 00:05-00:20. Live box read-only.
Scripts and raw results: `docs/reviews/2026-12-22-server-load/` (`results/step2-2026-12-23.txt`). **M** measured, **E** estimated.

## One page
**Build five small fixes, the two-part tiny one first. 45% is probably reachable: I expect 38-46%, from 61-63% today. Don't start a rewrite.**

1. **The comparison was fair enough, and the target was missed.** An hour after the restart the server is still at 62.9% (M). Brief 1 did work, but it saved about 5 points, not the 13-23 I estimated.
2. **The remaining full reads come from the server itself.** About half are the tracker trying to start tasks while the box is full. 221 tracker tasks are queued, and each try prepares a whole launch before being refused. My first study missed this.
3. **The rest is mostly the same pattern:** answers rebuilt from scratch although nothing changed. Five places account for about 26 of the 57 points in the profile.
4. **What it buys:** this server would stop being the limit up to about 18-20 tasks. opencode becomes the limit at about 14-15 until it is upgraded.
5. **The machine is also full.** At 00:23 it had 1.6% idle CPU and a 15-minute load of 17 on 8 cores (M, one sample). Test suites were running on it. Raising the cap before that is fixed would slow everyone down.
6. **Folder unloading works, but was measured too early.** Its first unload came at 23:36, halfway through the window. opencode's main thread is now at 49%, down from 60%.

## 1. Was the comparison fair?
| | Before (19:20-20:28) | 23:29-23:44 | 00:05-00:20 |
|---|---|---|---|
| Main thread | 55% | 60.9% | 62.9% |
| Full reads of the task file, per minute | 61-73 | 38.9 | 33.7 |
| Rewrites of it, per minute | 3-6 | 6.7 | 9.0 |
| Apps asking "Needs you", per minute | 8.6 | 16.2 | 19.1 |
| Event-loop delay p99, typical minute | 184 ms | 177 ms | 246 ms |

- **Restart:** not the explanation. The second window is just as high.
- **Load:** the apps asked about twice as often as before. At the profile's prices that adds 4-5 points (E).
- **What brief 1 saved:** 28-34 full reads a minute at 94 ms each, so 4.5-5.5 points (E from M). Brief 2 saved 1-3 more. The extra app requests and launch attempts used that up.
- **My error:** the first study's regression charged the file reads for work that ran alongside them. The progress file shows the same flaw: it gets "171 ms a read" for a 39 kB file, so its 8-9% is correlation.

## 2. Who does the full reads?
Each way of reading the file leaves its own pattern, so opens can be sorted (M, 15 min; tried on a copy first):

| Reader | Per minute |
|---|---|
| The strict loader, used when a launch is admitted | ~17 |
| The shared copy, refreshed after a rewrite | ~13 |
| Unclear: merged signals or another program (my own checks are a few of these) | at most ~3 |

- Launch attempts in the same window: 16 a minute (M, the tracker's own counter). They match the strict reads.
- **Root cause, CONFIRMED:** `loadJobsStrict` (`delegate.mjs:351`) never got the shared copy. It is the loader for every launch with an admission check (`:1752`, `:6864`), which includes every tracker launch (`agents.mjs:10153`).
- **Why so many attempts, CONFIRMED:** when a tracker task ends, every row waiting for a slot becomes due at once (`tracker/engine.mjs:1536`). A pass then prepares up to 20 launches (`:1200`) for one free slot. The slot check is the last step, not the first.
- The profile shows one such burst: 17 s at 79% of a core, against 48% for the rest of the minute. That is about 0.22 s of main thread per refused attempt (E, upper bound).

## 3. Where the 57 points go
From the profile. Each sample is counted once, and asynchronous file reads are charged to the parse that follows them.

| # | What | Points | How often, for whom | Simplest fix | Expected gain (E) |
|---|---|---|---|---|---|
| 1 | "Is this chat a handoff successor?": scans 395 records per question | 4.9 | in each of 120 session-tree passes a minute | build the answer once per pass (35.8 → 0.3 ms, M) | 4-5 |
| 2 | Strict re-read of the task file | 3.9 | once per launch attempt | use the shared copy (93 → 0.04 ms, M) | 2.5-4.5 |
| 3 | Other work of refused launches | 3.0 + part of 8 | 16-25 attempts a minute | ask for a free slot first | 2-4 |
| 4 | Agent-changes and task-questions files | 5.6 | read ~41 times a minute; the changes file had not changed for an hour | keep until the file changes | 4-5.5 |
| 5 | Tracker overview | 5.5 | ~22 times a minute for Needs you, ~22 for the task list | Needs you asks only for its questions (1 ms of ~88, M); the list asks only for running tasks | 3-4.5 |
| 6 | Topic summaries of 11 project chats | 5.0 | ~20 rounds a minute, for a status dot | keep the stored part until the topic changes | 3-4 |
| 7 | opencode requests and event stream | 4.2 | | leave | |
| 8 | Agent folders re-scanned | 4.0 | every list, launch and page | fix 3 removes part; leave the rest | |
| 9 | Garbage collection | 3.1 | | falls with 2 and 4 | ~1 |
| 10 | Session tree without row 1 | 2.2 | 32 passes for the 2 s window poll, 35 for status changes, 25 for the task list, 19 for topics, 9 other | leave | |
| 11 | About a dozen others, 0.5-2.3 each, and 3.9 of system calls with no owner | ~15 | | leave | |

**Does anyone look?**
- **Session tree:** yes, it draws the sidebar.
- **Needs you:** yes, its count is always on screen.
- **Task list:** mostly no. The desktop app re-reads it whatever page is open, but only the Sessions tab, an agent's session and the Team pages show it (decision 2).

## 4. Is 45% reachable, and what does it buy?
| After | Main thread at 10 tasks (E) |
|---|---|
| Brief 1 (tiny) | 52-56% |
| Briefs 1-2 | 48-54% |
| All five | **38-46%**; about 52% if they deliver half, as the last round did |

- **Tasks:** 12 more sessions add 11-24 points (first study's figures). That gives 49-70% at about 22 in flight, against a target of 65%. So about 18-20 tasks for this server.
- **After these five, stop.** No remaining item is above about 4 points.
- **The larger move, if ever needed:** build the read-only screens (task list, Needs you, tracker overview, topics) in a worker. Large, medium-to-high risk because they use live in-memory state, and worth only about 6 points once the small fixes are in (E). Trigger: above 65% at 15 tasks with all five live.
- **Demand:** with 221 tracker tasks queued, any new slot fills at once. "10 in flight" is the normal state, not a peak.

## 5. opencode
| | Before | 23:29-23:44 | 00:09-00:20 |
|---|---|---|---|
| Loaded folders | 50-121 | 23-31, median 30 | 18-25, median 23 |
| Main thread | 56-78% | 60% | 48.9% (p90 87%) |
| Whole process | 0.93 core | | 0.67 core |
| Memory | 2-3.4 GB | 1.5 GB | 1.6-1.7 GB |

- **Too early to judge, but in line with the load test.** The test gave 0.69 core with 60 idle folders and 0.42 with 20. The live drop is of the same kind.
- The target (45% at 12 tasks) is not met yet, and the peaks are still high. **Let the 24-hour routine decide.**
- **2.6.7 still promises about half of what remains:** 0.20 core against 0.42 with 20 idle folders, and almost flat as folders grow (M, load test of 2026-12-22, same day in the research library). Live, I expect a main thread of 25-35% (E). It is what makes 20 tasks possible.

## 6. Briefs for @dev, best gain per line first
Common to all: start from current `origin/main`; no file-format change; nothing a user sees changes beyond decision 1; related tests while iterating, the full suite once, on a VM. **On return: send the branch to @tech-lead for owner review.**

### Brief 1: two look-ups that never needed the work (tiny, ~20 lines, two commits)
- **Commit 1, successor check.** The handoff engine gives the set of successors being started (those being released plus records in `starting`). `sessionStatus` reads it once per pass and `gateOf` (`:761`) looks in it. A failure to read it still excludes the row, as today. Leave the other caller (`delegate.mjs:7703`) alone.
- **Commit 2, strict loader.** `loadJobsStrict` returns a new array over the strict shared copy (`mergedSnapshot(path, true)`).
- **Checked on a throwaway copy:** commit 2 passed 235 of 236 related tests. The other, "a caller that wants a fresh chat list…", also fails at random without the change.
- **Collision:** PR #2158 and `Failed tasks, brief 3` also change `delegate.mjs`. Commit 2 touches one function. If it conflicts, ship commit 1 alone.
- **Tests, red today:** one tree pass over 100 sessions reads the handoff records once; 20 admitted launches with no file change parse at most once. **Must stay:** a damaged file or one without a list refuses the launch; a missing file is empty; a write by another process is seen on the next read.
- **Live check:** strict reads (7-19 read calls per open) near zero; the successor check under 0.3% in a new profile.

### Brief 2: the tracker doesn't prepare launches the box can't take (small)
- **Build:** the task engine exposes its existing rule for a tracker launch (box full, tracker's share full, or a chat's task waiting) as one question on the shared copy. When the answer is "no slot", a dispatch pass moves the due rows **already recorded as waiting for a slot** to 60 s later, in one statement, before it lists candidates. Ask again after each launch in the pass.
- **Settled:** rows with no recorded wait, or waiting for another reason, take today's path, so budget messages and approval questions appear when they do now. A skipped row keeps its reason, its "since" and its attempt count. The final check at launch stays.
- **Out of bounds:** launch order, the tracker's share of slots, the cap, back-off for other reasons.
- **Tests, red today:** 200 rows waiting for a slot on a full box cause 0 launch calls per pass; one slot freed with 200 waiting causes 1 launch, the oldest, and no refused one. **Independent case:** the tracker's share is full but the box is not. **Must stay:** a new row on a full box still gets its reason; budget and plan-limit waits are unchanged.
- **Live check:** attempts a minute (sum of `dispatch.attempts`) fall from 16 to about the number of real launches.

### Brief 3: two agent files are kept until they change (small)
- **Build:** the display reads of `.changes.json` (`agents.mjs:4003`) and `.questions.json` (`taskQuestions.mjs`) go through the existing `createFileSnapshotCache`. Reads that lead to a save (`strict`) stay fresh. Each writer drops the kept copy after its save.
- **Check by hand:** no display reader edits a nested value; production freezes only the top level.
- **Tests, red today:** 50 Needs-you and task-list reads with no change parse each file at most once. **Must stay:** a decision just taken is in the next read; a damaged file shows as empty and is never saved over.
- **Live check:** both parses and their reads gone from a new profile (5.6 points today).

### Brief 4: the tracker overview reads only what is shown (small)
- **Build:** Needs you gets its own read with the questions only. The task list's overview looks up items for the running tasks it shows, not all 3,880 task links. "A person is behind it" becomes one query instead of two per waiting row. The handed-over lookup starts from running tasks, not from all 4,518 start events.
- **Out of bounds:** caching the view, new tables, wording.
- **Tests:** old and new answers identical on a fixture with held, waiting, handed-over, dated and duty-conflict items. The number of queries doesn't grow with waiting rows or history.
- **Live check:** `tracker-queries.mjs` before and after (about 88 ms today), and the profile.

### Brief 5: topic summaries keep their stored part (small to medium, last)
- **Build:** `threadFacts` (`topics/core.mjs:175`) keeps each chat's database part until that chat's revision changes. Tasks, running state, open questions and the clock are read every time, as now.
- **Step 1:** list every write to the tables it reads and make each one raise the revision. At least the note write (`liveStore.mjs:164`) and the migration write (`:359`) don't today.
- **Tests:** one test per write that the next summary shows it; status changes caused only by a task, a question or time still appear; 20 rounds with no topic change make no summary query.
- **Live check:** topic summaries under 1.5 points in a new profile.

**After all five (lead):** 15 minutes with `live-opens-reads.py` and `live-watch.mjs`, then a 60 s profile through `profile-split.mjs`. Judge each brief on its own line, and the total against 46%.

## 7. Decisions for the user
1. **A queued tracker task keeps saying "every task slot is busy" while the box is full, even if the background budget pauses in the meantime?** Recommended: yes. Both are true, and the budget reason appears once a slot is free. Brief 2 needs it.
2. **Stop refreshing the task list while no page shows it?** Recommended: not now. It would save another 2-3 points (E), but the page would open on its last content for a moment.
3. **Raise the cap?** Recommended: not before the five fixes and the 24-hour opencode result are in, and test suites are off this machine. Then 14, and 20 only after 2.6.7.

## 8. Not verified
- The gains come from one profile minute, checked against measured unit costs. No combined prototype was run: the VM has no copy of the live tracker and topic stores.
- The profiler itself adds some cost, and the full machine makes every CPU figure somewhat higher.
- The 3.9 points of system calls with no owner, and the at most 3 unclear reads a minute.
- There was no calm hour: ten tasks ran throughout.
