# Owner review: the failure question opens to show why, #565

Reviewed: **dd209a29** (one commit, 9 files). Its parent has the same files as main ef38197b, and it merges with no conflict.

```
VERDICT (merge, recovery off): SIGN OFF
VERDICT (switch-on): CHANGES, one: finding 1
COMMIT: dd209a29   CORPUS: N/A (words built from records, no reader or matcher changed)
UNVERIFIED: a real box with recovery on; Dev's full-suite totals (not re-run)
```

Finding 1 of `2026-12-25-owner-review-recovery-desktop.md` (the question can't be opened) is **closed**.

## Findings

**1. Blocks the switch-on, not the merge: a routine cut off while sending asks "Send those 4?" and offers only "Don't send them".**
- **Seen (probe):** a routine run, 6 of 10 sent. Question: "…6 of 10 went out; the other 4 may have too. Send those 4?" Options: `["Don't send them"]`. The same case as an ordinary task gives both options.
- **Approved:** the design's text and mockup for this case are the *daily outreach*, a routine, with "Send the 4". The technical spec (§5) leaves the option out only when the session is gone. A routine run's session is kept after it ends.
- **Cause:** `canResume` in `recovery/engine.mjs` answers no for every routine. It is older than this commit. I missed it in the earlier rounds.
- **It is safe today.** Nothing goes out twice, and typing "Send the 4" reaches the project's lead with the list of what went out.
- **Don't just show the button.** Every start of a routine goes through "run the routine now" (`startAgain`), a fresh run that would send all 10 again.
- **What would pass:** the brief below.

**2. Not blocking, do it in the same branch: an earlier try can say "the cause isn't known" when it is.**
- Probe, sign-in expired twice: line 1 "It failed, and the cause isn't known", line 3 "Its sign-in had expired". The same happens for a run cut off by a restart.
- The cause of an earlier run is read again without the facts that confirmed it. Smallest fix: say only "It failed." for an earlier run with no confirmed cause.

## The five points

1. **Matches the brief.** Two reads made 0 writes and 0 actions. No model call, nothing queued. Counts come only from the saved check result, times only from the run records. No error text or path is used in a line. Settled, unknown and switched off all answer "not written yet". With the switch off the key is never sent.
2. **Missing "If it waits" is safe.** The merged desktop panel, rendered without it, shows only "What led here" and "The options": no empty heading, no crash. The iPhone app never reads this text or the question list, so there is nothing to decode.
3. **"Send the 4": a gap, not an intended limit.** Finding 1.
4. **Same task number in two projects: doesn't matter.** Only the "signed out" question spans projects. Its tasks share one cause and one action, and each line has the title. No fix.
5. **Switch-on commit: unchanged.** The same three edits as in the previous review, after finding 1 is merged.

## What ran (this machine, dd209a29)

| Run | Result |
|---|---|
| Server: recovery, context, agents, rpc, capability and error-body tests, switch off | 1,413 of 1,413 pass |
| The same, switch on | 1,409 pass, 4 fail: only the capability list |
| Capability tests, on, with the switch-on commit's two list edits | 15 of 15 pass |
| Desktop work screens (75 files) | 1,143 of 1,143 pass |
| Server and web typecheck | pass |
| Seven throwaway probes (not committed) | as described above and below |

## Brief for @dev: "Send the rest" for a routine (box only)

- **Goal:** a routine run cut off while sending, with verified counts and its session still there, offers "Send the 4". It carries on in that same session and never runs the routine afresh.
- **Read first:** this review; `recovery/engine.mjs` (`canResume`, `questionFacts`, `startAgain`, `startedSince`, `foundOf`); `continueJobRecord` in `delegate.mjs`.
- **Build:**
  1. For this option only, look at whether the routine run's session exists. Every other use of `canResume` stays as it is, so the check still reads the whole record.
  2. That answer continues the run's own task, as it does for an ordinary task. If it can't, ask again without the option. Never fall back to running the routine.
  3. After such an answer, "already started?" also counts the continued task, not only new routine runs.
  4. What the routine run sent still counts if the continued task fails. Today it is forgotten, because the continued task isn't a routine run. Probe: such a task stalled with its session gone, and the box handed it off again by itself.
  5. Finding 2's one line.
- **Out of bounds:** desktop, new texts, automatic repeats of routines, the switch.
- **Done when these tests pass:**
  - Routine, 6 of 10, session there: both options, "Don't send them" first. "Send the 4" makes one continue with the list of what went out, and 0 routine runs.
  - Session gone, unreadable, or counts not known: no "Send the 4".
  - Continue refused: asked again without it, 0 routine runs.
  - Box killed right after the continue: no second one, and no new question.
  - Continued task fails with its session gone: the box starts nothing afresh by itself; it asks.
  - Two answers at once: one continue.
  - Related tests with the switch off and on.
- **On return:** send the branch to @tech-lead for owner review.

## Minor

- A routine's question also lists an earlier incident of the same routine. The lines are dated and true.
- If a question is settled just before it is opened, the panel says the text "will appear here"; it won't.
- `src/server/work/README.md` doesn't list the new key.

## After the switch

Live check as in the previous review, plus: open one failure question and compare its lines with the task's history.
