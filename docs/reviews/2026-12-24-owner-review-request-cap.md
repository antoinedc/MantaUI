# Owner review: request tracking in long chats (#294), round 1 (2026-12-24)

```
VERDICT: CHANGES (changes requested; the design stands, three small fixes)
COMMIT: 7491df6c, also tested merged into main bc0e1c12
CORPUS: gate.mjs re-run on a fresh copy of the live store + two replays it lacked (below)
UNVERIFIED: the real model's answers on the backlog (no model was called)
```

The fix does what the brief asked, and the brief's gate was too kind: its scripted model never fails. The live model fails the first try on 42% of messages
(370 of 881 settled messages needed a retry or were given up; the replays used 43%). The catch-up over the 8 long chats happens once and its answers are never asked again, so what it gets wrong stays wrong.
That gap is in my brief, not in @dev's work.

## Required changes

**1. A retried message can overwrite a newer one.** `engine.mjs:88-95` (`extraction`): a retry reuses the question saved at the first try. Messages after it are read meanwhile, so the older message can then revise a request a newer
message has already revised, and its older text wins (`store.mjs`, `classify`, "revise" has no time check).
- Evidence: probe O1 red. Replay of the live backlog with a 43% first-try failure rate: 1 to 4 overwrites in each of 6 runs; 0 without failures. Live history so far: 0 in 126 revisions, because messages normally arrive minutes apart.
- Main has the same path. It counts here because the catch-up reads 50 messages in a row, and because "never matched to a later request" is this fix's goal.
- Smallest fix: on a retry with no accepted model output, ask the question built for this pass (already as of the message's time) and save it in place of the old one. With an accepted output, keep the saved question as today.

**2. Answers are asked before the message they answer has been read.** `engine.mjs:157-173`: when a message fails, the pass goes on to the answers. Their list of requests is saved without that message's request, for good.
- Evidence: same replay, 217 to 282 of 571 answers; 0 without failures. This is the case @dev's one-pass deviation was meant to prevent; it prevents it only when no message fails.
  Upper bound on harm: only messages that create or change a request matter (39% of those read live), fewer where a launch already made the request.
- Smallest fix: an answer with no saved list waits while a message in the window, written before the answer finished, is still unread. The message's own retry brings the pass back, and the existing give-up after five tries ends the wait (about 8 minutes).
  Messages still never wait for each other. Answers with a saved list don't wait.

**3. Every step of a long chat would block the server for 0.1 to 0.4 s.** `engine.mjs:157-174` goes through up to 100 finished answers without giving the thread back, on every step end, even with nothing to do.
- Evidence (idle pass, longest block, loaded box): 129-request chat 308-385 ms, 80: 188-195 ms, 229: 99-140 ms. On main these chats stop early: 4-12 ms. Chats under 20 requests already cost 40-95 ms on both.
- Smallest fix: give the thread back between answers (one `setImmediate` wait per answer). Don't build a cache.

## Checked

| Claim | Result |
|---|---|
| Typecheck and full tests | Green on a Freestyle VM, branch merged into current main: 14,903 server and 7,631 renderer tests passed, 0 failed |
| New tests red before the fix | Yes: 11 of 11 in `longChat.test.mjs` fail on `175680f3` |
| Corpus gate | Reproduced: 8 chats, 305 messages, 571 answers, 0 asked again, 0 offered a later request, 0 in error, 0 warnings |
| 571 answers against "at most 555" | The store grew. My own count script gives 305 messages and 570 answers on today's copy. The one-pass read is not the cause |
| "Chats of 20 or fewer: nothing differs from main" | Proved nothing: those chats had nothing unread, so no question was compared. Replayed with their last 10 messages and all answers reset (48 chats, 304 messages, 635 answers): 220 questions differ, 219 only by later requests left out, 1 by a later clarification left out. All 635 answer questions identical |
| No endless loop | 60 messages, 1 in 7 always failing: settles, "current" |

## Deviations

1. All unread messages in one pass: accepted, right order; needs change 2 to hold.
2. Oldest clarifications dropped after the requests: accepted.
3. Newer base: fine.

## Not blocking

- One very large open clarification pushes out every request (probe O2). Largest open one today: 196 characters.
- #586, #587, #588 are out of scope. #587 and #586 predate this fix or lose only a log line; #588 skips one answer. None stops a chat.

## Next: brief for @dev

To: @dev. Goal: the catch-up gives the same result when the model fails its first tries as when it doesn't, and doesn't freeze the server.
- **Read first:** this review; `docs/reviews/evidence/request-cap-2026-12-23/` (`failing-model.mjs`, `reset-small-chats.mjs`, `pass-block.mjs`, `owner-review-probes.test.mjs.txt`). Continue on the #294 branch from `7491df6c`; merge current main.
- **Build:** changes 1, 2, 3 above. Update the README and pilot spec (a failed message holds back only answers that finished after it, until it is read or given up).
- **Settled:** everything already built; the 20, the 50, the 64 KB, retry times, five tries. No schema change.
- **Out of bounds:** prompts, launches, Fleet, #586-#588, probe O2.
- **Done when:**
  - Probe O1 is a real test and green.
  - Test: message fails once, its answer is already finished: the answer is asked after the message is read, with its request. Same with a message that always fails: the answer is asked after the give-up.
  - `gate.mjs` gains a failing-model mode (43% of message questions fail) and the reset of small chats. Expected: 0 older-over-newer, 0 answers asked before their message is settled, nothing unread, no chat in error; small chats differ from main only by later requests or clarifications. Report committed.
  - Idle pass on the 129-request chat: longest block under 50 ms.
  - `attribution.test.mjs` unchanged and green. Related tests while iterating, one full check on a Freestyle VM at the end.
- **Report:** branch, commit, results, gate report, deviations, unhandled cases.
- **On return:** send the branch to @tech-lead for owner review, round 2.

**Live check after deploy (lead):** as in the fix note, plus: no server stall over 200 ms that lines up with request tracking in the first hour.
