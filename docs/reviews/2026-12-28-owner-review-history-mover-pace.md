# Owner review: pace of the conversation archive's mover (#93 PR 2), 2026-12-28

```
VERDICT: CHANGES (may not merge)
COMMIT: f1a98988   EVIDENCE: docs/reviews/2026-12-28-history-mover-pace/ (scripts, results/)
UNVERIFIED: the four changes below; a real history (synthetic data only); this box's own write speed
NEXT: the @dev brief in section 6, then back to @tech-lead
```

## 1. Why not

1. **As built, the mover moves nothing, on any box.** The real server looks for the project chats in the wrong place (`src/server/index.mjs:7168`:
   `topicsEngine.live.threads` doesn't exist, the list is on `topicsEngine.live.live`). Every pass ends with "pass skipped: couldn't read what may move".
   It fails safe: no data at risk. The tests use a stand-in for that fact, so none sees it. **Everything below was measured with that one call corrected on the test machines only.**
2. **It freezes all chats for seconds by day.** A tree with a conversation over 1,000 messages may go whenever nothing runs at that moment, and that is asked once per tree.
   Longest delete 14.9 s. Work that started while a tree of 41 was under way did not stop it, and waited up to 2.4 s.
3. **The 2 s rule is broken once outside the large ones.** An 898-message conversation took 3.8 s, by day, with chats running (1 of 2,743 deletes).
4. **One analysis query can use up a box's memory once the archive exists.** `manta history` with one search over everything reached 9.2 GB and crashed;
   on a machine with less free memory the system killed it. Node keeps every unpacked message until the query step ends. Manta's own reads go in small steps and are fine (0.26 GB).

Item 2 follows my own 24 Dec brief ("when nothing runs, or 02:00 to 05:00"). The measurement shows the first half was wrong.

## 2. Pace (1,000 disk reads a second, real mover, real OpenCode 2.6.7, 8 chats running, daytime)

Two runs, 155 minutes, 2,743 deletes, 31 passes.

| Messages in the conversation | Deletes | Typical | 95% under | Longest |
|---|---|---|---|---|
| under 100 | 2,533 | 9 ms | 52 to 59 ms | 1.4 s |
| 100 to 499 | 179 | 47 to 53 ms | 0.3 to 0.4 s | 1.1 s |
| 500 to 1,000 | 31 | 0.5 to 0.6 s | | 3.8 s |
| over 1,000 (separate run, 23) | 23 | 1.4 s | 6.4 s | 14.9 s |

Over 1 s: 7 of 2,743. Over 2 s: 1. In the separate large-tree run, 5 small conversations inside those trees also took 2.2 to 6.7 s; a repeat of four such trees had none over 2 s.

**How long answers are held up**

| | Typical | 95% under | Longest | Chat step, typical / 95% |
|---|---|---|---|---|
| Mover idle, 50 min | 1.0 ms | 12 ms | 0.9 s | 102 / 170 ms |
| Mover at work, 85 min | 1.1 ms | 25 ms | 4.9 s | 132 / 333 ms |
| Mover at work, 70 min | 1.0 ms | 17 ms | 12.1 s | 121 / 277 ms |

The 12.1 s wait began between two passes, the 4.9 s one 12 s after a pass had ended. Neither was during a delete. The machines also stalled for up to 4.3 s before the mover's first pass. I don't blame the mover for them, but the
50-minute control had none after its first minutes, so it isn't ruled out. The live check in section 6 covers it.

- **Passes that end early:** 7 of 31 (a delete over 1 s). One pass is 100 conversations in about 3 min 40 s.
- **Backlog:** about 1,040 to 1,080 an hour. 17,614 conversations in ordinary trees: **about 17 hours**. 34 large trees at five a night: 7 nights.
- **Why deletes are slow:** OpenCode mostly waits for disk reads. Reading a conversation's index entries ahead as well did not help (same trees, with and without: 3.3 s and 3.3 s at worst), so there is no cheap speed-up. The time of day is the lever.
- **Very large trees:** the size check before a move timed out three times (25 s limit), then passed on a retry.

## 3. Whole backlog, no disk cap, no pauses

19,162 conversations moved in 52 min. 0 missing. One was in both files because I stopped the server in the middle of its copy; the next pass settles that.
Three more than expected moved because they reached 14 days during the run.

## 4. Search

| | Before | After |
|---|---|---|
| Everything (1.16 million messages), nothing cached | 128 s | 115 s, read in small steps. As one query: crash (item 4) |
| The app's chat search, 40 conversations | 8.1 s, cut off at its 8 s limit | 8.2 s, cut off at its 8 s limit |

## 5. Free disk

- **Measured:** 6.45 GB of free disk used at the peak for a 15.13 GB history (archive 5.85 GB, its journal 0.48 GB, the rest around them). The history file does not shrink; 10 GB inside it becomes reusable.
- **Scaled:** 17 GB history: **7.2 GB**. This box's file is 18.2 GB today: **about 7.8 GB**. (Synthetic text packs 1.86 times, the real one 2.1, so this errs high.)
- **This box needs 14 GB free before it gets the mover:** 7.8 GB, plus the 6 GB below which the other service pauses. At 10:31 it had 15 GB free. With only 6 GB free the mover would have taken it down to 2 GB and stopped.
- **16 GB is better:** the one-time shrink then has the room it needs (about 7.7 GB free after the move) and can hand back about 12 GB by itself, on a night when nothing runs.
- Any other box: free disk of about 43% of the history file, plus 2 GB. With less, the mover stops safely at 2 GB free and the box stays that full.

## 6. Brief for @dev

- **To:** @dev. **Goal:** the mover really runs, never freezes chats by day, and a history query can't exhaust a box's memory.
- **Read first:** this report; `src/server/historyMover.mjs`, `index.mjs:7160-7185`, `historyCli.mjs`, `historyArchiveFile.mjs` (`attachArchive`); `historyShrinkWiring.test.mjs` (pattern).
- **Base:** branch of f1a98988. **Settled:** 14 days, protections, 2 s pause, 100 per pass, order, everything about copy and compare.
- **Build:**
  1. Read the project chats from the store that has them (`topicsEngine.live.live.threads()`). Add a test that builds the protection facts the way `index.mjs` does, with the real topics engine, and reads every one. It must fail on f1a98988.
  2. Large trees go **only from 02:00 to 05:00**, never by day, also when nothing runs. "Large" starts **above 500** messages, and **20 a night** (140 trees here: 7 nights). Remove the "is anything running" question and its wiring. Count a tree only when it was really moved.
  3. Give the size check before a move the long limit the candidate read has.
  4. `manta history`: stop a query that unpacks more than 1 GB of archived text before returning a row, with one clear sentence that says to split it by `time_created`. Reset the count at every row. Only this command; Manta's own reads keep no limit.
- **Out of bounds:** faster deletes, index read-ahead, any setting or screen, the accepted rare cases.
- **Done when:** a test for each point; by day a large tree stays with nothing running; related tests while iterating, then the full check once. On Freestyle, `pace.mjs` with `MODE=pace` for 30 minutes and **no** "corrected on the VM" line in its output, no delete over 2 s; and `MODE=search`, where the "all" query ends with the sentence and stays under 3 GB.
- **Report:** branch, commit, results per point, deviations.
- **On return:** send the branch to @tech-lead for owner review. No repeat of the whole-backlog run is needed.
- **Live check after release (the lead):** day 1: "moved" lines appear, no "pass skipped: couldn't read"; no `slow-probe` line within 5 s of a move by day; free disk stays above 6 GB. The 30-day check of the 24 Dec brief stands.

## 7. How it was measured, and its limits

- 26,642 conversations, 1,161,694 messages, 15.1 GB: real tree shapes, counts, sizes and ages, no real content. Same data as 24 Dec.
- **Changed from 24 Dec:** message ids begin with the time, as OpenCode's do (they were random). Text packs about 2 times (it was 1.3).
- **Disk cap:** 1,000 reads a second for OpenCode and for Manta separately. On this box four readers at once each still see 1.2 ms a read, so the limit is per reader. Writes were not capped.
- Daytime runs let a random 13% of the ordinary trees move, so all sizes and ages are represented.
- Changed on the test machines only: the wrong lookup (all runs); a shorter wait between passes (large trees); no pauses (whole backlog).
- Not tested: power cuts and double failures (out of scope), and chats without a tmux window (known and accepted).
