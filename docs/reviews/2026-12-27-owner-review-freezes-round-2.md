# Owner review: three database look-ups no longer read the whole history (2026-12-27)

```
VERDICT: SIGN OFF
COMMIT: 5ab7fe7b7b (on main e123bc9d17, still the tip of main; merges clean)
CORPUS: both tracker queries, main against branch, on the live store (read-only) + a synthetic store of the live size
UNVERIFIED: the freeze rate after release; the index effect and build time on the live store itself
CHANGES: none
NEXT: lead merges, updates the box, then the live check below
```
Design: `2026-12-27-fix-design-freezes-round-2.md`, section 8.

## Blocking findings
None.

## What was checked

| Question | Result |
|---|---|
| Conforms to section 8 | Yes, all three commits and all five groups of tests. Nothing out of bounds was touched. One deviation, accepted below |
| Same rows, same order (tracker) | Yes. The branch's own statements against main's on the live store. As written both give 0 rows today; with the filters loosened they give 9, 293, 3, 55 and 100 rows, identical and in the same order |
| Same answer (launch, title) | The query is unchanged, only its route. A different route could pick another row only on a tie between two requests of one session: none of the 388 live sessions with several rounds has two requests |
| Reports from first and follow-up rounds | Right record. Old and new way compared on 4,000 synthetic sessions, 472 of them with several rounds: 0 differences. Live: no session has two records for the same attempt, so the pick can't be ambiguous |
| An existing install converges by itself | Yes. A store without the indexes gets both on first open by the real code. A second open takes under 0.1 s and changes nothing |
| First start and the 120 s watcher | About 5 to 7 s in total, far below 120 s (next section) |
| Cost on the live store | Each tracker query 18.6 and 17.6 MB → 1.9 MB |
| User-facing change | None. Only the server's own log line gains a part |
| Private data in the diff | None. The added text and commit messages were searched for this box's project, session and container names, session ids, addresses, tokens and home paths |

**Tests.** Related files run on the branch: request delivery 64/64, request store 41/41, continuation 23/23, request facts 5/5, profile line 15/15, profiler 9/9, hang watcher 11/11, tracker engine 316/317, tracker plans 8/8 on the second run.
- The tracker engine failure comes from my borrowed, older packages (it checks the wording of a validation library), not from the branch.
- The first run of tracker plans missed an older time limit on a busy box (load 15).
- The new tests catch the mistakes they are for. I removed the `+`, changed the order, dropped the job index and dropped the attempt check in turn: each made a test fail.

## The deviation: the report index is built when the delivery records are first opened
**Accepted; it is what the brief asked for** ("beside `request_delivery_open`", which is built there). That happens on the first tracked action or at the latest about a minute after start, in the check that repairs launches.
- **Time, synthetic store of the live size, file dropped from memory, 4 runs:** 2.5-2.9 s for the first index, 3.0-4.0 s for the second.
- **Time to read the same data on the live store:** 3.0 s and 1.8 s, at load 15-19.
- So it is two pauses of a few seconds, once per box. The watcher starts when the server begins to listen; even if both pauses fall after that, they use about 6% of its limit.
- A report arriving before the index exists builds it first, then answers.

## Non-blocking
1. **Expect one or two freeze lines right after the first start.** They are the index builds. Leave the first 10 minutes out of the count.
2. **My own first-sample script would have counted report freezes as "other"**, because the read now has a new name. Fixed on this branch, with a line for the new report look-up in the cost script. No server code changed.

Did the result refute the design? No. The live gain for the launch and report look-ups is still inferred (synthetic: 2 and 15 pages); step 2 below settles it.

## Live check after the merge and the box update
Run from the live install's folder. Read-only, no restart needed beyond the update itself.

1. **Five minutes after the start, both indexes exist:**
   `timeout 20 sqlite3 "file:$HOME/.manta/requests/state.sqlite?mode=ro" "SELECT name FROM sqlite_master WHERE name IN ('operation_child','request_delivery_job_child')"`
   **Pass:** two names. One missing: wait for the next tracked launch or report, then look again. Still missing: the look-up works but stays slow; send it back.
2. **The look-ups are cheap:** `timeout 60 node docs/reviews/evidence/freezes-2026-12-27/query-cost.mjs`
   **Pass:** "launch look-up" under 50 pages (today 7,217) and names `operation_child`; "report look-up new" under 50 (today 4,361) and names `request_delivery_job_child`; "settle new" and "stranded new" under 1,000 (today's old ones: 4,543 and 4,304);
   every `SAME` line says `true`. "settle old", "stranded old" and "report look-up" stay high: they are the old queries, kept for comparison.
3. **The server started cleanly:** the journal since the start has no `[hang-watch] main thread silent` line and no `[requests] reconnect failed` line. One task launched from a chat starts, and its report is recorded.
4. **The log line has its new part:** the next `[cpu-profile] main thread frozen` line contains `stopped in:`.
5. **After 2 hours (first look) and after 12 hours (verdict),** leaving out the first 10 minutes:
   `journalctl -o short-iso-precise --since '<start + 10 min>' | grep cpu-profile > <scratch file>`, then
   `timeout 60 node docs/reviews/evidence/freezes-2026-12-27/first-sample.mjs <scratch file> <start + 10 min, as 2026-12-27T15:10>`. Read the journal the same way routine 221ca2bd does.
   **Pass at 12 hours:** A + B + C under 1 freeze an hour; all freezes under 5 an hour; seconds stopped per hour (frozen + start, all rows added) under 15.
   **Baseline, last 1.9 h on main:** 39 an hour (A 20.0, B 15.1, C 3.8, other 1.1), 182 s stopped per hour. The box was busier than over the day (15 an hour, 65 s).
   With almost no freezes the script has too few lines to work out a rate, or none at all: count the lines by hand.
6. **On a fail:** name the largest group. Compare free memory and load in `~/.manta/stall-recorder` with 27 Dec before blaming the fix.

Put the wording of section 9 of the design into routine 221ca2bd at the merge, so the 12-hour verdict doesn't depend on anyone remembering it.

**Going back:** an older version runs on a store that has the two indexes; nothing has to be undone.
