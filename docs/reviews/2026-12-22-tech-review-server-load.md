# What fills manta-server's main thread, and the smallest fixes (2026-12-22)

Reviewed: `c7056fe198`, live box read-only 18:43–20:28 CET, load tests on throwaway VMs (real server and opencode 2.0.30, scripted model).
Harness and results: `docs/reviews/2026-12-22-server-load/`. **M** measured, **E** estimated, **A** assumed.

## One page
**Build one small fix first: stop re-reading the whole task file. It is about a third of the thread's work. This server no longer sets the 12-13 session limit on its own; opencode is now at the same level.**

1. **The thread is at 0.55 of a core, not 0.85-0.95** (M: 60 min after the 19:16 restart, 10 sessions in flight; p90 0.86). Before the restart: 0.62 over 33 min, p90 0.84. The first minutes after a restart reach 0.84, close to the old samples.
2. **The largest cause is waste.** The server reads and parses its whole 5.4 MB task file 61-73 times a minute; the file changes 3-6 times (M). That costs 15-25 points of the 55 (M, regression). It comes in bursts: up to 53 reads in a row, with the thread busy for seconds.
3. **"Load grows with sessions" is only partly true.** On the VM, 0 → 12 → 22 → 42 sessions gave 0.025 → 0.096 → 0.135 → 0.212 of a core (M). Most of the live load is repeated work on big files.
4. **Two small fixes are worth it.** Together they should bring the thread to 0.30-0.41 today, and 0.41-0.64 with 20 tasks (E). No new process, no rewrite, nothing the user sees changes.
5. **They are not enough for 20 tasks.** opencode's main thread is at 0.56, p90 0.91 (M), and doubles from 12 to 22 sessions on the VM. Folder unloading (#2150) has to be live and measured first.

## 1. Live box
| | Before restart (33 min) | After (60 min, `c7056fe198`) |
|---|---|---|
| manta-server main thread, mean / p90 | 0.62 / 0.84 | 0.55 / 0.86 |
| whole process | 0.95 | 0.79 |
| opencode main thread, mean / p90 | 0.78 / 0.93 | 0.56 / 0.91 |
| event-loop delay p99, typical minute | 291-354 ms (hourly medians, 15:00-19:00) | 179 ms (p90 377 ms, 53 min) |
| longest pause in a typical minute | 744-908 ms | 609 ms (p90 922 ms) |
| freezes over 2 s | 2-6 an hour (19-53 the night before) | none logged from 19:20 to 20:28, but the delay gauge shows one 4.7 s pause at 19:27 |

The two columns are different processes; the newer one is younger. In flight: median 11 before, 10 after.

**Split of the thread** (M: two windows, 10 and 15 min; reads counted with inotify, CPU from `/proc`, R² 0.4-0.7):

| Activity | Points of a core |
|---|---|
| Full re-reads of the task file | 15-25 |
| Progress file, read once per task for every list | 1.4-3.2 |
| Progress lines of running tasks (small live file) | 0.6-1.9 |
| Routines file | 0-2.5 |
| Everything else: events, opencode answers, screens, tracker, request store, memory clean-up | 28-38 |

"Everything else" can't be split further on the live box: a representative profile needs Manta's own credentials, which I didn't use. On the VM with 12 sessions it is spread out: memory clean-up 2.0, opencode answers 1.7, events to apps 0.7, reading the event stream 0.6, answers to apps 0.4; tracker and request store under 0.1. The VM has no copy of the live tracker or request store, so those two are not proven small on the box.

## 2. What the load grows with (M, VM: 10 tasks + 2 chats unless stated)
| Changed | Main thread (core) | Reading |
|---|---|---|
| 0 / 12 / 22 / 42 sessions | 0.025 / 0.096 / 0.135 / 0.212 | about 0.004 per extra session |
| 60 idle folders loaded | 0.083 | no effect here; opencode goes 0.24 → 0.59 |
| 0 / 2 / 6 connected apps | 0.076 / 0.096 / 0.114 | about 0.006 per app |
| empty stores / this box's / twice the tasks and handoffs | 0.071 / 0.096 / 0.094 | store size matters less on a fast, idle core |
| 200 steps of history per session instead of 60 | 0.136 | reading long conversations costs more; rare today (last 150 tasks: median 30 records, 9 in 10 under 65) |

- Repeat runs of the 12-session case: 0.096, 0.108, 0.096. Differences under about 0.012 are noise.
- The live box pays 2.3-5 times more per parse than the VM (58-123 ms against 25-28 ms), and it parses more often. So the VM shows the shape, not the live size.
- On the live box, delay did not rise with sessions between 9 and 14 in flight (correlation -0.16 over 214 min).

## 3. Ranked causes
| # | Cause | Saves | Delay removed | Size | Risk | Verdict |
|---|---|---|---|---|---|---|
| 1 | Task file re-read by every look-up (`delegate.mjs:338`) | 13-23 points (E: measured cost minus the 3-6 re-reads that stay) | bursts of up to 53 parses, ~60-120 ms each | S | low-medium | **Build** |
| 2 | Task list for the apps: progress file read 276 times per list, two internal fields sent that no typed app field uses | 1-2 points (E) | 280 → 118 ms per list (M, real data); 888 → 631 kB sent | S | low | **Build** |
| 3 | Activity line reads each running task's whole conversation every 10 s | 0.4 (M, real data) | small | S | could lose the checklist line | Leave; revisit if tasks get much longer |
| 4 | Running command output polled every 250 ms (420-709 requests a minute) | ~1 (E) | none | S | slower live output | Leave |
| 5 | "Is this a handoff successor" scans 393 records per question (0.18 ms each) | not known live | 5% of freeze samples | S | low | Leave until a live profile shows it |
| 6 | Usage summary and Model ledger card | under 1 | most of the remaining 2-3 s freezes | S-M | | #316, #318 cover the summary; card filed as #408 |
| 7 | Move work to another process, or tasks into a database | no more than 1 and 2 | | L | high | Not justified by these figures |

**Prototype of 1, 2, 3 and 5 on a VM (M):** full re-reads went to zero in the profile. Total 0.096 → 0.088, within noise, so **the VM does not prove the saving**; the live check must. 1,334 of 1,342 related tests passed. Two failures are tests that edit a loaded record themselves. The other six read `launch` or `permission` from a single-task answer, so the brief trims the list only.

## 4. Target for a cap of 20 tasks
**Target, both main threads, 20 tasks running for an hour: mean ≤ 0.65, p90 ≤ 0.85, delay p99 ≤ 250 ms in a typical minute** (A: my choice, leaves room for bursts).

| manta-server main thread | Today | About 22 in flight |
|---|---|---|
| No fix | 0.55 | 0.69-1.0 |
| Briefs 1 + 2 | 0.30-0.41 | 0.41-0.64 |

Inputs (E): 12 more sessions × 0.004 × 2.3-5; without the fix, re-reads also grow by 1.2-2 times. **The fixes should reach the target for this server, near the limit at the top of the range.** opencode's side is not shown to reach it.

Order: brief 1 → #2150 live → measure → cap 15 for a day → 20. The cap is one constant in the code.

## 5. Briefs for @dev

### Brief 1: look-ups in the task list stop re-reading the file (S)
- **Root cause, CONFIRMED:** `loadJobs` (`src/server/delegate.mjs:338`) parses the whole file on every call, and is the default for about 60 look-ups. The shared copy (`mergedSnapshot`, used by `loadJobsShared`) already exists. Main callers on the VM: the check after each finished tool step (`observeEvent`, :2283) and the per-task re-checks.
- **Build:** `loadJobs` returns a **new array** holding the **shared, frozen records**. Callers can still replace, add or remove records and save. Fix it in the loader, not caller by caller, so later look-ups are covered.
- **Check by hand:** every place that saves. In production only the list's records are frozen, not their nested values, so a nested in-place edit would silently change the shared copy. Tests freeze everything (`MANTA_FREEZE_SNAPSHOTS=1`).
- **Tests:** rewrite the two that edit a loaded record (`delegateSnapshot.test.mjs:67`, `delegateJobsWrites.test.mjs:149`) to replace it. Keep what they protect: a saved change is seen by the next reader, a failed save changes nothing, two saves are never mixed.
- **Out of bounds:** file format, locks, the small live file, a database, other stores.
- **Acceptance:** (a) new test, red on today's code: 100 finished tool steps on running tasks with no file change cause at most 1 parse; (b) independent case: a sweep over 10 running tasks causes at most 1 parse plus 1 per save; (c) pause at the next step, queue start, stop and continue still work; a change written by another process is seen on the next read; (d) full suite once; (e) `run.mjs` with 10 and 20 tasks before/after, `count-callers.mjs` adapted to count parses.
- **Live check (lead, 15 min, about 10 in flight):** `live-opens.py` + `live-watch.mjs` + `live-regress.mjs`. Before: 61-73 full reads a minute, 55-57% of a core. After: full reads no more than rewrites + 2 a minute, and at least 10 points less CPU.

### Brief 2: a lighter task list for the apps (S, after brief 1)
- **Root cause, CONFIRMED:** `listJobs` (`delegate.mjs:1043`) reads and parses the progress file once per task (`progress.mjs:185`). Lists also carry `permission` and `launch`, which are not in the apps' task type.
- **Build:** read progress once per list. Leave those two fields out of **list** answers only; single-task answers keep them.
- **First:** search the desktop app, the iOS app and the opencode tools for readers of either field in a list. If one exists, keep that field and say so.
- **Out of bounds:** which tasks are listed, the prompt and result fields, how often the apps ask.
- **Acceptance:** one progress read per list whatever the number of tasks (test, red today); every other field identical before and after on a fixture; time and size of a 280-task list before/after (today 280 ms, 4.7 MB; expected about 120 ms, 2.5 MB).
- **Live check:** progress file reads fall from 1,000-2,300 a minute to under 60; task cards, sidebar and phone list unchanged.

**On return:** when @dev returns either branch, send it to @tech-lead for owner review.

## 6. Already covered, not redesigned
#2150 folder unloading (helps opencode, not this server) · #358 Home after a restart · #316, #318, #319 usage summary and tuning · #294 tracking stops over 20 requests · #303, #313 not about load.

## 7. Decisions for the user
None for the two briefs. Later: **raise the cap to 15, then 20?** Recommended only once both main threads meet the target.

## 8. Not verified
- The live saving of brief 1 comes from a regression, not a before/after.
- The live split of "everything else". One 60 s profile taken by the lead would settle it and cause 5.
- A day-long pattern: the new process was watched for one hour, in the evening.
