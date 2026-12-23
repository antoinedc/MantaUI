# Fix design: request tracking in long chats (#294, replaces #83) (2026-12-23)

Reviewed: main `c3781716`, the unmerged #83 branch `ad1a7c898`, the live request store (read-only), logs of the last 2 days.
Choice: **read each message against the 20 requests most recently active when it was written, only read recent messages, and let nothing about one message stop a chat.**
**Don't merge the #83 branch.** My sign-off of 2026-12-21 is withdrawn (reasons below).

## Problem and root cause (CONFIRMED)

A request never closes, so every long chat passes 20. From then on `requests/engine.mjs:135` and `:149` refuse the whole pass, for every message, for good.

| Live store, 2026-12-23 | |
|---|---|
| Chats over the limit, all in error | 7 (229, 126, 59, 53, 50, 48, 25 requests); 6 the day before |
| Human messages never read | 949 of 1,781 (154 of 176 on 22 Dec) |
| Requests in those chats that are only placeholders made by a launch | 505 of 590 (45 of 178 in the other chats) |

The last row shows the stop feeds itself: a launch from an unread message creates a placeholder request, so the chat moves further past the limit.

**General cause:** a limit on what fits in one question to the model is treated as a reason to stop the chat. Three limits do this:

| Limit | Where | Today |
|---|---|---|
| more than 20 requests | `engine.mjs:135`, `:149` | 7 chats stopped |
| more than 20 open clarifications | `:137` | none (highest: 3) |
| one question over 64 KB, for example a long pasted log | `:88`, rethrown at `:125` | none; reproduced (probe P3). Largest unread message: 33,570 characters |

## Why not #83 as built

It removes the first refusal only. It was checked against new messages, not against the backlog it releases.

1. **It conflicts with main.** #2122 rewrote the same lines.
2. **It reads old messages against later requests.** For 942 of the 949 waiting messages, the list offered includes requests made after the message (16,736 of 18,980 entries). The store accepts the result: a message of 6 December can
   "revise" a request of 17 December and replace its text. Probe P2. The same flaw is on main, but there it needs a late message.
3. **It replays everything**: 949 messages back to 6 December, and old requests would surface in Fleet as just updated.
4. **A long pasted message still stops the chat.** Probe P3.

## Options

| Option | Failing case and neighbours | Cost | Verdict |
|---|---|---|---|
| Raise the limit | Postpones it; 229 requests don't fit in 64 KB | grows with each chat | Reject |
| #83: 20 most recently updated | New messages yes; backlog wrong; long message still stops | 949 messages + 516 answers, 27 MB of prompts | Reject |
| Close or archive old requests | Needs a rule for "finished"; tracking records facts, not workflow | new concept | Reject |
| Search all requests by text (SQLite full-text) | Also finds old requests | second index, more to explain | Not now: see the measure below |
| **20 most recently active as of the message, recent window, per-message failure** | All three limits, backlog and new messages | 300 messages + up to 555 answers, 19 MB, once | **Build** |

**Is 20 enough?** In chats where 15 to 20 requests were offered, the one chosen was past the 15th most recently active in 2 of 62 answers and 2 of 24 revisions. The tail is thin but not zero, and the store can't show picks past 20.
A miss usually means a new request or an unassigned answer.
**Do longer lists fail more?** No clear sign: 24% of messages with 16-20 offered were given up, 28% with 6-10; answers 33% against 43%.

**Cost.** Ongoing: one question per message, as in every other chat, at most about 37 KB. One-time catch-up: 19 MB of prompts, about 4.7 million input tokens at 4 bytes a token (assumed), before retries, on the box's summary model.
Two questions run at once with a 20 s limit, so the catch-up takes at most about 2.4 h before retries. Other chats keep their turn, because each chat has one question in the queue at a time.

## Build brief for @dev

To: @dev. Goal: a chat's tracking never stops because of its size or one message, and a late message is never matched to a later request.

- **Read first:** this note, `src/server/requests/README.md`, `engine.mjs:76-207`, `store.mjs` (`attributionList`, `unclassified`, `completed`, `answerContext`, `pendingClarifications`), `attribution.test.mjs`. Start from main, not from #83. Take the test from `0e4767e20`
  and the spec text from `5153f0676`, corrected to this note.
- **Build:**
  1. *Selection.* For a message or answer at time T: requests whose current source message is not newer than T, most recently updated first, 20 at most. Same for open clarifications (asked before T, newest 20). No refusal.
  2. *Window.* Only the chat's last 50 delivered human messages are read. That is how far back a launch already looks (`attachTarget`). An older unread message stays as it is in the store and no longer counts as "catching up".
     An answer that was never asked about and finished before the window starts is not asked about either.
  3. *Size.* If the question is over 64 KB, drop the least recently active requests until it fits. If the message alone doesn't fit, settle that message through the existing give-up path ("no request" or skipped answer).
  4. *Isolation.* Remove the rule that rethrows "Tracking is partial" from one message. One message's failure only defers that message.
  5. Update the README and the pilot spec (`2026-12-03-…-pilot.md`, limits and "Classification failures").
- **Settled:**
  - Keep the 20, the 64 KB, the order inside a question and the extraction version. A finished answer's saved list is reused exactly as stored, or it would be asked again.
  - Read the saved list first and select only when there is none. Keep #2122's rule: the chat's list is built once per pass, whatever the number of finished answers.
  - No schema change, no migration, no data rewrite. The minute sweep restarts the stopped chats by itself.
- **Out of bounds:** Fleet's list and order, launches (`attachTarget`), prompts, retry times, the "needs clarification" state, any new control or message.
- **Acceptance:**
  - `evidence/request-cap-2026-12-23/probes.test.mjs.txt` P1-P3 green (all red on main; P2 and P3 red with #83), kept as real tests.
  - 21 open clarifications: the next message is still read.
  - 45 KB message with 20 long requests: read, with fewer requests offered.
  - 60 unread messages: the newest 50 are read, oldest first, tracking ends "current", the other 10 are untouched.
  - The three tests of `attribution.test.mjs` stay green, including the constant number of list builds.
- **Corpus gate** (copy of the live store, scripted model that answers "nothing", report committed):
  - Chats with 20 requests or fewer: no finished message or answer is asked again. Any question that differs from main is listed; the only accepted reason is a later request left out.
  - Chats over 20: about 300 messages and at most 555 answers asked, none offered a later request, none left in error. `backlog.mjs` gives the expected figures; recount on the day.
  - Independent case: the 25-request chat (4 unread messages) and the 19-request chat, which is about to cross the limit.
- **Runs:** related tests while iterating; the full check once at the end on a Freestyle VM.
- **Report:** branch, commit, results, corpus table, deviations, unhandled cases.
- **Size:** S-M, two source files plus tests.
- **On return:** send the branch to @tech-lead for owner review.

**Live check after deploy (lead):** within 30 minutes no chat shows "too many relevant requests"; a new message in one of the 7 chats is read within the catch-up; the unread count inside the 50-message window reaches 0 within 3 h.

## Decisions for the user (recommendation first; none blocks the build)

1. **Leave the roughly 650 older messages unread** (recommended). They stay in the chat; only their tracking is missing. Reading them would cost about twice as many message questions, or more, and fill Fleet with old requests.

## Accepted limits

- A message about a request outside the 20 most recently active becomes a new request or stays unassigned.
- Requests found during the catch-up show as updated now in Fleet, for the last 50 messages of 7 chats.

## Also found, filed separately

About 3 in 10 questions to the model are given up after five tries (185 of 832 messages, 392 of 1,223 answers), mostly 20 s timeouts and quotes that don't match the text. This fix doesn't change that rate.

## Unverified

- The model's answers on the backlog: no model was called.
- Token count (4 bytes a token) and catch-up time (upper bound from the time limit, not measured).
- `backlog.mjs` leaves out the last assistant reply, project briefs and files, so real questions are somewhat larger.

Evidence: `evidence/request-cap-2026-12-23/` (`backlog.mjs`, `recency.mjs`, probes).
