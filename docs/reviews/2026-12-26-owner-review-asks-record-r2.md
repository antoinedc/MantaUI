# Owner review, round 2: the ask record (hidden trial, brief 1)

VERDICT: **CHANGES**, one finding
COMMIT: `73df2d35` on `asks-hidden-trial-1-of-4`; diff read from `19d9d3641a`.
CHECKED: every changed line; the folder's 43 tests re-run, all pass; made-up cases on the real engine and store; merges into `origin/main` (`57b5235d`) without conflict.
UNVERIFIED: the full suite and typecheck (taken from the report); how often each case happens in real use.

## Blocking
**1. Opening an ask with a sub-line and launching its run blanks the sub-line.** `engine.mjs`, `link`: a new run without `now` always clears.
- Probe: ask saved, then the launch without `now`, in the same step or the next one: "Looking for the cause" becomes "Working on it". Launch recorded first: the text stays. So the outcome depends on which finishes first, and the ask normally does, because a launch also sets up its workspace.
- Why it blocks: this is the ordinary way to start work. The text would exist for seconds, so the 90% bar would score sentences nobody could have seen, as true almost by definition.
- My round 1 rule ("a run without `now` clears it") was too broad. It should clear only text from an earlier reply.
- Smallest fix: a new run without `now` keeps a sub-line written since the current reply of the launching conversation started; otherwise it clears it, as now. The start of the reply is already worked out for cards. If it can't be read, clear, and never lose the link.
- Tried in a scratch copy, about 6 lines: the text stays in both cases and is still cleared by a run in the next reply. One existing test then needs a new reply before its second run ("every sub-line change is kept with its run…"), because it does both in one reply.
- Passes when: tests show the text kept with the ask saved first, in the same step and in the next step of the same reply; cleared by a run without `now` in a later reply; and the run still tied when the conversation can't be read.

## Round 1 findings
| | |
|---|---|
| 1 Messages tied to every ask | fixed |
| 2 Run or card in the same step | fixed, both orders and crossing calls |
| 3 Sub-line history and truth | fixed, except the finding above |
| 4 Slash commands | fixed, command and skill |
| 5 Note route, who gets the tool | fixed |
| 6 Handoff | fixed, the conversation just before |
| 7 Word check | fixed; all five names pass |
| 8 Reading cost | fixed |

The contract for parts 2, 3 and 4 is kept. The history addition (`now` events, only on change) is as asked.

## The three doubts
1. Blanked sub-line: **blocking**, above.
2. Different title: not blocking. It needs a refused title and a changed retry in one step. The run stays `waiting`, so the gate can count it, and linking it again by id repairs it.
3. Older than one page of messages: not blocking. That is 200 messages, about five days of a busy project (37 a day), and the message was offered at every reply until then.

## Notes
- A title that differs only in capitals doesn't match; compare them the way message words are compared, in the same change.
- "iOS/Android/web sign-in" is still refused as a path. It costs one retry.
- Part 4: report how many runs are still `waiting`.

## NEXT: @dev, same worker and branch
Fix finding 1 and the capitals note. Touch only `src/server/asks/`. Folder tests while working, the full check once. The lead can check the listed tests and merge: no third review is needed if nothing else changes.

## Merge and deploy
- Merge part 1 after the fix. It changes nothing while `asks.trialProjects` is empty: no rows, no visible change.
- The four tables are created on first start after the update; nothing to run by hand. Undo: revert the code; the empty tables can stay.
- **Never start a server on the round 1 build with real data:** its `ask_link` table lacks two columns and wouldn't be upgraded.
- Don't fill `asks.trialProjects` before parts 2, 3 and 4 are released.
- Live check after deploy, list empty: `GET /api/asks/note?sessionID=<a led chat>` answers `{"text":""}`, the four tables are empty, and no `[asks]` warning is in the log.
