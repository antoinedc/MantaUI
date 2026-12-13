# Fix design: labelled tracker work that was never picked up (ethernal, 11–13 Dec 2026)

Reviewed: the live box's tracker store (`~/.manta/requests/state.sqlite`, copied read-only), `background-budget.jsonl` / `.json`, `delegate-jobs.json`, the manta-server journal from 12 Dec 05:41 (+01:00) on, the ethernal chat (`ses_215d9880…`, 13 Dec 09:37–09:51 UTC), and the live server source at commit `c391c0a7` (`/mnt/HC_Volume_105783934/relocated/bui-server`). File:line below refer to that commit. The branch this note sits on is an old base (4 Dec) without `src/server/tracker/`; @dev must branch from current `origin/main`.
All times UTC unless marked (the journal is +01:00).
Choice: three small fixes in this order: (1) tracker work stops being starved by the background share cap, (2) a task that dies with its label still open is retried, then reported, (3) a plain-language "this has not started for N hours, because…" signal through the channel that already exists. No new button or screen.

## Summary for the CTO

Nothing was wrong with the labels. The labels were set correctly, and the system then did not start the work, for two different reasons, and it told nobody for up to 34 hours.

1. **Never started (10 of the 14 stuck ethernal items, the biggest cause).** The box refuses to start agent-filed tracker work when "background work" has used its small share of the plan window (5 % of a week, 10 % of a 5-hour window at the "normal" level). One real @dev or reviewer run uses far more than that share (10–60 million tokens against a share of roughly 1–5 million), so the first burst of tasks overdraws the share and everything after waits until the window resets — hours for a session window, until 19 Dec for the OpenAI weekly window. The box sat at 0–2 running tasks for hours at a time while 58 tasks (across all projects) waited. Only work with a person behind it (a request linked, or filed by the user) skips this check. That is why the user's nudge — which makes the lead hand the item off, which links a request — started things instantly.
2. **Started, then died, silently (4 of 14).** Four reviews were started, then ended in seconds with "usage limit reached" (the reviewer runs on the OpenAI plan, which was used up) or "the task's session was never created". The tracker treats only two end reasons (stalled, time limit) as retryable. Any other failed end leaves the label open, nothing running, nothing waiting, no question for the user. They sat 10–38 hours.
3. **The safety nets were switched off by the same cause.** The tracker's own sorter and chaser (the "stuck" detector) are also refused by the same share cap (442 refusals in the budget log). Item #2's 24-hour deadline passed about 16 hours ago and it has never been chased. Items waiting to start have no deadline at all, so no check could ever catch them.
4. **Two items did the work but could not record it** (#11, #35, "no-next-label" holds): the handler's job was counted finished while its session was still running a command; when it woke later it was "not connected to the tracker". This is already fixed in the unreleased item #9 (ready to ship) of the MantaUI project. These two are visible to the user (held); the others were not.

What the user could see: nothing said "stuck". The Fleet page said the items were "with the team"; the user's own question on 13 Dec at 09:43 was "Why are those waiting for the 'with the team'?" and the lead answered "Nothing was actually being worked on… I was focused on the approved release queue, so I didn't notice." Needs you lists only items held for a question; none of these were held.

## Timeline (ethernal items that sat; UTC)

| Item | Labelled | What happened to the next step | Finally moved | By whom |
|---|---|---|---|---|
| #2 needs review | 11 Dec 19:01 | Reviewer started 19:03, ended in 2 s: "usage limit has been reached" (OpenAI plan). Not retried, not held. Deadline (12 Dec 19:03) passed, never chased. | 13 Dec 01:00 only a "please close" suggestion from Manta | manually |
| #8 needs review | 11 Dec 19:43 | Same: started 19:46, "usage limit" after 2 s, nothing after. 38 h. | 13 Dec 09:44 handoff | the lead after the user's question |
| #4 needs review | 11 Dec 13:56 | Waited 15 h (81 refused attempts), started 12 Dec 05:17, ended 05:25 "the task's session was never created". Not retried. | 12 Dec 23:29 handoff | the lead after the user's 22:38 message |
| #17 needs tech check | 12 Dec 00:10 | 187 refused attempts over 33 h | 13 Dec 09:45 handoff; the tracker's own launch 09:51 | the lead / dispatcher |
| #18 needs build | 12 Dec 00:10 | 187 attempts, still waiting now. It was already fixed and released (PR #1439); Manta suggested closing it at 12 Dec 17:55, label still open | not moved | — |
| #20 needs build | 12 Dec 00:10 | 127 attempts over 23 h | 12 Dec 22:27 handoff; dispatcher launch 23:14 | the lead after the user's message |
| #20 needs review (round 2) | 13 Dec 00:03 | Started 00:04, ended 00:08 "never created". Not retried. Still open. | not moved | — |
| #26 needs claims check | 12 Dec 10:10 | 131 attempts, still waiting | not moved | — |
| #31, #33 | 12 Dec 17:13 | 92 attempts each, still waiting (#33 deliberately lower priority) | not moved | — |
| #32 needs build | 12 Dec 17:13 | 92 attempts | 13 Dec 09:45 handoff | the lead |
| #34 needs spec | 12 Dec 22:37 | 64 attempts | 13 Dec 09:45 handoff; tracker launch 09:53 | the lead / dispatcher |
| #36 needs build | 12 Dec 22:37 | 64 attempts, still waiting | not moved | — |
| #1 needs build (round 2) | 12 Dec 05:10 | 158 attempts, still waiting | not moved | — |
| #25 needs review | 12 Dec 23:11 | 63 attempts over 10 h | 13 Dec 09:46 | the lead |
| #11 needs review (r2), #35 needs build | 12 Dec 18:52 / 22:37 | Worked; could not record ("This session isn't connected to the tracker" / "the tracker call failed"); held with a question | still held | visible in Needs you |

Across the 66 ethernal launches since 12 Dec, the median wait was 7 minutes but 26 (39 %) waited an hour or more, the slowest 34 h (box-wide: 175 launches, median 7 min, p90 11.5 h, 67 waited an hour or more). That split — instant or a day — is the signature of an on/off gate, not of a queue.
Box-wide today: 58 waiting rows (ethernal 7, envie 27, mantaui 11, ronda 7, leasebot 5) and 23 items with a failed handler and the label still open (ethernal 4, envie 10, ronda 4, mantaui 3, leasebot 2).

## Triage by cause (first failure per case; counts from the store and the budget log)

| # | Cause | Ethernal items | Box-wide | Evidence |
|---|---|---|---|---|
| 1 | Background share cap refuses tracker tasks ("level-cap"), box mostly idle | 10 of 14 stuck at 09:43 on 13 Dec | 58 waiting rows | CONFIRMED. `background-budget.jsonl`: `agent-trial` (the work type a tracker launch asks as) refused every hour from 11 Dec 12:00 to 13 Dec 09:00, 83–350 times an hour. Last records: `claude:weekly pct 0 bgPct 62.09 cap 5` (13 Dec 07:00–09:00), `codex:session bgPct 5.35 cap 5` (12 Dec 11:00 → still), `claude:session bgPct 13–27 cap 10` (12 Dec 01:00–08:00, 20:00–13 Dec 05:00). Concurrency from `delegate-liveness.jsonl`: 0–2 running tasks 12 Dec 06–09, 12–15, 20–21 and 13 Dec 02–08, bursts of 10 when a window rolled. |
| 2 | A failed end with the label still open is not retried and not held | 4 (#2, #4, #8, #20 r2) | 23 | CONFIRMED. `engine.mjs:68` retries only `stalled`/`time-limit`; `:1017` `relaunch` needs that and runs once; `:1028` handles only `status === "done"`. A `failed` end with another reason falls through all branches: no event, no hold. #2 and #8 sessions: `idle … outcome failed … provider.quota … usage_limit_reached`, 0 tokens (`delegate-liveness`: segment 61 s / 65 s, tokens 0). #20 r2 and #4: job `error: "The task's session was never created; nothing was started"`, `endReason: never-started`. |
| 3 | The chaser that would have exposed 1 and 2 is behind the same cap | all | all | CONFIRMED. `tracker/ask.mjs:10` asks the budget as `tracker-triage`; 442 `level-cap` refusals; the "stuck" hold needs `chase_count >= 2` (`engine.mjs:1336`), which only a completed model chase raises. #2: deadline 12 Dec 19:03, `chase_count 0`. Items waiting to start carry no `deadline_at` (e.g. #18, #31, #33, #36, #26), so they are never candidates. |
| 4 | Handler's job ended while its session still ran a command, so its later `tracker_label` was rejected | 2 (#11, #35) | n/a | CONFIRMED for #11 (report: "Verification is still running on a disposable VM", then "This session isn't connected to the tracker"). Fix already built: MantaUI item #9 (ready to ship, commit `3d23efd7`, not merged). #35: cause of "the tracker call failed" not determined. |
| 5 | Order and wake-up: oldest waiting row has no priority; rows retry on a timer up to 10 min | contributes | — | HYPOTHESIS, small. `engine.mjs:814` `ORDER BY d.next_at`; `:831` backoff doubles to 600 s. A row refused 187 times keeps a 10-minute timer while a fresh row polls every 30–60 s. Not provable from the store because the quick starters were also request-linked (exempt from the cap). |

Why the share cap bites this hard (CONFIRMED by numbers): a finished tracker task books its real usage on the same background share (`engine.mjs:1045`, `chargeBackground`), but admission only checks that the share is not yet full (`backgroundBudget.mjs:574`). So 10 tasks start together, spend several times the share, and the window is overdrawn until it closes. On top of that the percent meter is unreliable for Claude: the weekly percentage sat at 0 for 15 h while the box counted 54 million background tokens against a calibration of 871 thousand tokens per percent (one 4 M-token sample that jumped 23 points at 12 Dec 17:28; earlier samples were 39 M–972 M), giving a phantom 62 %. HYPOTHESIS for the cause of that one sample (seat/account change in the reading); the effect is CONFIRMED in the refusal record.

Not the cause: the 10-task box cap (it explains about a third of the log lines, and the box was far below it for many of the stuck hours); "no handler" or missing seats; the retry back-off itself (it only slows the retries).

Also seen, not fixed here: after a manual handoff the tracker still launches its own task for the same label (#20: handoff 22:27, dispatcher 23:14; #17: 09:45 and 09:53). Whether the work was done twice is UNVERIFIED (job records are pruned).

## Options

| Option | Right on failing + neighbouring cases | Cost / limits | Fit | Verdict |
|---|---|---|---|---|
| A. Leave the budget, raise the "normal" caps | Helps for a few hours; the next burst overdraws again; the claude meter bug still phantom-blocks | Spends more of the plan on background work for every kind of background call | Fixes nothing structural | No |
| B. Tracker tasks keep the plan-health rules (window exhausted / busy / projected high) and the money cap, but skip the "share" rule | Fixes all 10 never-started; neighbours (envie 27, mantaui 11, ronda 7, leasebot 5) identical | One new work type for tasks, no new setting; still protects the user's own interactive use because "exhausted / busy / projected-high" stay | Uses the existing three-class table in `backgroundBudget.mjs`; the chaser/sorter join the same class | **Yes** |
| C. Make agent-filed items inherit the request of the job that filed them (so they count as person-backed) | Correct in principle, fixes most items | Needs provenance through job → session → request for every filing path; routines and agents filing with no request still starve; larger | Good later, not the first move | Later, separate item |
| D. Per-launch estimate reserved at admission instead of "is the share full" | Fixes the overdraw | Needs a token estimate per task kind (no data); more machinery | Over-built for now | No |

Fix 2 (failed ends) and Fix 3 (signal) are independent of A–D.

## Choice and why

B plus two small fixes. B is the only option that removes the starvation without new controls or estimates; it changes the meaning of the user's "Background work" level for tracker tasks, so it is listed as a decision (not silently shipped). Fix 2 closes the "died silently" gap for every label with no label names in code. Fix 3 turns "waiting for hours" into one plain sentence to Manta (existing note channel), never a hold, because a held item stops launching (`ELIGIBLE` requires `held IS NULL`, `engine.mjs:810`).

## Build brief for @dev

Repo: MantaUI. Branch from current `origin/main` (the live server runs `c391c0a7`; this branch's base is older). Tests/typecheck on Freestyle only: `~/.local/bin/fs-run.sh mantaui <worktree> '<cmd>' dev-manta-base`; targeted tests while iterating, ONE full run at the end. No new UI control, setting or screen: if you think one is needed, stop and say so.

Build, in three separate commits:

1. **Tasks and the tracker's own sorter/chaser are not held by the share cap** (`src/server/backgroundBudget.mjs`, callers `agents.mjs` `trackerLaunch`, `tracker/ask.mjs`).
   - Add a work class for "essential" work (name it for what it is; no flag parameter on the existing function). Add work types `tracker-task` (used by `trackerLaunch` instead of `agent-trial`; keep `agent-trial` for real Architect trials) and move `tracker-triage` into the same class.
   - For that class, `planDecision` still applies `off`, `exhausted` (plan says used up), `window-busy`, `projected-high`, and the payg `usd-cap`; it skips only the two share checks at `backgroundBudget.mjs:574-575`. Level `off` still stops it.
   - The usage of finished tracker tasks keeps being booked (`chargeBackground`) so the activity log stays honest, but it no longer decides admission for this class.
   - Do NOT touch the other classes' behaviour. `readBudgetPause` (`agents.mjs:7005-7035`) must ask with the same work type the launch uses, or the Fleet banner and the launch disagree.
2. **A failed end with its label still open is never silent** (`tracker/engine.mjs` `jobEnded`, around `:1014-1040`, and `isInfrastructureEnd` `:68`).
   - Count as retryable: `endReason` `stalled`, `time-limit`, `never-started`, and a failed end with 0 tokens and no handler report (the provider-quota case). Do not match on error text beyond a short list kept in one place.
   - Retry up to 3 times (replace the boolean `relaunched` by a count; existing rows read 0/1 as before), each back to `waiting` with a delay of 15 / 45 / 120 minutes so a quota wall is not hammered. A `waiting` retry still passes Fix 1's admission, so an exhausted plan waits instead of failing again.
   - After the third failure, hold the item with the existing `user-visible` reason (the one #15 already uses) and a sentence that quotes the failure ("needs review on #8 stopped three times: the usage limit was reached"). Do NOT use `stuck`: it is in `SCREEN_WORDED` (`engine.mjs` near `:1500`), so the screen words it itself and the box's text would be dropped. No new hold reason, no new screen wording.
   - Same for a failed end where the handler did report but the label stayed open: unchanged (still goes to the existing nudge/hold flow).
3. **One plain sentence when something waits too long** (`tracker/engine.mjs` sweep, `tracker_note` table and `takeNotes`, as the "conflict" notes do).
   - A deterministic sweep, no model call: for an open item whose label has had a `waiting` dispatch row for more than 2 hours (or an `ended` failed row with the label open and no live row), write ONE note per item per 12 hours: "#18 has waited 14 h to start (the box has capacity but the background budget says wait / all slots busy)". Take the reason from the last refusal; store it on the dispatch row when `release()` logs it (`engine.mjs:967-975`).
   - Never a hold (a held item cannot launch). Manta passes the notes on through the existing per-reply mechanism. No Fleet or Needs-you change in this commit.
   - Give an item with a waiting row a `deadline_at` so the existing chaser logic can see it, but only if that does not change when a chase is "due" for items that run (check `chaseAt`/`chaseCandidates`); otherwise leave deadlines alone and rely on the sweep.
4. Small, same PR but separate commit, optional if it grows: oldest label first (`ORDER BY` the label's `added_at`, then `next_at`), and run a launch pass right after any tracker task ends so a freed slot is used without waiting for a 10-minute timer.

Out of bounds: raising any cap; changing the knowledge/curator/topic classes; adding labels or step names to product code (`noWorkflowVocabulary.test.mjs` must pass); resetting or editing live tracker rows or the budget file; touching holds for `no-next-label` (that is item #9); any new control or text on a screen; releasing.

Settled: no estimate-per-task (option D); calibration of the percent meter is NOT part of this brief (see Decisions; with Fix 1 it no longer blocks tasks); a held item is not used as a signal because holds block launches.

Acceptance (all on Freestyle; commit the report):
- Corpus gate, built from the real store: copy `~/.manta/requests/state.sqlite*` and `background-budget.jsonl` to a temp dir (private text; do not commit them; commit only counts) and replay: with Fix 1, every `tracker-task` refusal in the log with reason `level-cap` is admitted, every `exhausted` stays refused (codex 100 % on 11 Dec 12:00 → 12 Dec 04:22 must still refuse). Report counts before/after.
- Independent case (not ethernal): the same replay for the envie, mantaui, ronda and leasebot waiting rows (27 / 11 / 7 / 5): none stays waiting because of `level-cap`.
- Failed-end tests (engine tests with neutral labels): usage-limit failure with 0 tokens → back to waiting with 15 min delay, not a hold; third failure → `user-visible` hold quoting the failure; `never-started` retried; `stalled`/`time-limit` behave as before; a job that ended `done` is untouched; a retry that is refused by the budget waits and does not count a failure.
- Waiting-too-long test: 2 h waiting row → one note, a second sweep inside 12 h adds none; item is not held and still launches when admitted.
- `readBudgetPause` and the launch agree (same work type) — a test with a paused plan.
- Existing tracker, budget and Fleet tests pass; typecheck passes.
- Live check after merge and release, by the lead (read-only): within one hour the 7 ethernal waiting rows start or show a different reason than `level-cap`; the budget log shows no `tracker-task`/`tracker-triage` refusal with `level-cap`; the four stranded reviews either re-run or are held with a quoted reason; `chase_count` of #2 moves.

Size: M. Fix 1 and 2 are small and independent; ship them first if Fix 3 grows.

## Decisions for the user (recommendation first)

1. **Should tracker tasks count against "Background work: normal"?** Recommend no: they are the pipeline the user approved; the cap was sized for cheap housekeeping calls. They would still stop when the plan itself is nearly used up or past the daily money cap. Alternative: keep the cap but raise it for tasks — it will starve again after the next burst.
2. **Fleet wording (needs your approval, not in the brief).** Show, on a "waiting to start" item, how long it has waited and why, instead of only "with the team". The chat note in Fix 3 covers it without any screen change.
3. Percent-meter calibration for Claude (one outlier sample made the box think background work had used 62 % of a week): separate fix, I would file it; low value once decision 1 is taken.

## Unverified

- What the Fleet page actually displayed to the user (no screenshot; the page's pause banner is only shown when every model is paused, `agents.mjs:7005`, so a pause that affects only the Claude or only the OpenAI models would not have shown).
- Whether the double launch after a manual handoff duplicated work.
- Why #35's `tracker_label` call failed.
- Cause of the 12 Dec 17:28 calibration jump.
- Journal lines before 12 Dec 05:41 (+01:00) are not on this box's journal; earlier waits are taken from the store (attempt counts) and the budget log.
