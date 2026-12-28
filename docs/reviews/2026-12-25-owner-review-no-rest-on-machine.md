# Owner review: no "Send the rest" for a run cut off on another machine, #565

```
VERDICT (merge, recovery off): SIGN OFF, both commits in one PR
VERDICT (switch-on): CHANGES, one: finding 1 (one sentence in a message)
COMMIT: a29cfedc (on d9262a4f, on main 5eed5d3f)   CORPUS: N/A (no reader or matcher changed)
UNVERIFIED: how a real lead acts on the message; a real continue of a cut-off routine run; Dev's full-suite totals (CI runs it)
NEXT: lead merges; the brief below to @dev
```

d9262a4f is the commit signed off as 04e6ef9b: same patch, and the two product files are identical.
f568f7d6 was not in reach here, so a29cfedc was reviewed as it is, not compared with it.

## Finding

**1. Blocks the switch-on, not the merge: the message to the lead doesn't say what to do when it can't tell who already got one.**
- **The message today (probe):** "They answered: “Send the 4”. Known to have already gone out, don't repeat it: 6 sent. 6 of 10 are confirmed; the others may have gone out too. Before any fresh start, continue the same task, or check its record (run job_1) … Carry out their answer."
- **The path:** a run sends with one script on another machine and is cut off after 6. The user types "Send the 4", now the only way to ask. The lead continues the same task, as told. That round can land in a new conversation.
- **What that conversation knows (probe of the real summary code):** `[bash] python send.py list.csv → completed`. The names the script printed are dropped. "6 sent" doesn't name anyone either. Nothing tells the agent to stop, so it can repeat some of the 6. The user accepted a repeat of the 4 only.
- **Also possible for a box run:** a continue sent by the lead may move to a machine. The box's own continue can't.
- **Limits:** it needs machines switched on. If each send is its own call, the names do survive in the summary. I have not seen a real model repeat one.
- **Why it blocks:** we removed the button because of this, and typing is the way left. A repeated message can't be taken back, and the fix is one sentence.
- **What would pass:** the brief below.

## Answers

**1. The condition is right in every case.** Probed for a task and a routine:

| Where the run was | Offered | Pressing or typing "Send the 4" |
|---|---|---|
| This box | both options | one continue, no routine run |
| The box's own worker | both options | one continue, no routine run |
| Another machine, first or later round | only "Don't send them" | one message to the lead, nothing started |
| Record of the run missing | only "Don't send them" | (nothing to continue) |

A run a machine turned down, or one that moved back to the box, has no machine on its record. It counts as a box run, which is right: its session is here. Without the condition exactly the two new machine tests fail.

**2. Dev's doubt is right.** Finding 1.

**3. Before the switch-on:** your three, plus the sentence of finding 1.
1. The brief below, merged.
2. The real continue of a cut-off routine run, after #2357 is on this box. The run must be stopped after line 6, before it finishes. Pass: lines 1 to 10 once each (order doesn't matter), same session, still one routine run, the result arrives in the chat.
3. The look at the new wording on rendered screens.
4. The switch-on commit, unchanged from `2026-12-25-owner-review-recovery-wording.md`. Its two lists still end with `project-start-1`. Then the full suite once, 0 failures.

## Brief for @dev: the lead asks when it can't tell what went out (box only)

- **Goal:** a typed answer never leads to a repeat of something that went out without the user being asked.
- **Read first:** this review; `carryOut` and `beforeStartingAgain` in `recovery/engine.mjs`.
- **Build:** in the message for a typed answer, when any run of the task has a finding other than "none", replace "Carry out their answer." with:

  > Carry out their answer, but never repeat what did go out. First find in the run's record exactly what was done and for whom. If you can't tell, repeat nothing and ask the user, unless their answer accepts repeats. Say the same to whoever does the work.

  Otherwise the message stays as it is.
- **Out of bounds:** new options or screens, `delegate.mjs`, the summary code, the switch.
- **Done when:** a machine run, 6 of 10, "Send the 4" typed: the message holds those sentences. Nothing went out, or not checked: it doesn't. Recovery tests pass with the switch off; on, only the 4 capability-list tests fail.
- **On return:** the lead compares the sentence with this text and merges. Another owner review is needed only if more than this message changed.

I tried this wording locally (not committed): all recovery engine tests pass.

## What ran (this machine)

| Run | Result |
|---|---|
| Recovery, capability and machine-task tests, switch off | 374 of 374 pass |
| Recovery and capability tests, switch on (not committed) | 258 pass, 4 fail: only the capability list |
| Typecheck and lint | pass |
| Recovery engine tests without the new condition | 124 pass, 2 fail: the two machine tests |
| 12 owner probes | as above; `evidence/2026-12-25-no-rest-on-machine-probes.txt` |

## Minor

- The new index test covers the one changed query. It uses the item's index for all three reads, with no scan.
