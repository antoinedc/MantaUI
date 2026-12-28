# Fix design: items filed for a finished task close by themselves (#464, 2026-12-24)

Reviewed: `src/server/work/runItem.mjs`, `src/server/tracker/engine.mjs`, `src/server/agents.mjs`, `src/server/requests/delivery.mjs`, spec `2026-12-18-work-modes-backend.md` (§1.2-1.4, A1.11, §12 Q1), all at `f8e391f4`; the project's items through the tracker.
Choice: **close by facts** (the task ended well and left nothing to merge, or what it left is on the default branch). This reverses §12 Q1's "no auto-close".

## Problem and root cause

When a chat starts a task without naming an item, the box files one. Nothing ever closes it except a person, the lead or the sorter. **CONFIRMED** in code:

1. The end of a run only sets the item back to `open` (`settleItem`, `runItem.mjs`).
2. The landed check that closes shipped items looks for a `code-version` event (`shipCandidates`, `engine.mjs` ~2085). Only tasks the tracker itself started write one (`jobEnded` ~1608). A task a chat started records its commit on `item_run.code_version`, which the check never reads. So these items can't be seen as landed, even once merged.
3. §12 Q1 said no auto-close because "R6 already stops chasing". **That is wrong:** `chaseCandidates` (~691) takes `open` items too (48 h window), and `setOpen` leaves the deadline in place.

General cause: a task's outcome is recorded where the closing rule doesn't look, and "ended with nothing to merge" isn't a closing fact at all.

### Numbers (24 Dec, MantaUI project, whole open list read, about 470 items)

| Open items the box filed for a launch | Count |
|---|---|
| Routine items (one standing item per routine) | 11 |
| Task items with no step open | 81 |
| Task items with a step open | 32 |
| **Total** | **124**, about a quarter of the list |

Harm seen in item events: #142 ("Untitled task") asked the user what it was for (answer: "no idea") and was chased again; #369 asked the user about work already merged; #414's reminder asked for the reverse of the user's choice; #285, #307, #369, #372, #411 and #414 each started a second task that found the work merged.

## Options

| Option | Right on the failing and neighbouring cases | Cost / limits | Fit | Build | Verdict |
|---|---|---|---|---|---|
| Keep as is, the lead closes | No: 81 waiting, and the premise (no chasing) is false | Reminders, needless tasks, user questions | Current spec | None | Rejected |
| Close 7 days after the last touch | Closes unmerged code too; leaves a week of reminders first | Cheap | A guess, not a fact | S | Rejected |
| **Close by facts** | Merged work and work with no output close; failed, stopped, unmerged and unknown stay open | A few git reads per unmerged version, only when the default branch moves | Extends the landed check that exists; reads facts already stored | M | **Chosen** |

It trades away completeness: a task whose commits never reach the default branch stays open. That is a true statement about the work, and we measure how many before doing more.

## The rule

An item closes as done when **all** hold:

1. The box filed it for a launch (`filer_kind='box'`, `filer_id='launch'`) and none of its runs is a routine's.
2. No step open, not held, no live run, no waiting, claimed or launched dispatch, no open question card from its tasks.
3. Its newest run ended `done`, and its record doesn't say it ended blocked (needing a decision).
4. Nobody set its state or commented on it after that run ended (events by `system` don't count). A reopened item is not closed again until a new run ends.
5. What **every** run left is known, and is either nothing or on the default branch:
   - *Commits*: from `item_run.code_version` and `code-version` events.
   - *Nothing*: only when the request record has `work-ended` for that task and neither `code-version` nor `ended-uncommitted`. A null `code_version` alone means "unknown": backfilled rows and failed git reads look the same.
   - *Tracker-started runs* have no request record. Once the item has a `code-version` event with a commit, they are judged by those events only, as the landed rule does; with none, they stay "unknown". Chat-started runs keep the rule above.
   - *Uncommitted changes*, or unknown: stays open.
6. **Several rounds:** drop each commit that is an ancestor of another commit of the same item, then require the remaining ones to have landed. Tested here on a scratch repository: after a squash merge of two rounds, round 1 alone reads "not landed" and round 2 reads "landed", also when round 2 is on its own branch. The current check requires every version, so it has the same fault for tracker-started tasks; fix it in the shared check.

A new run on an item the box closed (by this rule or the landed rule) sets it active again, with an event. Items closed by a person, the lead or the sorter, and dropped items, keep today's behaviour.

## Build brief for @dev

- **Build:**
  - Extend `shippedSweep` / `shipCandidates` in `engine.mjs` with the rule above; one closing path, not a second sweep. Write `state-set` done by `{system}`, with a plain reason ("the task finished; nothing to merge" / "the task's work is on the default branch"). Keep the existing re-check in the transaction (`lastSeq`).
  - Several-rounds rule in `trackerLanded` (`agents.mjs`), used by both kinds of item. A failed git answer means "not landed".
  - Reopen in `commit` (`runItem.mjs`).
  - An injected read for "has an open question card"; if it fails, don't close.
  - Look at no more than 20 uncached items per pass, oldest check first, so a merge never starts hundreds of git calls.
  - `coverage-gate.mjs`: count box-filed open items by why they are open (step open, held, failed or stopped, commits not landed, uncommitted, unknown, touched since).
- **Existing items:** no migration. The same rule closes them on the first passes.
- **Out of bounds:** items a person or agent filed (one task may be only part of them); adding or removing steps (#374, #568, #463); asking the forge about pull requests; any control, setting or notification; any agent or label name in product code.
- **Settled:** no waiting period (a later run reopens the item); failed and stopped stay open; commits only on a local branch stay open; the closing test starts from an index (`operation.job_id` has none today: go through the item's request link or add an additive index) and joins the query-plan test.
- **Acceptance:**
  1. A chat's task ends `done` with no commit: the item closes, nothing wakes the sorter or chaser for it.
  2. A task leaves a commit: open; after a squash merge: closed.
  3. Two rounds, second by `continues` on the same branch, one squash merge: closed. Second round not merged: open.
  4. Failed, stopped, lost, uncommitted changes, backfilled row with no facts, git error: open.
  5. Step open, held, live second run, open question card: open.
  6. The user or lead reopens it: stays open through later passes. A new run on a box-closed item: active, then closes again on the same rule.
  7. A routine's item never closes this way.
  8. Closing the backlog sends no message to any chat and creates no question.
  9. **Independent case (not the trigger):** a tracker-started item with two rounds in one squash merge closes; it doesn't today.
  10. Dry run on a copy of the live store: list every item that would close with its reason, and the counts of what stays open. This is the corpus gate; commit the report. Any item closed with unmerged or uncommitted work fails it.
- **Checks:** related tests while iterating; full typecheck and `npm test` once at the end, on a Freestyle VM.
- **Size:** M.
- **On return:** when @dev returns the branch, send it to @tech-lead for owner review, with the dry-run report.

## After merge: live check

One day after the deploy, run `coverage-gate.mjs` on the box: no box-filed task item with a clean `done` end and nothing unmerged is still open, and no closed item has unlanded commits. If "commits not landed" is the largest remaining group, decide then about work that lives only on local branches (reports, mostly).

## Neighbouring items

- **#632** (finished work re-queued from its title): #374 stops the new steps and this closes the item. Close #632 when this merges; don't build it separately.
- **#568, #463** (a second step on work a chat already ran): separate, still needed.
- **The 32 items with a step open** are outside this rule, because a step may be deliberate. Many look like steps the sorter added before #374, and they can still start a needless task. One pass by the lead: check #479, #484, #490, #492-#495, #498, #499, #502, #504, #506, #509, #510, #525, #526, #533 and #561 against what merged, and close the stale steps. The rule then closes the items.

## Decisions for the user

None needed to build. Worth telling them: finished tasks' items will leave the open list by themselves, about 80 are candidates on the first passes, and each can be reopened.

## Unverified

- How many of the 81 close at once: the live store isn't readable from here. The dry run answers it.
- The several-rounds rule was tested on a scratch repository, not on the real pairs (#2120, #2153): their branch commits aren't in the copy available here.
- The A1.11 share of runs with an item, and filed items per day: that routine's reports aren't readable from here. Neither changes the choice.
- That the 18 steps listed predate #374: inferred from the pattern; events read for only some.
