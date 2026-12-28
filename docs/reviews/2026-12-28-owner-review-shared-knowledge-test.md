# Owner review: the two-week shared-knowledge test (PR #2507, brief 3)

```
VERDICT: SIGN OFF for merge. Two changes to the report plan before the test is started (findings 1 and 2); no code change needed.
COMMIT: f5bf8533 (also tested merged with main 595dd76b, which includes #2508)
RAN: 647 related tests pass on the branch; notes test, engine, briefing and search pass on the merge; two probes of mine pass
UNVERIFIED: full suite, typecheck and build (CI on #2507); a real sandbox task in the group without notes (live check below)
NEXT: lead merges when CI is green, amends the spec's report plan, then the live check
```

Blocking the merge: none.

## Findings

1. **Blocking the start, not the merge: OpenAI work is recorded at $0.** See point 4. The cost query silently drops units that ran only on OpenAI and undercounts mixed ones.
   *Would pass:* the spec's query 1 also returns `MAX(COALESCE(tokens,0)>0 AND COALESCE(usd,0)=0) AS unpriced`; the cost number leaves out units with `unpriced=1`, and the report gives their count per group. Written before the start, so it isn't chosen after seeing data.
2. **Blocking the start, not the merge: the report date probably comes before the corrections are ready.** The report is due 17 days after the start (17 Jan). The weekly corrections pass last ran on 27 Dec; its last gaps were 7, 14, 9 and 10 days, so a pass after the 14 Jan end can easily come after 17 Jan. The routine would then report cost only and switch itself off.
   *Would pass:* the routine runs daily from 17 Jan and reports once a corrections pass has run more than 24 hours after the end, or on 24 Jan at the latest with what it has.
3. **Note: a sandbox follow-up's row has no test.** I removed that line and all 588 tests still passed. The behaviour is right: my probe shows the row there before the machine is asked, the same group, and each round's cost on its own row, late usage included. *Would pass:* that probe as a test, with the next change here.
4. **Note: work by the box's own local worker is labelled "sandbox".** 2 of the last 94 tasks. It only affects the supporting split by place. *Would pass:* use the shared `offBox` check (`src/shared/jobPlace.mjs`) in `placeOf`. Not worth a round.

## The points asked

| # | Answer |
|---|---|
| 1. No file, failures | Holds. With no file nothing is assigned or withheld. What remains is one harmless update of an empty table when a task ends. Every function swallows its own errors; a broken database gives notes as usual and the launch goes on. |
| 2. Same group, row first | Holds. The group is computed from the test and the unit, so a restart can't change it. All three places that create a box session, and both that ask a machine, write the row first. Removing the first-launch or box follow-up line breaks tests. |
| 3. No notes by any route | Holds. Starting notes, search and page reading, box and sandbox, after compaction, and for a task's subagents. Standing rules still arrive. Rules added outside Manta and unconfirmed are withheld: they are labelled reference notes, not standing rules. |
| 4. Cost | See below. |
| 5. "Began before the test" | Works. My probe ran the exact lookup against the real tracker code: an item with an earlier run stays out, new and untouched older items get in, later tasks on the same item share its group. On this box the item ids of the current task records match the table. |
| 6. Background commands | No distortion. 0 of the 94 current task records are commands, and at most 3 ended tasks since 25 Dec were outside the tracker's runs. Each is its own unit with a random group. |
| 7. Resumed tasks | Doesn't matter. 0 of 94 current records are resumes, and no correction was ever recorded inside a task's session: 1 of 1,927 user messages in 14 days was written in one. Corrections come from the asking chat, which a resume doesn't change. |
| 8. Queries and ending | The four queries run and give the right answers on the made-up store, apart from finding 1. After the end date the file is ignored; rounds still running get their end recorded. |

**#2508:** no conflict, in text or behaviour. Search now waits only for the opening step, and the group lookup waits for that same step.

## Point 4 in detail: is the cost figure usable?
**Yes for Claude, on the box and in sandboxes, subscription included. No for OpenAI.** Both places add up the cost OpenCode reports for each model step.

| Check (read-only, this box) | Result |
|---|---|
| Claude in sandboxes, 37,683 steps | Exactly list price on every step |
| Claude on the box, sampled steps | Exactly list price on every step |
| OpenAI in sandboxes, 739 steps | $0 on every step; list price would be about $28 |
| OpenAI on the box, 14 days | $0 on nearly every task |
| Sandbox task record against the machine's own rows | 49 of 50 equal |
| Box task record against its session | About 10% low overall, 10 to 30% of tasks short on most days. Some of the gap is work after the task ended; I did not trace the rest |

- **Bias:** none expected. The group is random, so OpenAI use and the box shortfall fall on both sides alike. The harm is lost units and extra noise.
- **Size:** I ran the test's cost sum on 1,237 real units from the last 5 days, split at random with no real difference. 146 (12%) had a $0 round; 118 of them were $0 in total.
- **After leaving those out:** 1,089 units in 5 days, about 3,000 in two weeks, against a minimum of 1,000. The two random halves differ by 2.5% (range -15% to +12%), as they should. Smallest detectable difference in two weeks: about 11%, as the spec planned.
- **Not chosen:** pricing OpenAI steps ourselves. The task record keeps only a token total, not the split a price needs, and changing it would also change the dollars shown on task cards.

## For whoever reads the result
In the last 14 days about 99 of 2,576 units (4%) would have counted as corrected, from only 44 messages; one message counted for 19 units. So the corrections number is weaker than its interval suggests, and cost will decide.

## Live check
**After merge and update, before the start:** no test file, `notes_trial` empty, one box task and one sandbox task still receive notes and can search.
**Within an hour of the start:**
- rows appear in both groups, and query 4 is empty;
- one sandbox task without notes shows the standing rules only and gets the "isn't available" answer;
- one finished Claude task from each place has a cost above zero.
