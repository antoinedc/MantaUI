# Owner review: what the person closed stays closed, and the switch-on (#565, 2026-12-25)

```
VERDICT (fix): SIGN OFF, 6217fc2e
VERDICT (switch-on): YES, a3fbcc10a96ee78a953e9d06a5865ea0e3a7a334
UNVERIFIED: a real box with recovery on; a real phone
```

## The fix against finding 1

- **Code:** the version I tried, with only comments reworded. Nothing else in the ledger moved.
- **Tests:** every case of my list is there, in both orders of ending. "Don't send them" (older run a task, and a routine run), own words, a dismissal, the later run proven all sent, three failures with one dismissal. Each watches six hours: no start, no message to the lead, no question.
- **Not hidden:** a failure after the dismissal, and the older failure when the later run is closed by its late report. "Try again" and "Send the rest" still start once.
- **Re-checked here:** 161 of 161 engine tests pass. With the ledger of 6406dd3f, 12 fail: exactly the starred cases.

No blocking finding.

## The switch-on commit

- On main 3aad2ce0 and the fix. Three files, three edits: the switch, the capability between `project-start-1` and `handoff-thread-1`, its row in the parity document. The order was checked again on that main; 16 of 16 capability tests pass.
- Full check on that exact commit, fresh clone, this machine:

| Step | Result |
|---|---|
| `npm ci` | pass |
| `npm run typecheck` (with lint) | pass |
| `npm test`, app part | 7,680 pass, 9 skipped, 0 fail |
| `npm test`, server part | 16,202 pass, 7 skipped, 0 fail |

## New in main: the iPhone's "Needs you" cards (#2364), read in the code

- A choice on a failure question sends the right option, and a second send of the same answer is refused by the box as already settled. Nothing is done twice.
- **Note, not blocking:** the line shown after answering is written for another kind of question. After any answer it says "The item moves to the project you choose, right away."; after a dismissal "The item is dropped." Neither is true for a failure question. The box does the right thing; only the sentence is wrong. Fix: a sentence of its own in `waitNext` (`NeedsCards.swift`), before the iPhone app with these cards is released.

## After the switch

No change to the queries, log lines, times or switch-off conditions in `2026-12-25-owner-review-overlapping-failures.md`.
