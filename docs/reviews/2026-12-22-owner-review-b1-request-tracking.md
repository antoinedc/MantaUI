# Owner review: B1, request tracking stops redoing finished work (PR #2122)

```
VERDICT: SIGN OFF (MERGE)
COMMIT: 6e9159459 (6d3383a45 + 19f6bafe7), against 641a70b2d
CORPUS: copy of the live store, base and branch side by side; 211 related tests on Freestyle (Node 26)
UNVERIFIED: the hourly freeze gain, until the live check after release
NEXT: lead merges, then the live check of the fix note §6, B1 rows
```

Brief met in full: both commits, all five tests, nothing out of bounds touched. No blocking finding.

## Measured again by the reviewer
| Copy of the live store | base | branch |
|---|---|---|
| one event, worst chat | 2,591 ms, 14,730 statements | 72 ms, 704 statements |
| one event, all 115 chats | 22.2 s | 1.25 s |
| open launch records, per pass | 345 ms | 76 ms |
| never-started launches, per lead turn | 311 ms | 5 ms |

Same answers on both: request list of 123 conversations, 4 open launch records, 35 settled launches.

## The four questions
1. **Does every write move the revision? Yes.** Every write to what the list reads goes through the store's one transaction helper, which moves the revision in the same commit.
   Checked at run time: a watcher on every commit of the 211 tests saw about 900 changes to those tables, none without a revision move (`b1-review-revision-watch.mjs`).
   Two kinds of write skip the revision on purpose (the tracker's, pending scopes). Neither touches what the list reads.
2. **Writes from another connection mid-pass: seen.** The revision is read before the list, so a write in between can only cause one extra rebuild.
   551 random writes from a second connection during 480 attributions: 870 reuses, 0 stale (`b1-review-race.mjs`). Same process; SQLite gives a second process the same guarantee.
3. **Reply states: same selection.** All 3,168 stored records are valid JSON whose reply is absent or an object, and base and branch pick the same ones.
   A malformed row stops the repair pass, as before. A reply of `false`, `0` or `""` would now be skipped; none is stored and no launch path was found that returns one.
4. **Never started without a refusal row: yes, 718 of 783, and none is lost.** All 718 carry a reply, none of them "couldn't confirm". The old code required the refusal row too, so the result is the same.

Nine deliberate breakages of the new code each turned a test red.

## Notes (not blocking)
1. **The launch-record read is cheaper, not constant.** It still scans every record: 76 ms for 3,168, so about 0.75 s a minute at ten times that (linear estimate). The area log said the cost no longer grows; corrected.
   What would pass: an index on open launches, or an equivalent, before about 15,000 records.
2. **Older gap, not from this branch (code reading).** Settling a lost launch takes two separate writes. A crash between them leaves it never started with no refusal row, and the lead is never told.
   What would pass: both writes in one transaction, or the repair pass completing the missing row.
