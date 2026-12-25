# Owner review: two overlapping failures, and the quiet routine (#565, 2026-12-25)

```
VERDICT (merge, recovery off): SIGN OFF
VERDICT (switch-on): NO. One change first (finding 1)
COMMIT: 6406dd3f
UNVERIFIED: a real box with recovery on; a real phone
```

6406dd3f does what findings 1 and 2 of the last review asked. My brief was too narrow: it only covered the loop while the item's record is open. The same cause is still there once the record is closed.

## Finding

### 1. BLOCKS THE SWITCH: after "Don't send them", the older failure is started again
- **What happens:** two overlapping tasks of one item fail, and the person is asked once. When they answer or dismiss, the record closes. On the next pass (15 seconds) the older failure is taken for a new one: it gets its own record, its own automatic retry and its own question.
- **Measured** (real ledger and engine, scripted clock, outside check and actions faked). The later task was cut after 8 of 12 sends; the older one was found clean:

| The person | Then, with nobody acting |
|---|---|
| "Don't send them", older is a task | It is resumed, and asks again |
| "Don't send them", older is a routine run | **The routine is run again from the start**, and asks again |
| "Don't send them", both were cut while sending | The same question again at once; nothing started |
| Own words ("No, leave it alone") | Out of time or stalled: resumed. Cause unknown: one more message to the lead. Asks again |
| Dismisses | The same as own words |
| "Try again", "Send the 4" | Nothing extra |
| "Drop it" | Nothing extra: the item is closed |
| Nobody asked: the later run is proven to have sent everything | The older task is resumed, and asks again |

- **How often:** once per older failure, not once in all. Three overlapping failures needed three dismissals.
- **How likely:** rare. It needs two overlapping failures (twice in a week here), then an answer that ends the matter.
- **How bad:** the box does what the person just refused. The new routine run doesn't know who already got the message.
- **Where:** `consider` in `src/server/work/recovery/ledger.mjs`. The comparison added by 6406dd3f reads the item's open record only.
- **What would pass:** a failure that ended no later than one the person closed, or one proven done, is never taken up again. A failure that ends later still is.

## What was checked in 6406dd3f

- **It doesn't hide a later failure.** One that ends later takes the record over, also at the same instant when its run was made later. A real failure one hour after a dismissal is retried and asked.
- **It doesn't stop a due retry.** Two failures: the retry comes 45 minutes after the second, once.
- **Quiet routine.** It notifies once, and the question adds nothing. A run recovery doesn't hold still notifies. If the record can't be read, it notifies.
- **Two messages in one ordering, equal end times:** accepted.
- **The other run fails only after the answer:** it is recovered as its own failure. Accepted: the person was not asked about that one.

## The change, tried on a scratch copy and not committed

I don't write the fix I sign off. This version passed; @dev may improve it:

```diff
@@ SQL
+  // the person, or proof that everything went out, closed the item's failure: does its last run end at or after this one?
+  closedOver: `SELECT 1 AS x FROM recovery c JOIN item_run a ON a.job_id=c.latest_job_id JOIN item_run b ON b.job_id=?
+    WHERE c.item_id=? AND c.settled_as IN ('answered','dismissed','already-done','nothing-left') AND (a.ended_at, a.rowid) >= (b.ended_at, b.rowid) LIMIT 1`,
@@ before consider
+  /** Recorded already, or closed together with a failure of the same item that ended no earlier. */
+  const seen = (r) => !!get(SQL.recorded, r.job_id) || (r.item_id != null && !!get(SQL.closedOver, r.job_id, r.item_id));
@@ consider: both `get(SQL.recorded, r.job_id)` checks become `seen(r)`
```

Only these four endings count, on purpose. If the later run is closed as "fixed" because its report arrived late, the older failure is still recovered (measured).

## Brief for @dev (XS)

- **Goal:** what the person closed stays closed.
- **Build:** the change above, in `ledger.mjs` only.
- **Tests**, in both orders of ending, each failing without the change where marked *:
  - * "Don't send them" with the older run clean: once as a task, once as a routine run. Nothing starts and no question comes in the next 6 hours.
  - * Own words, and a dismissal, with a stalled cause. * The later run proven all sent. * Three overlapping failures, one dismissal.
  - Must still work: a failure that ends after the dismissal; the later run closed by its late report; "Try again" and "Send the rest".
- **Do not touch:** the switch, the one-record-per-item rule, a run without an item.
- **Done when:** the recovery and routines tests pass, switch on and off.
- **On return:** @tech-lead for a short owner review, with the switch-on commit.

## The switch-on commit: corrected content

#2362 added `handoff-thread-1` after the recovery capability. "At the end of the list" now fails the order test. Exact content:

1. `src/server/work/recovery/flag.mjs`: `export const FAILURE_RECOVERY = true;`
2. `src/server/boxCapabilities.test.mjs`, `LATER_IDS`: `"failure-recovery-1"` **between** `"project-start-1"` and `"handoff-thread-1"`.
3. `docs/superpowers/specs/2026-10-28-ios-desktop-parity/00-master.md`: the row from the wording review, after `project-start-1`.

**4 failures or 1:** Dev is right, my "1" was wrong. With only the flag, 4 capability tests fail. With all three edits, 16 of 16 pass.

## Runs

| Run (this machine) | Result |
|---|---|
| Scratch copy: this branch + main c1f4c4d2 + the change above + the switch-on commit. Typecheck and lint | pass |
| The same, `npm test`, app part | 7,680 pass, 9 skipped, 0 fail |
| The same, server part | 16,182 pass, 7 skipped, 0 fail |
| Switch off, with the change: recovery and routines | 521 of 521 pass |

The scratch run used the installed packages (same lockfile), not a fresh `npm ci`. It is not a run of a commit on this branch, so the switch-on commit still needs its own.

## After the switch, when it happens

All read-only, on the box. The store is `~/.manta/requests/state.sqlite`; the four queries were run against the real table layout.

```
sqlite3 -readonly ~/.manta/requests/state.sqlite "<query>"

-- A. it is on: one row, within a minute of the restart
SELECT value, datetime(value/1000,'unixepoch') FROM work_meta WHERE key='recovery_engine_on_at';

-- B. what it is doing: no `failures` above 4
SELECT id, item_id, cause, state, step, settled_as, failures, latest_job_id FROM recovery
WHERE state<>'settled' OR first_failed_at >= (SELECT CAST(value AS INTEGER) FROM work_meta WHERE key='recovery_engine_on_at')
ORDER BY failures DESC;

-- C. an older failure taken up after a close: always zero rows
SELECT n.id, n.item_id, n.latest_job_id, c.latest_job_id AS closed_with FROM recovery n
JOIN recovery c ON c.item_id=n.item_id AND c.id<>n.id AND c.settled_as IN ('answered','dismissed','already-done','nothing-left')
JOIN item_run a ON a.job_id=c.latest_job_id JOIN item_run b ON b.job_id=n.latest_job_id
WHERE b.ended_at<=a.ended_at AND n.rowid>c.rowid
AND n.first_failed_at >= (SELECT CAST(value AS INTEGER) FROM work_meta WHERE key='recovery_engine_on_at');

-- D. the same question asked more than once: look at each row
SELECT group_key, state, COUNT(*) AS n FROM recovery_question GROUP BY group_key, state HAVING n>1;
```

- **Server log**, lines with `[recovery]`: the same record in "couldn't move … on" more than 3 times in a row, or any "couldn't record", needs a look.
- **How long:** A once; B, C and the log every 15 minutes for the first hour. An hour may hold no failure at all, so B, C and D once a day for 7 days. The last day also counts retries that succeeded (`settled_as='fixed'`) against questions asked.
- **Switch off again if:** B shows more than 4, C shows a row, or a project chat gets two "nothing left to try" messages for the same run.
