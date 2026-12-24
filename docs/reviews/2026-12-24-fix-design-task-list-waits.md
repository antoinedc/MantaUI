# Fix design: the task list that times out after 60 s (#422, 2026-12-24)

Reviewed: `5effcc3c`, from a task machine. The live log and box were not readable, so nothing here is a new live measurement.
Choice: **page reads wait at most 2 s for "which project is this folder?" and for the budget notice, then use what the box already knows and refresh when git answers.** It completes #455, which removes the third unlimited wait.

## Problem and root cause
**General cause (CONFIRMED, reproduced): the list is ready only when every outside answer is in, and three of those answers have no limit under 60 s.**

I silenced one source at a time in the real task-list code, with fake sources (`evidence/task-list-waits-2026-12-24/`). Limits come from the code:

| Silent source | Page | Its own limit | Can cause the 60 s failure |
|---|---|---|---|
| OpenCode: a row's last line (`agents.mjs:7776`, `index.mjs:3189`) | held | none | **yes**, covered by #455 |
| Git: a folder's project (`agents.mjs:7373`, `knowledge/identity.mjs:155`) | held, even by one new window's folder | 120 s without output (`gitRunner.mjs:20`) | **yes, not covered by any item** |
| OpenCode: model catalogue, for the budget notice (`backgroundBudget.mjs:1001`, `opencode.mjs:2503`) | held | none; silent for 20 s, the real reader was still waiting | **yes, not covered by any item** |
| tmux: scheduled work | held | 10 s | no, but over 5 s |
| Git: "is this branch merged?" | answers | runs in the background | no |

- **When git is asked:** for each folder not looked up yet, so every new task folder and every folder after a server restart. Answers then last 5 min, and are served while renewed for another hour.
- **When the catalogue is asked:** every 10 min, and after a settings, sign-in or OpenCode change. All callers share one request, so one silent request holds them all.
- **Cost of git:** 3 git runs per folder with no cap: 12 new folders start 36 at once (measured on a stub). A failed lookup isn't remembered, so the next read starts all 36 again.
- **Which of the three caused the 10 failures: HYPOTHESIS.** The log doesn't time the parts. OpenCode lines fit the steady slowness better (292 of 510 minutes), because they are re-read every 20 s. Git fits bursts of new tasks or a restart; the catalogue fits a rare long failure.
- **#2154 is not the answer.** It merged at 22:12 on 22 Dec, after the last failure (21:57), so it wasn't on main for any of them. It also changes another list; this read already used the shared task records.
- **Freezes alone don't explain it:** the longest reported were 4-5 s.

## Options
| Option | Failing case and neighbours | Cost | Verdict |
|---|---|---|---|
| A. Only #455 | Git or the catalogue can still hold the page for 60 s | none | Not enough |
| B. Limit these two waits on page reads, fall back to what is recorded, refresh when git answers; give the catalogue request a limit | Task list and Needs you share the folder look-up; every screen using models gains from the catalogue limit | small, no new store | **Chosen** |
| C. One time limit around every source | Any future source | on a slow moment, scheduled work would vanish although tmux was seconds away | Rejected; tmux already ends at 10 s |
| D. Raise the 60 s limit, or serve the previous list | Hides the wait; nothing to show after a restart | small | Rejected |

At 10x (120 new folders): 360 git runs either way, but the page answers after about 2 s. Cap the git runs only if the new timing shows they matter.

## Brief for @dev (small)
**Goal:** a git command or model catalogue that is slow or never answers can't hold the task list, and git can't hold Needs you.
**Read first:** this note; `fleetTasks`, `scheduledByProject`, `fleetSessionsInput`, `needsYou`, `projectCache` in `agents.mjs`; #455's note (`2026-12-24-fix-design-slow-lists-and-opens.md`, commit 3d5f2a35).

- **Build 1, the limit:** `projectCache` can take a deadline. The task list and Needs you each use one cache with **one 2 s deadline for the whole read**, not per folder. `scheduledByProject` shares the page's cache; today it asks folder by folder with its own.
- **Build 2, the fallback:** at the deadline, use the registered project whose recorded `paths` contain exactly that folder. None: no project for this read, as for an unknown folder today. The look-up goes on.
- **Build 3, the refresh:** when a late lookup finds a project, raise the Fleet hint once per read. A failed or empty lookup raises none, or the page would re-read for ever.
- **Build 4, the catalogue:** its four requests get one 20 s limit (`readSoft` passes no signal today). A refresh that fails already serves the last good catalogue. On the task-list read, the budget notice also waits at most 2 s, then is left out, as when it can't be read today. Start it with the other reads, not last.
- **Build 5, timing:** record the parts of the task-list read (records, folders, scheduled work, lines, budget) with the existing `latency.observe`, as one new line a minute. Log how many folders missed the deadline, never their paths.
- **Settled:** the summary writer calls the same function but keeps waiting in full, so a summary is never written from rows with a missing project.
- **Out of bounds:** the last lines (#455), the 60 s limit, git's 120 s limit, who registers a project, `identify` for other callers, capping git, the apps. No new control or text.
- **Order:** independent of #455. If both are open, merge #455 first; they touch neighbouring lines.

**Tests, red today**
1. Git never answers for one new window's folder: the task list answers in under 3 s with every row, and the other rows keep their project.
2. Git never answers for any folder (restart): rows started in a registered project's main folder still show that project.
3. Twenty routines in twenty silent folders: about 2 s in total, not 2 s each.
4. **Independent case:** Needs you with a finished task waiting on a decision, same silence: the row is there in under 3 s.
5. The catalogue never answers: the task list still answers in under 3 s, without the notice; the catalogue read itself ends at 20 s with the last good answer, and the next caller starts a new one.
6. The late git answer causes one refresh and the project appears; a late failure causes none.

**Must stay:** identical output when git answers in time (existing Fleet, Needs you and summary tests); the summary writer still waits.
**Corpus gate:** there is no captured corpus for this read. On the existing fixtures, compare old and new output with git answering at once: 0 differences. The lead repeats it read-only on the live box. Live folders: N/A until then.
Related tests while iterating, full suite once. **On return: send the branch to @tech-lead for owner review.**

## Live check, 24 h after this and #455 are released (lead, with #274)
- 0 "tasks failed: the read did not answer within 60 s" (10 in the 22 Dec log).
- Minutes with the task list over 5 s: under 5% (292 of 510 = 57% on 22 Dec). My target, not a measured limit.
- If it misses, the new timing line names the part. "Folders" near 2 s often: cap the git runs next.

## Decisions for the user
None. For a moment a brand-new folder's row can show without its project, instead of the whole list failing.

## Not verified
- 20 s for the catalogue is my choice: long enough for a slow answer, well under 60 s. How long a normal answer takes on the live box is unknown.
- The share of each cause on the live box, and how long git took there on 22 Dec.
- That the server log uses the box's local time. The merge comparison rests on it; the 11:36 restart in the area's earlier notes matches.
