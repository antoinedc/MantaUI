# Owner review, round 2: the conversation archive's mover after the four changes (#93 PR 2, #907 part B)

```
VERDICT: SIGN OFF, on condition that the lead's two measurements hold
COMMIT: a6715fb8 (f1a98988 + merge of main af91a6a1 + e4abcaa2 + a6715fb8)
UNVERIFIED: the two measurements (the lead has them); @dev's full check and its run on a real throwaway OpenCode (not repeated)
NEXT: lead checks the numbers, merges, then the live check below
```

Blocking findings: none. Round 1's four are fixed.

## The four changes
| # | Asked | Verdict | Evidence |
|---|---|---|---|
| 1 | Project chats read from the right place | Met | I put the old call back: the new test fails with "projectChats: ... is not a function". It runs `index.mjs`'s own block against the real topics engine. The other facts are stand-ins there; I checked that each function they name exists after the merge |
| 2 | Large trees 02:00 to 05:00 only, over 500 messages, 20 a night, only moved ones counted | Met | `historyMover.mjs:118-125, 212-214`. Tests: stays by day with nothing running, 01:59 and 05:00 refused, 500 is not large, a tree that changed isn't counted. The "is anything running" question is gone from the code, the wiring and the end-to-end script. Running conversations stay protected |
| 3 | 120 s for the size check | Met | `:139`. It runs before any request is held back. The re-check that holds requests keeps the short limit |
| 4 | `manta history` stops past 1 GB unpacked before a row | Met | Only this command passes the counter; Manta's own reads are unchanged. I ran 9 query shapes (join, grouping, sub-query, sorting): split by `time_created`, each unpacks only its slice, at most twice |

## Data safety
The copy, the byte-for-byte comparison, the second check with requests held, the comparison before each delete and the order of deletes are unchanged since f1a98988. No new path deletes anything.

## The merges with main
- Main went into the branch with no conflict. Its new history reads use the shared reader, so they see archived conversations.
- Main has since moved by three commits (to 9792dab1). They merge without conflict; the archive's test files pass on the result.

## Deviations: all three acceptable
1. **A large tree started before 05:00 is finished.** Stopping halfway would leave a tree split for a day. With the 2 s pause, a tree of 100 conversations ends a few minutes late.
2. **A tree stopped partway doesn't count.** As asked. A pass tries each tree once and passes are 5 minutes apart, so retries stay bounded.
3. **A matching message counts twice.** It really is unpacked twice, so the count is honest about the work. The effect is an earlier stop, never a wrong answer.

## Not blocking, no work asked
1. **"Night" is the box's clock.** On a server set to UTC, 02:00 is the evening before for a user on the US west coast, who could see up to 20 pauses then (1.4 s typical, 14.9 s the longest measured). The history-file rebuild has the same convention. Change both together if a user reports it.
2. **"The latest N messages with their text" over the whole history also stops at 1 GB:** sorting unpacks everything first. The sentence gives the right remedy. Before, the same query could use up the memory.

## Tests I ran
Mover, wiring, history command, request seam and archive file: 121 pass on a6715fb8, and again merged with main 9792dab1. No heavy run, no measurement.

## Before and after release (the lead)
- **Before this box gets it:** 14 GB free (16 GB is better), from round 1.
- **Day 1:** "moved" lines, no "pass skipped: couldn't read"; no `slow-probe` line within 5 s of a move by day; free disk above 6 GB.
- **First night:** "moved" lines for conversations over 500 messages between 02:00 and 05:00 box time, at most 20, none by day.
- The 30-day check of the 24 Dec brief stands.
