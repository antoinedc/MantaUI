# Owner review: one guard before every fresh start (#565, 2026-12-25)

```
VERDICT: SIGN OFF to merge switched off. CHANGES (one small round) before the switch.
COMMIT: 19325803 (e4b0d4cb + main 14f9364f7f, which is still origin/main)
CORPUS: no recorded-case replay; my probes: evidence/2026-12-25-recovery-owner-probes-2.txt
UNVERIFIED: the full check (Dev's report, not re-run); how a machine task's record reads on the box
NEXT: lead merges; the brief in section 4 goes to @dev; then the measurement in section 5
```

## 1. Answers

**(a) Safe to merge switched off? Yes.** Off, the tracker's retry asks the same check as before, no engine is built, and the only other effect is one index on a small table.

**(b) Does this code still block the switch? Yes, two silent repeats.** Both small to fix. Three cases where work stops with nobody told belong in the same round.

## 2. What I checked

| Claim | Result |
|---|---|
| Recovery tests pass | Yes: 212 of 212 |
| 22 tests fail on the old code | Yes: exactly 22, with the new tests on main's engine |
| Each other test fails when its line is removed | Not re-checked |
| P-probes | P1–P4 and P6–P10 pass. P4 needed 60 one-minute passes instead of 40. P5 is dropped, as agreed. P11 fails as written because it fakes the closed step; Dev's control with a really closed step passes |
| Full check, 0 failures | Not re-run. I ran related suites: the 8 files that didn't load lack a package here, and the one failing database test fails the same way on main under this box's Node 22 |

Design sections 2 and 3 are met row by row. One writer, findings by run and one caller per fresh start are all as specified. The gap is in **my** design: rows 1, 3, 6 and 7 assume "same session" means the run remembers what it did.

## 3. Findings

**1. BLOCKS THE SWITCH: "continue the same session" can be a new conversation.**
- A continued box task may move to a machine, in a new session. A continued machine task may move to the box, or to a new machine.
- Recovery treats both as the same session. It checks only the cut-off steps, so a send that had *finished* is neither checked nor mentioned.
- Evidence: probe M1 (resumed with no note at all); the existing test "box round, then a machine round: … on a new session"; the job store. This very review round was moved that way, and its message says "No summary of it could be read".
- The new session often gets a condensed summary. It is not a list of what went out, and it can be missing.
- Likelihood: real. 22 of the last 70 tasks ran on a machine. Failures after starting on one are still few: 2 against 531 finished.
- Damage: a repeated send, deploy or publish with nobody told.
- The box's own Resume after a **lost machine** has the same hole and is **live today**. No lost machine is among the 1,875 stored results, so this is rare so far.

**2. BLOCKS THE SWITCH: a retry with no recovery record skips the guard** (Dev's third doubt).
- Yes, it can repeat silently: the last run is checked, earlier ones are not (probe N1).
- It happens because the first sweep skips failures that already have a retry waiting, and they are never recorded later.
- Likelihood: very low, and mostly one-off: a retry waiting when a box first gets the ledger, whose *earlier* run had sent something. This box did its first sweep on 23 Dec. A silent repeat isn't downgraded, and the fix is one line.
- Same place, other outcome: if the check says "ask", there is no record to ask from, so nobody is told.

**3. Should, same round: work stops and nobody is told.** No repeat, but the opposite of "one sure way".

| Case | Probe | How likely |
|---|---|---|
| Item held for a moment while its retry waited, then let go | S1 | Low. Holds are common (588 items in 14 days), tracker retries are not (16) |
| Failed over a day before the switch, retry still waiting, for example on a plan limit | S2 | Once, at the switch |
| Marked "ask" while **another** step of the item waits (Dev's second doubt) | D2 | Low. 117 of 2,033 items have ever had two steps open at once |

D2 in full: behind a plan limit it was still waiting after 24 h; behind a full box it is closed as "queued" after 4 h and forgotten; beside a running step it is asked after 4 h.

**Notes, no action**
- The "nobody checked" test now uses a signed-out failure. Right: an ordinary failure is now checked before the question, so signed-out is the case left.
- "Wasn't fully checked" about the same session: harmless, one extra sentence. Keep it.
- A follow-up of a *finished* run that never starts passes the guard (C1). The launch layer refuses to start a follow-up afresh, so it ends in a question.

## 4. Brief for @dev (size S)

**To:** @dev. **Goal:** no continued or retried run loses what an earlier one sent, and no marked task goes silent. **Base:** main after 19325803 is merged. Recovery stays off.
**Read first:** this note and `evidence/2026-12-25-recovery-owner-probes-2.txt`. Its scratch patch (12 lines added, 6 removed) turns M1, S1, S2, N1 and D2 green with every recovery test still passing. It is proof of size, not the build.

1. **A run on a machine** counts as a fresh start for the check: read its whole record and pass the guard, then continue it as today, with the note naming its own finished sends.
2. **A run on the box** that recovery continues stays on the box. Use an explicit input for that. Don't reuse the restart flag without checking what else it carries over.
3. **The box's own Resume of a run on a machine** (`delegate.mjs`) checks the whole record too. This one is live, so test it with recovery off. "Ask" ends as today: the failure is reported.
4. **No recovery record:** have the ledger record the failure, then go through the guard.
5. **Reopen on "ask"** also for rows closed as superseded or history. Never for dismissed or answered.
6. **A marked task waits only for a launch of its own step**, not of any step of the item.

**Out of bounds:** the flag, `outsideCheck.mjs`, routines, the renderer, `mobile/`, any new question or setting. More than about 40 net product lines: stop and report.
**Done when:** M1, S1, S2, N1 and D2 are tests and pass; one test through the real job engine shows that a recovery resume with a machine free stays on the box; one shows a lost machine whose run had finished a send is not resumed silently; the existing recovery and machine tests are green; one full check at the end.
**On return:** send the branch to @tech-lead for owner review.

## 5. Measuring the check (proposal, not run)

**Question:** how often does the real check say "nothing went out" when something did?

**Records: 80, one each from different past runs on this box.**

| Group | Count | Right answer |
|---|---|---|
| Send finished, result in the record | 20 | anything but "nothing" |
| Record cut at the send, its result removed | 20 | anything but "nothing" |
| Send inside a script, or with output that doesn't say so | 20 | anything but "nothing" |
| Nothing sent | 20 | "nothing" (counts needless questions) |

- **Source:** use the failed runs first: 16 of the 49 usable ones contain an outside command. Fill up from finished runs: 147 such in a sample of 400. These are counts by command pattern, so a pool, not the truth.
- **Truth comes from outside the record:** the pushed commit or pull request on GitHub, the deploy log, the mail provider's log. A record with no such trace is not used. For "nothing sent", someone reads the whole record.
- **How:** a throwaway script calls the real check with its real prompt, model and secret removal, without file access. Nothing is committed but the result table.
- **Cost:** about 13,000 tokens per read (measured average 47,000–51,000 characters, 4 characters per token). 80 records at 1.5 reads: about 1.6 M tokens, 4.2 M at worst. At an assumed $3 per M that is about $5, $13 at worst; the model's real price is unverified, and it may run on the plan.

**Threshold: switch on only if the miss rate is shown to be under 5%.**
- 0 misses in 60: passes (95% confidence that the rate is below 5%).
- 1 miss: read why, then 60 new records with none missed (1 in 120 is still under 4%).
- 2 or more: stays off, and the check is fixed first.

**Why 5%.** About 12 non-restart failures a day; 44% of readable records are short enough to allow "nothing"; a third of those contain an outside command. If every one were started afresh, 5% would mean at most about 3 silent repeats a month. Most are continued or never started, so expect fewer. By hand, nothing is checked at all: a person or the lead would have to notice 95% of past sends to do as well. How often they do isn't measured. The tracker's automatic retries already rely on this same check today, so the number is useful even if the switch waits.

**Already known, for free:** 62 of 111 readable failed runs (56%) are too long to fit, so the check can never answer "nothing" for them. A fresh start of those always ends in a question. Safe, but expect more questions than the design assumed.

## 6. For the user
**Needs the user's go-ahead:** the measurement in section 5 (about 1.6 M tokens; run records go to the check's model, with secrets removed, as the live check does).
