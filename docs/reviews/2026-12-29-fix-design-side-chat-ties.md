# Fix design: one wrongly filed message pulls every later task onto a line (#1059, 2026-12-29)

Reviewed: main `c08cab4a`, `src/server/asks`. Choice: **a task started by a task's result takes that task's line only when it is recognisably the same work** (same tracker item, or its brief names the earlier task's branch, commit or id). Otherwise no line.

## Problem and root cause
- `ties.mjs` `byReply` gives a new task the line of the task whose result started the reply. "This result was being answered" is treated as "this is about the same thing". In a main chat it often isn't: Manta reads a result, then starts the next job on the list.
- That tie then counts as fact for the next result, so one mistake never stops. **CONFIRMED** on the real code with invented data: one filed message and 35 results put 36 tasks on one line (1 `message`, 35 `result`).
- **A second way it spreads, CONFIRMED the same way:** a tracker item filed in such a reply takes the line too (`how: result`), and any later task on that item inherits it at launch (`engine.mjs`, rule `item`). Fixing tasks only would leave this open.
- It sustains itself: a line stays open while it looks busy, and only an ended line refuses new tasks.
- Trigger, not cause: the reader filed a general remark on a line. That will happen again; it must cost at most the tasks that message set off.
- Rivals: continued rounds (`continues`) and launches from a task's own conversation (`launcher`) also inherit, but only within the same work. Which of these made up the 36 on 28 December is **not checked**: this task had no access to the box's data. `count.mjs` below shows it.

## The same mistake elsewhere
The mistake: a line that was inferred is used as proof for the next inference. Searched `src/server` for readers of `metadata.manta.jobId` (1) and for every rule that reads a line from another record's link (`linked(`, `ofRuns(`, `tiedTo(`): 8 places.

| Place | Verdict | Why |
|---|---|---|
| `ties.mjs` `byReply`, tasks | Same fault, fix here | |
| `ties.mjs` `byReply`, items | Same fault, fix here | Passed on by the `item` rule |
| `ties.mjs` `byReply`, cards, deliveries, merges | Leave | They start no task by themselves, so a mistake stays one record |
| `engine.mjs` `cardAnswer` | Leave | Can carry a line, but each step needs an answer from the user |
| `engine.mjs` `continues`, `launcher` | Right | Same work by construction |
| `engine.mjs` `item` | Right once items are fixed | Same item, same work |
| `ties.mjs` `byMergedWork` | Right | By commit or branch; nothing follows from it |
| `topics/floor.mjs` | Right | A turn started by a program gives no topic |

## What the bug already saved
The wrong rows in `ask_link` stay: a tie is never changed. **No repair.** The right line of each isn't known, and guessing repeats the fault. Once the fix runs, no new unrelated task joins and the line stops looking busy when the running ones end. If that line is still open, Manta finishes it the normal way; the wrong tasks' unmerged commits can otherwise keep the box from closing it by itself.

## Options
| Option | Failing case and neighbours | Cost | Verdict |
|---|---|---|---|
| A. No ties by result at all | Stops the spread. But a review, or a build after a design, leaves its line: the line shows nothing running, the box asks Manta to pick it up, and after two tries shows "Needs you" for work in progress. A build after a design is then merged with no line | Smallest | No: swaps a false "busy" for a false "stuck" |
| B. Carry at most one step | Still ties the first unrelated task, and drops the third real step (build, review, fix) | Small | No: arbitrary |
| **C. Carry only for the same work** | Unrelated next job: no line. Review, fix or build that names the branch: keeps it, at any length | One stored field, one record read, no model call | **Yes** |
| D. Ask a model, or let Manta name the line at launch | Could be right more often | A call per task, or a change to the launch rule and its frozen texts | No, unless the count shows C keeps too little |

No outside tool fits: these are the box's own records.

## Build brief for @dev
**Goal:** a wrongly filed message reaches only the tasks it set off. The change only removes ties; it never makes one that isn't made today.

**Build**
1. `ties.mjs`, when no user message's line backs the tie (`how` would be `result`):
   - **Task:** after today's checks pass (every starting result has a line, exactly one line in all), at least one task already on that line must be the same work (changed in review: comparing with the starting task alone lost the fix after a review that left no commit). Same work, any of:
     - same `item_run.item_id`;
     - the new task was started from the earlier one's branch (`branchedFrom.source` is `explicit` and its `ref` is that branch, with or without the remote's name);
     - the brief contains the earlier task's branch as a whole word (not next to a letter, digit, `_` or `-`; a branch that is one plain word such as `review` doesn't count);
     - the brief contains a 7 to 40 character hex word that starts its `code_version`;
     - the brief contains its job id or session id.
   - **Item:** only the line of the tasks on that item (`item_run.item_id`, index `item_run_item`), exactly one, else none. An item the box filed for a task thus follows its task; a finding filed after a result takes no line.
   - **Card, delivery, merge:** unchanged.
   - Order: tasks, items, then the rest; merges last as now.
2. **The brief is what Manta wrote, never the stored prompt.** The box adds recent chat to an agent's prompt, and that can name the last task's branch, so reading `prompt` would bring the bug back. Keep `taskBrief` on the job record (`askedFieldsOf`) when it differs from `prompt`, and read `taskBrief ?? prompt`. A continued round must not inherit the old one (drop it where `continueJobRecord` drops `askRef`). Leave it out of `toWireRecord`.
3. `wiring.mjs`: give `createTies` the existing `runs()`. Read it before the transaction, only when a loose task was started by a result. Record gone: only the same-item test applies.
4. Update `asks/README.md` and the comment on `byReply`; in the spec `2026-12-28-lines-sort-themselves.md`, §2.1 rule 2 and acceptance test 2.

**Out of bounds:** the reader, ties by message, `continues`, `launcher`, the launch refusal, tool texts, any model call, any control or setting, changing existing rows, item numbers (`#123`) as proof (briefs often cite others for context).

**Acceptance (tests, invented data)**
1. One filed message, then a chain of results whose briefs name nothing: only the message's task is tied.
2. Build, review naming its branch, fix naming its commit: all three on the line.
3. Independent case: an item filed after a result, then a task on that item: neither is tied. An item the box filed for a tied task is tied.
4. The stored prompt's added chat names the earlier branch, the brief doesn't: not tied.
5. Two starting results on two lines: none, whatever the brief names.
6. Branch `gift-cards` isn't matched by `gift-cards-2`; branch `review` isn't matched by the word.
7. A continued round doesn't carry the first round's brief.
8. Existing `ties.test.mjs` cases pass; only those that launch from a bare result change, by naming the earlier branch.

**Size:** S to M, one pull request. While working run only the related test files; typecheck and full suite once at the end, on a Freestyle VM.

**On return:** send the branch to @tech-lead for owner review, with the count's output.

## The count, run by the lead on the box (read-only)
`node docs/reviews/evidence/side-chat-ties-2026-12-29/count.mjs --since 2026-12-28T00:00:00Z`

It can run alongside the build. It shows how many ties came by result, and how many would stay and why. Pass: the line of 28 December drops to about the two tasks its message set off, plus their real follow-ups. For real follow-ups on correct lines, read the ones that go: if more than half are lost, come back to option D before switching anything else. Tested here only on a small invented store.

## Live check after the update
In a project with side chats, let Manta start an unrelated task from a line's task result: it shows on no line. Then a review of that line's branch: the line shows Running.

## Decisions for the user
None. What people see: a finished subject no longer looks busy because of other work. In exchange, a real follow-up whose brief names nothing recognisable won't show on its line.

## Unverified
- How often Manta's briefs name the earlier branch, commit or id. The count answers it.
- The figures of 28 December (36 tasks, 2 set off by the message) are the item's.
