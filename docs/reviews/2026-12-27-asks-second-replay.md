# Asks, second trial on past chats: result

**Verdict: target missed, and no reason to change the live rules.** On the final unseen chats, today's live rules (`ASK_RULES`) did as well as the best new version with the strict judge, and better with the lenient one.

## Target

A real ask is "clean" when it has exactly one line of its own and a title the person recognises. Target: at least 85% clean with both judges, and at most 5% of lines for things nobody asked for.

## Method

- Two models from different makers designed the rules together. They never saw the unseen chats before a version was frozen.
- A fresh assistant went through each past chat one message at a time and kept the list, as a lead would.
- Two judges from different makers scored blind, against answer lists frozen beforehand.
- Tuning: 4 chats, 376 messages. First unseen exam: 3 chats, 402 messages, 107 asks. Final exam: 3 chats, 417 messages, 123 asks, run once, no tuning afterwards.

## Results (clean, strict / lenient judge)

| | New version | Live rules |
|---|---|---|
| Tuning chats | 89 / 93 | not run |
| First unseen exam | 80 / 86 | 68 / 83 |
| **Final exam** | **78 / 84** | **79 / 93** |
| Both exams together (230 asks) | 79 / 85 | 74 / 88 |

The new version ran twice in each exam, the live rules once.

Final exam in detail (strict / lenient):

| | New version | Live rules |
|---|---|---|
| Request hidden in another line | 13 / 10 | 15 / 7 |
| Request split over several lines | 7 / 6 | 2 / 0 |
| Clear titles | 93 / 97 | 83 / 98 |
| Lines never asked for | 0 / 2 | 0 / 7 |

95% ranges for new minus live, resampling asks: final exam -9 to +8 points (strict), -16 to -2 (lenient); both exams together -1 to +12 (strict), -9 to +2 (lenient). They leave out differences between runs and between chats, so the real uncertainty is larger.

## Tried and dropped

The bar for a change was a gain of 4 points with the strict judge.

| Change | Result |
|---|---|
| Rewording the rules | Level with the version before it |
| A second model rechecking every message | +2 to +3 points; needs an extra model on every message |
| A line of its own for an approved, separate result | +1 / -1 points, and more split requests |

## What we learned

- **Tuning scores mislead.** The new version scored about 10 points higher on the chats it was tuned on than on unseen ones.
- **One exam was not enough.** The first showed a 12-point lead over the live rules with the strict judge. The second showed none.
- **Finer rules trade one fault for another.** In the final exam, the new version hid about as many requests as the live rules and split more.
- **The judges move too.** The same list scored up to 6 points differently per chat from one round to the next, so gains of a few points mean little.

## Decision

- Keep the live rules as they are. The new version costs about the same to run, so cost is not the reason.
- Stop tuning the wording on past chats.
- The live trial, scored on 29 December, is the better evidence: it measures real use.
