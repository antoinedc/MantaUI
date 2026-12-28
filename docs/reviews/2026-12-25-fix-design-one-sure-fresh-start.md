# Fix design: no fresh start without knowing what went out (2026-12-25)

Reviewed: `ship-565-recovery-fixes` at `853c444c`, the Reviewer's tests at `f6ee628c`. Recovery is off and stays off.
**Choice: one guard at the single place the engine starts afresh, shared with the tracker's retry. It asks about every earlier run of the task, not about what a row happened to carry.** The three patches are not enough.

## 1. Problem and root cause

**CONFIRMED.** What a run sent is copied from step to step (row to row, check to check). Every writer has to remember to copy it, and "nothing was copied" is read as "nothing went out". So each forgotten copy is a silent repeat.

I ran 11 more probes (`evidence/2026-12-25-recovery-owner-probes.txt`), then the same probes with the three suggested patches applied on a scratch copy:

| | At `853c444c` | With the three patches |
|---|---|---|
| The Reviewer's three | fail | pass |
| P7 | fails | passes |
| P1, P2, P3, P4, P6, P8, P9, P10 | fail | **still fail (8)** |
| P5, a task with no item | fails | fails; can't occur, every run is filed on an item (`runItem.mjs` `commit`) |
| P11, control | passes | passes |

My version of patch 3 also broke two existing tests about typed answers, because it reads the whole record before every question.

## 2. Every path that starts work again

"Reaches": does what is known, or can still be read, reach the person or the new run?

| # | Path | Today | After |
|---|---|---|---|
| 1 | Box's own repeat, same session | **No**: run 2's check erases run 1's sends (Reviewer 1) | Note names them, and any earlier run not checked |
| 2 | Box's own fresh start: run 1 sent, run 2 never started | Yes | Guard |
| 2a | … run 1 was never checked (P2) | **No** | Guard reads it |
| 2b | … run 1 ended with no row (P10) | **No** | Guard reads it |
| 2c | … a run the user stopped came between (P1), or itself sent (P9) | **No** | Guard |
| 2d | … after a dismissed question (Reviewer 2) | **No** | Guard |
| 2e | … the session disappears between check and start (P8) | **No** | Guard sits at the start itself |
| 3 | "Try again", same session | Same hole as 1 | As 1 |
| 4 | "Try again", only a fresh start possible (Reviewer 3) | **No** when only cut-off steps were checked | Guard, then today's "Run it again?" question |
| 5 | "Run it again" after being told | Yes | Starts once, not asked again |
| 6 | "Send the rest" (P4) | **No**: names this run's sends only | Same note as 1 added |
| 7 | Another account or model | Same session only; refused if it is gone | Unchanged |
| 8 | Typed answer, passed to the lead | Yes, or says "wasn't checked"; a known send can be lost (P7) | Yes, for every run |
| 9 | "Look into it" message, then the lead's fresh start | Yes, for the last run | Every earlier run is read first |
| 10 | Tracker's retry, plan-limit wait, stranded ends (all go through the dispatcher) | Only what the open row carries | Guard |
| 11 | The same after the row closed: queued over 4 h (P3), dismissed (P6), "Don't run it" | **No** | Guard; a queued one reopens so the person is asked |
| 12 | Box's Resume after an OpenCode restart | Same session | Unchanged (judged a note) |
| 13 | Signed in again, folder back | Becomes 1 or 2 | As 1 or 2 |
| 14 | Routines | Left out | Left out |
| 15 | Person's own Run again / Resume button; lead's own hand-off | Not held back | Unchanged: section 6 |

## 3. Every place that writes, clears or replaces the finding

| Place | Today | After |
|---|---|---|
| `engine.mjs` `keep` | Drops `earlier`, replaces the last check | Adds to that run's findings |
| `keepRecord` | Replaces `record` | Adds |
| `couldNotCheck` | "Unknown" hides a known send | Adds |
| `askBeforeFresh` | Rewrites the question fields | Goes; the guard marks the question |
| `ledger.mjs` update on a new failure | Squeezes to `earlier`; an unchecked run becomes "nothing" | Keeps the findings, clears only the question fields |
| `ledger.mjs` insert | Copies from `answered` rows only | No copy: findings are looked up across all rows of the item |
| Rows closed as dismissed, superseded, queued, already done, nothing left | Forgotten | Still found by the lookup |
| Verdicts in memory (tracker, Resume), lost at a restart | Forgotten | Saved by the guard; otherwise that run is read again |

## 4. Options

| Option | Closes the table? | Cost | Verdict |
|---|---|---|---|
| Three patches | No, 8 reachable cases stay | One extra check before many questions | No |
| Finding only ever added to, still carried row to row | No: 2a, 2b, 2c and 2e have nothing to carry | None | Half of the answer |
| **Findings by run, plus one guard over the task's runs** | Yes | One check per unread earlier run, only at a fresh start | **Chosen** |

**Why it stays closed:** the list of runs comes from the run table, which recovery doesn't write. A run with no finding counts as "not read", never as "nothing sent". A path someone forgets later therefore leads to a check or a question, not a repeat.

**Cost.** The spec's figures: about 80 never-started failures in 14 days (6 a day), 40,000 tokens per check (assumed). With one unread earlier run each: at most 0.24 M tokens a day, 2.4 M at 10x. Never-started and read-only runs cost no model call. A fresh start may wait 1 to 2 minutes, 10 at most, per unread run.

No new table, setting, question or control. One index is added on the existing recovery table, for the lookup.

## 5. Brief for @dev (one round, size M)

**To:** @dev. **Goal:** the box never starts a failed task afresh unless every earlier run is known to have sent nothing, or the person has been told and said yes.
**Base:** `ship-565-recovery-fixes` at `853c444c`. Read this note, `src/server/work/recovery/` and the tests in `f6ee628c` (copy the three tests; don't merge that branch).

**Build**
1. **Findings by run.** `outside_effect` keeps its question fields (`verdict`, `effect`, `kind`, `done`, `total`, `evidence`, `why`) and gains `runs: { <jobId>: [finding, …] }`. One function writes it. It only appends to `runs` (exact duplicates skipped). A finding's `how` tells cut-off steps (`resume`) from the whole record (`retry`, `record`). A gate "yes" with no answer is saved as `effect: "none"`, for that `how`. `record`, `earlier`, `carriedOver`, `answeredOfItem`, `askBeforeFresh` and `sentEarlier` go.
2. **Ledger.** A new failure keeps `runs` and clears the question fields. An insert copies nothing.
3. **The task's runs**, one helper used by the guard and both messages: runs of the item in `item_run` that ended `failed`, `stopped` or `lost`, are not routine runs, whose tracker step isn't closed (the ledger's `stepClosed`, per run), and with no `done` run of the item created after they ended. Findings are merged from all recovery rows of the item. No item: treat as unknown.
4. **The guard**, `freshStart(row)` → `yes | checking | ask`:
   - any run with a finding other than `none`: `ask`, without reading more;
   - each run with no whole-record finding: `gate.mayRepeat({ jobId, how: "record", ran })`, save the result; `checking` returns `checking`;
   - all `none`: `yes`.
   - On `ask` it sets the question fields: `verdict: "ask"`, with `why` only when nothing is known to have gone out, so today's two questions are used.
   - `ran` lets the gate read a run whose record was cleaned up. Pass `{ sessionId, started: true }` when `item_run.session_id` is set. Pass `{ sessionId: null, started: false }` only when `end_reason` is `never-started` and the run continues no other. Otherwise pass nothing: a missing session id must never read as "never started".
5. **Where it sits.** Inside `startAgain`, directly before `rerunTracked` / `handOffAgain`, the only two fresh starts. Skipped for routines and when the answered question was `may-have-sent` or `check-failed`. `startAgain` returns `started | checking | ask`, and both callers handle all three:
   - **Answer:** `checking` leaves the row `acting` and the next pass goes on. `ask` removes the key from `tried` and asks, as today.
   - **Box's repeat:** keep today's own-run check first, because it decides "already done". `checking` is "not now"; `ask` asks.
6. **Tracker.** `index.mjs` calls one engine method instead of `sentEarlier` + `mayStart` + gate. Order: known send → `ask`; not claimable → `checking`; own run through the gate (`retry`, saved); then the guard. It works from the item's newest row in any state; with no row, today's gate alone. On `ask`, a row closed as `queued` goes back to `recovering` with no claim, or the work would stop with nobody told.
7. **`recover()`** asks first when the row is already marked `ask`, before any claim. Otherwise a row the tracker claimed waits up to 4 hours.
8. **Messages.** The lead's text and the resume note are built from step 3: all quotes, "couldn't be checked", and which runs weren't checked. "Send the rest" gets the note too. `look()` reads every unread run before it writes to the lead.

**Settled**
- "The person's answer is never gated" now means an answer given after being told. A plain "Try again" is checked only when it can't continue the same session.
- Don't read the whole record before every question: the guard reads it when it matters, also after clean-up.
- A later successful run, or a closed tracker step, ends the memory.
- If a new question, setting or table seems needed, or product code grows by more than about 150 lines net, stop and report.

**Out of bounds:** the flag, `outsideCheck.mjs`, routines, `delegate.mjs`, the renderer, `mobile/`, the person's own buttons.

**Done when**, one test each, named by row:

| Row | Test |
|---|---|
| 1 | Reviewer 1. Also: run 1 unread, run 2 resumed: the note says run 1 wasn't checked |
| 2 | Existing "never started: the box asks" test |
| 2a, 2b, 2c, 2d, 2e | P2; P10; P1 and P9; Reviewer 2; P8 |
| 3 | Run 1 sent, run 2's check finds nothing, "Try again": the resumed session is told |
| 4 | Reviewer 3. Also: record cleaned up but session readable: nothing sent starts once with no second question; something sent asks |
| 5 | Existing "isn't asked again" test |
| 6 | P4 |
| 7 | Session gone, another account chosen: nothing starts afresh, asked again |
| 8 | P7, and a typed answer names run 1's sends |
| 9 | Run 1 unread, run 2 fails: the lead's message names run 1's sends |
| 10 | Through the real dispatcher: earlier run sent → no launch and one question on the next pass; nothing sent → launches |
| 11 | P3 (then asked, not dropped), P6, and the same after "Don't run it" |
| 12 | Existing restart Resume tests unchanged |
| 13 | Signed in again after run 1 sent and run 2 never started: asks |
| 14 | Existing routine test |
| 15 | "Run again" by the person: `tracker.rerun` still launches ungated |
| Writers | A test that only one statement writes `outside_effect` in the engine, and `rerunTracked` / `handOffAgain` are each called once, in `startAgain` |
| Control | P11 with a really closed step (`trackerStep` in `ledger.test.mjs`): starts by itself, no question |
| Restart | Box killed between any two passes of 2a and 4: no fresh start, no second question |

P-tests are in `docs/reviews/evidence/2026-12-25-recovery-owner-probes.txt`; adapt P3 and P6 to the new method and drop P5. The query-plan test stays green. Related tests while iterating, one full check at the end.
**Report:** branch, commit, test per row, deviations, and the replay report's numbers if any of the 64 cases changes.
**On return:** send the branch to @tech-lead for owner review.

## 6. What can't be fully closed

| What remains | How likely |
|---|---|
| The check misses a send: it wrongly says "nothing went out" | Not measured. The largest remaining risk. It must quote the record, but a quote doesn't prove an absence |
| A process the run left behind sends after the check | Rare. The check already rereads after a minute |
| The lead hands the task off again from the ordinary "it failed" message, before the check is done | Occasional. An agent's own decision, not the box's. Holding it back would be a new behaviour |
| Work moved to a new item: nothing links it to the old one | Rare, only by a person or the lead |
| A later success on the item was about something else, and ends the memory | Rare: needs a send, an unrelated success, then a launch that never starts |
| A task on another machine may resume in a new session with only a summary | Not checked; look at it with the own-servers work |

**Unneeded questions:** a few, when an old run's session can't be read or a parallel step had sent something. Visible and answerable, so a note.

## 7. Decisions for the user
None. Same questions, same buttons.

## Unverified
- Real frequency of each case: this checkout has no access to the box's stores. The daily figures are the spec's.
