# Owner review: no "failed" notification while recovering (#565, 2026-12-25)

```
MERGE: yes. Recovery stays off, and nothing changes while it is off.
SWITCH ON: no. One older fault first (finding 1), with finding 2 in the same small change.
COMMIT: f6a3d3fb (8de51676 + f6a3d3fb)
UNVERIFIED: full suite (Dev's report, CI); a real phone
```

Dev's fix does what the Reviewer's finding asked for. Finding 1 is not from this fix: it has been in the ledger since brief 1, and my earlier reviews missed it.

## Findings

### 1. BLOCKS THE SWITCH: two failed tasks on one item keep replacing each other
- **What happens:** an item has one recovery record. When two of its tasks ran at the same time and both failed, every 15-second pass takes the first as a new failure, then the second again. The record restarts each time.
- **Measured** (real ledger and engine, scripted clock, two stalled tasks, nobody reacting for 5 hours):
  - 954 messages to the project's lead, about four a minute. Each has its own id, so none is dropped as a repeat, and each wakes the lead or queues behind its turn.
  - No automatic retry: the count of tries passes the limit of three within 30 seconds.
  - The question then says "Digest didn't finish after 2406 tries".
- **How likely:** on 24 and 25 Dec about 1 run in 8 on this box overlapped another run of its item. Two overlapping failures happened twice in the last week (22 and 24 Dec). Both were restart cuts, resumed within about a minute, which ends the loop. A stall, a lost sign-in or a provider outage has no such quick resume.
- **How bad:** model usage and a flooded project chat, until a newer task starts on the item or the time is up.
- **Where:** `consider` in `src/server/work/recovery/ledger.mjs`. "Already recorded" only looks at the record's latest run.
- **What would pass:** a failure that ended no later than the one on the active record never takes it over. Two overlapping failures, in either order of ending: one record, two tries counted, one message to the lead, the normal retry times.

### 2. Not blocking alone, same change: a routine that was already failing at the switch-on stays silent
- Failures active at the switch-on are marked "no notification", as approved. The mark stays on the record when the **next** scheduled run fails.
- **Measured:** the next run's failure sent no "failed" notification, and its question sent none. The question is in the app. This repeats at each failure until a run succeeds.
- This box has no active failure record now, so it is not affected today. Other users' boxes can be.
- **What would pass:** a failure held by a "no notification" record sends the normal "failed" notification, once.

## Your five checks

**1. Order and double recording: safe.**
- The end hook, the sweep, the engine's pass and the routine's own recording, run together: one record, one failure counted, no second question.
- The retry time comes from the task's own end time, so recording earlier doesn't move it.
- An error while recording is caught: the run ends normally and notifies. The routine now waits for a few local reads before its result is delivered. No lock is held during them.

**2. Silence**

| Path | How likely | How bad | Verdict |
|---|---|---|---|
| First 15 seconds after the switch-on | Once per box | The question is in the app, without a notification | Accept |
| Shared item | See below | One run's failure is not announced | Accept |
| Restart between giving up and sending | An instant | One notification lost | Accept |
| Already failing at the switch-on (new) | Once per box, but lasts | Repeated silence | Finding 2 |

Shared items, from this box's records since 19 Dec:
- **Sharing is common:** 82 of 257 routine runs were on an item named for them, often one that other tasks also use. 29 of 257 (11%) had other work on the item within 4 hours.
- **With a failure it is rare:** none of the 22 failed routine runs had other work on the item within 6 hours. 9 of the 22 were on the item of one hourly routine, now closed. A failure on a closed item isn't held, so it notifies at once.
- **The other task fails too:** yes, its question reaches the person, with a notification. It names the item, not the routine. Measured: one question.
- **The other task succeeds:** nothing is said, and the routine isn't retried. Measured: no notification, no question. This is the real gap. The run itself keeps its failed result. It matters most for a one-off check, which has no next run.
- **Cost of a fix:** small, but it needs a second way to give up on a run. Not worth it before it happens once.

**3. Noise: one case, minor.** A routine asks for a sign-in, the person signs in, and its next run is due within 15 minutes: the question's notification is followed by "failed" for the old run. Harmless and rare. If recording fails, "failed" goes out and a question can follow, as Dev intended.

**4. Recovery off: unchanged.** The new recording isn't connected, the late-report notification needs it, and the engine isn't built.

**5. Server dies after the answer is saved, before the work starts: covered.**
- Test: "killed between storing the answer and acting: the next start acts once, and a run made since the answer is not doubled" (`engine.test.mjs`). It uses a task and "Try again".
- I ran the same crash for a routine and "Send the rest": continued once, the routine not run again, no new question. No further test is needed before the switch-on.

## Tests run

| Run | Result |
|---|---|
| Switch off: routines, recovery, notifications, run records | 549 of 549 pass |
| Switch on: the same, plus status and capabilities | 586 of 589 pass, 2 skipped, 1 fails: the capability list, which the switch-on commit must extend (round 4, finding 3) |

I also tried the brief's two changes on a scratch copy, then removed them: 4 lines. The overlap case then gave 2 tries counted, one automatic retry (two stalled tasks) or one message to the lead (cause unknown), and one question. The already-failing routine sent one "failed" notification. All 503 recovery and routines tests still passed with the switch off.

## Brief for @dev (S)
- **Goal:** two failures of one item are recovered once, and a routine already failing at the switch-on can still notify.
- **Build:**
  1. `ledger.mjs`, `consider`: inside the transaction, stop when the active record's latest run ended at or after this one.
  2. `recordRunNow` also answers whether recovery will speak about the run: held, and not marked quiet. The routine stays silent only then.
- **Tests:** overlapping failures in both orders of ending, over several passes, with the lead's messages counted. As an independent case, a routine run and a task on one item. A quiet record whose next scheduled run fails: one "failed" notification, and the question adds none.
- **Do not touch:** the switch, the one-record-per-item rule, the quiet rule for questions, the shared-item gap.
- **Done when:** those tests pass, each fails without its change, and the recovery and routines tests pass with the switch on and off.
- **On return:** @tech-lead for a short owner review. Then the switch-on commit, with the capability added to its two lists.

## After the switch
Live check on the first day: no recovery record counts more than 4 failures, and no project chat gets two "nothing left to try" messages for the same run.
