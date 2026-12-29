# Fix design: request tracking still gives up on quotes with wrong positions (#625, 2026-12-29)

Reviewed: main `d30c1a5b`, `fdf89097` (#2298), unmerged `a027e66a`. Choice: bring the missing half of the #449 fix to main, and make the failure line say enough to count.

**The live re-count was not done.** This task ran on a separate machine without the box's store or logs. `evidence/request-give-ups-2026-12-29/count.mjs` does it in one command (below).

## Problem and root cause

#449 had two causes. Only one fix is on main.

| Cause (2 days of logs, 2026-12-23) | Fix | On main? |
|---|---|---|
| 186 timeouts at 20 s | 60 s; after two failures a message is asked about 5 requests, not 20 (`fdf89097`) | Yes, in 1.6.0 |
| 144 quotes or positions that don't match | Positions recomputed from the quote (`a027e66a`) | **No.** #449 was closed on #2298, which doesn't touch it |

- The model must return a quote and its character positions. `extraction.mjs:53` refuses the reply when they disagree, even if the quote is word for word right.
- **CONFIRMED:** that refusal is on main. An engine run with right quotes and positions off by one gives up the message and the answer after five calls each.
- **HYPOTHESIS:** most of the 144 are miscounts, not reworded quotes. The failure line is the same for both and the refused reply is not kept. A third possibility, two overlapping asks, prints the same line for messages. The build below makes the log tell them apart.
- Why the tests missed it: the recorded model replies have 56 quotes and 0 wrong positions, on texts of at most 114 characters. Real messages and answers are longer.
- Timeouts: answers never get the shorter question; only messages do (`engine.mjs`, `shorter`). Whether that matters is for the count to say.

## The same mistake elsewhere

The mistake: refusing a right quote because the model miscounted where it is. Searched `src` for a slice compared with a quote (2 places) and `src/server` for prompts that ask for an exact quote.

| Place | Verdict | Why |
|---|---|---|
| `requests/extraction.mjs:53`, messages and answers | Same fault, fix here | |
| `requests/store.mjs:37` | Looks alike, is right | An agent passes the span in a tool call and gets the error at once, so it can correct it. After the fix this check also passes on recomputed positions |
| Learning, knowledge, research library, recovery, context prompts | Right | They ask for the quote only and look it up in the text |

## What the bug already saved

Given-up messages are stored as "no request" and given-up answers as skipped. They can stay: the item already says they are not retried, and re-reading old chats costs model calls for old asks. Messages and answers still waiting are read on their next try.

## Options

| Option | Right on failing and neighbouring cases | Cost | Verdict |
|---|---|---|---|
| Recompute the positions from the quote (`a027e66a`) | Emoji, repeated text, several parts, code-fenced replies. A reworded quote is still refused | No model call; saves up to 5 per source | **Chosen** |
| Stop asking the model for positions | Same, and simpler | Changes the prompt: new paid recordings and a label review | Later, only if the prompt changes for another reason |
| Accept near matches | Would store words the person didn't write | | No |

## Tried on a scratch copy (not committed)

`a027e66a` applied to main: one conflict, in `integration.test.mjs` (two tests added at the same place). All 276 request-tracking tests pass. Taking the call out turns the new integration test red. The engine run above: the message and answer with miscounted positions are read; the timed-out message and the reworded quote are still given up.

## Build brief for @dev

- **To:** @dev. **Goal:** a right quote with wrong positions is recorded, and the log says why the others fail.
- **Read first:** this note; `a027e66a`; `engine.mjs`, `extraction` and `model`.
- **Build:**
  1. Bring `locateQuotes`, its call and its two tests from `a027e66a` to current main. Drop that commit's 45-second test and its time-limit wording: #2298 covers them.
  2. At the end of the existing "attribution failed" line, add the question's size in KB, the seconds the model took, the model's name, and `quote not in the text` when that is the reason. Keep the start of the line as it is: the count script reads it. Never log the quote or the reply.
- **Settled:** the code stays in `engine.mjs`. `extraction.mjs` is pinned by a hash to paid recordings; don't edit it. For a repeated quote, take the occurrence nearest the claimed position.
- **Out of bounds:** near matches, the prompt, the time limit, the number of tries, retrying old sources, a shorter question for answers.
- **Done when:**
  - A right quote with wrong positions is recorded for a message and for an answer, also with an emoji before it, a repeated quote, a second part, and a code-fenced reply.
  - A reworded quote is refused and logged as `quote not in the text`; two overlapping asks are refused without that mark.
  - The recorded replies (56 quotes) parse to the same results as before.
  - Each new test fails without its change. Request tests and typecheck pass; the full suite once at the end.
- **Size:** S. **On return:** send the branch to @tech-lead for owner review.

## The count (lead, on the box)

Set `T` to when the box started 1.6.0 (timeouts, can be run now), then again to when it starts the version with this fix:

```
journalctl --user -u manta-server --since "$T" -o cat | node docs/reviews/evidence/request-give-ups-2026-12-29/count.mjs --since "$T" --log -
```

Read-only; prints counts, sizes and the summary model, no text. Write `T` as `2026-12-26 00:00:00 UTC` (both commands read that form). Wait for two days of normal use. Baseline: messages 185 of 832 (22%), answers 392 of 1,223 (32%).

| What it shows | Next |
|---|---|
| Both under 10% (my bar, not measured) | Close #625 |
| Timeouts lead, on answers | Offer answers fewer requests on a retry, as messages do |
| Timeouts lead, on messages | Compare sizes lost and read; then the summary model |
| `quote not in the text` leads | The model rewords: look at the model before the code |

## Decisions for the user

None.

## Unverified

The live rates since 1.6.0, the share of miscounts in the 144, which summary model is writing, and when the box started 1.6.0.
