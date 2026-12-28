# Owner review: runs, items, cards and handoffs carry their ask (hidden trial, brief 3)

VERDICT: **CHANGES**, two small findings
COMMIT: `ffe9387150` on `asks-hidden-trial-3-of-4-job_0d5145bf-…`; diff read from part 1's `73df2d35`, 20 files.
CHECKED: every changed line; the 125 tests of the ask, inheritance, launch-delivery and handoff-card files, all pass; made-up cases on the real job, ask and tracker code.
UNVERIFIED: typecheck and the full suite (taken from the report); the combination with part 1's last fix (`9634b93663` is not on the remote copy this review could fetch); real frequencies.

## What holds
- **No trial project set:** each hook reads the config, gets nothing and leaves records, cards, items, deliveries and handoff text as they were. No row is written.
- **Store down or slow:** launches are held 2 s at most by this link, cards and file deliveries 5 s; then they go on. Nothing is launched, asked or delivered twice. A failed launch link is retried by the sweep; the first link written wins.
- **Right ask:** kept across rounds, a changed conversation, a late item, a queue and a restart, except finding 1's sub-line and note 1.
- **Handoff text:** open asks are outside the cap that drops facts, and only the body is trimmed for them.

## Blocking
**1. A helper started in the background blanks the ask's sub-line.** `delegate.mjs`, `bindRunFor` → `linkRunAsk`.
- Evidence: a run with "Building the fix"; it starts a background helper; the box records the helper as a run, ties it to the same ask, and the sub-line becomes empty ("Working on it"). A helper started by the lead's own chat is counted as a launch with no ask.
- Likely: agents use such helpers all the time. Damage: most sub-lines would last minutes, so the 90% bar would score texts nobody could see, and the "runs with no ask" count is inflated. Part 1's last fix can't cover it: the sub-line was not written in the helper's conversation.
- Smallest fix: `linkRunAsk` returns the record untouched when the box doesn't own its result (`completionOwnerOf(job) !== "manta"`). One condition, and it also covers the sweep. Tried: the sub-line stays, also after a sweep, and the inheritance tests pass.
- Passes when: a test adopts a helper of a tied run and of the lead's chat, runs the sweep, and finds the sub-line unchanged, no new link and no "not tied" note.

**2. A retried launch is refused when it names the ask differently.** `requests/delivery.mjs`, `RETRY_TEXT_FIELDS`.
- Evidence: a launch that never started, retried by its operation id with an `ask` added: "The resumed operation input changed", nothing starts.
- Likely: retries are uncommon, but this is their normal shape. The first try names a new ask by title, because it has no id yet; the retry has the id. Damage: a hidden trial field stops real work, which section 2.4 rules out.
- Smallest fix: add `"ask"` to that list, beside `"now"`. The stored launch still runs with its stored ask, as for a reworded brief. Tried: it starts.
- Passes when: the existing resume test also covers a title replaced by an id, and an ask added.

## Dev's reported differences
| | Distorts the trial? |
|---|---|
| A steer can't change the sub-line | No. The lead is told to use `now` |
| A retry with a reworded sub-line is accepted | No, right. Finding 2 is the missing half |
| @mention launches carry no ask | No. The user starts them directly, without Manta. Keep them out of the list of true asks and report their number |
| The quiet-ask log counts only that conversation's timers | No. It is a count with no bar; read it as an upper limit |
| A line added to an existing item doesn't tie it | No, right: it is not a new item |

## Notes
1. A continued run that names another saved ask stays on the old one, silently, and puts its sub-line there. That is my order in 2.4 and it is wrong when the lead is explicit. One small change in part 1's resolver: a named ask that exists wins over the continued run's. Rare; do it in the same round if part 1 is still open, else part 1 follow-up before the trial starts.
2. The `deliver` tool (reports, pages, texts) doesn't go through the store this part hooks, so those carry no ask. No bar reads it. Needed before Part 2.
3. Filing an item waits for its link with no time limit (still waiting after 8 s in a probe). The link reads the box's own files and one conversation record, so a hang is unlikely; use the cards' limit when next touched.
4. A tracker step started beside a live build also clears the sub-line. True but less informative; leave it.

## NEXT: @dev, same worker and branch
Findings 1 and 2 with their tests, plus note 1 in `src/server/asks/engine.mjs` (named and saved first, then continued, then a title still waiting). Rebase on part 1's `9634b93663`. Nothing else. The lead can check the listed tests and merge; no second review unless something else changes.

## Merge and deploy
- Order: part 1 with `9634b93663`, then this. Alone it is safe while `asks.trialProjects` is empty.
- It conflicts with `origin/main` (`57b5235d`) in `src/server/index.mjs`, in one import line: keep both sides' names. Run the full check after that, not before.
- `agents.mjs` is shared with part 2: whichever merges second rebases.
- No migration, no manual step. Undo: revert; the extra fields on job records are ignored.
- Live check with the list empty: start a background task, a follow-up round and a question. All behave as before, `ask_link` stays empty, and no "tie … to" warning is in the log.
- Don't fill the list until parts 1 to 4 are released.
