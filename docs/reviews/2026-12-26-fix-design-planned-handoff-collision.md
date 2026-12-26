# Fix design: a planned handoff overtaken by a message (2026-12-26)

Reviewed: `src/server/handoff/engine.mjs`, `promptDelivery.mjs`, `index.mjs` at `746216b7`. Tracker: #830 (this work); no earlier open item covers it.

**Choice: a handoff the agent asked for keeps its place, as a one-press handoff already does. It waits for the message's turn, then starts once with fresh text. An automatic one that is overtaken is withdrawn, because the next turn over budget already starts a new one. Neither leaves a suggestion behind. Messages are never held.**

## Problem and root cause

- **CONFIRMED by test (not a rare race).** A message for a busy chat from another chat, a schedule or a webhook waits in the box until the turn ends. The end-of-turn event reaches the message queue first (`index.mjs:4341`) and the handoff engine second (`:4367`). The message is therefore already being sent when the planned handoff tries to start, and `tryFence` (`engine.mjs:1739`) refuses. **Any such message waiting at the end of the turn cancels the handoff, every time.**
- The refusal (`abortToReady`, `:1753`) leaves the record as a finished card. Only a one-press handoff goes back to waiting (`selfStart`, `:1415`). For an agent's handoff nothing looks at the card again, and the row says "suggested" with old text.
- Same cause, other entrance: an agent's handoff without a full text shows a **failed** row when a message is waiting (`:1145`).
- HYPOTHESIS: that the two real messages took exactly this route. The records fit; the live files weren't readable from this machine. A message sent straight to the chat gives the same result and is tested too.

## The four questions

1. **Stay planned?** Yes for the agent's, once, with fresh text. The person's message is sent at once, as now. For an automatic one the budget check at the next turn end is already that retry.
2. **Hold messages from another chat?** No. With the fix they run first and the new text includes them. Holding would make this the box's message to keep, show, recall and recover: the design rejected twice on 25 December (`2026-12-25-fix-design-handoff-smaller-b2.md`).
3. **The leftover row:** withdrawn (`cancelled`), which apps already drop.
4. **Bounds**

| | Limit |
|---|---|
| Paid texts per agent request | 1 at most (one write, up to two model attempts as today); 0 when nothing is in the way or the agent asks again with a full text |
| Waiting | Free, for as many turns as messages are queued |
| Second collision, failed or stopped turn, auto mode switched off | Withdrawn, nothing written |
| Automatic handoff | One write per turn end over budget, as today |
| Composer pause | Five minutes per uninterrupted pause; the clock is off while it waits |
| Restart | Turn still running: keeps waiting. Turn ended unseen: withdrawn, nothing paid. While writing: resumes once (the one-press path) |

## Options

| Option | Verdict |
|---|---|
| **Reuse the one-press waiting path for the agent's handoff; withdraw overtaken automatic ones** | **Chosen.** Tested states, restart rules and row already exist |
| Hold other chats' messages for the successor | Rejected: new message ownership; doesn't help with the person's own messages |
| Let the handoff engine see the end of the turn before the message queue | Rejected: fixes one entrance only, and reorders every sender |
| Start anyway with the agent's text | Rejected: the text may contradict the message just handled |
| Retry automatic handoffs too | Rejected: adds a second paid write per turn end for what the budget check already does |
| Only hide the row | Rejected: the agent's handoff would still be lost |

A throwaway version, not committed, added about 45 lines to `engine.mjs`. All tests in `engine.planned.test.mjs` passed. Four older automatic-handoff tests failed, all because they expect the leftover card.

## Brief for @dev

> **Goal:** a handoff the agent asked for is no longer lost when a message arrives as the turn ends, and no overtaken handoff leaves a suggestion nobody made.
>
> **Start from** the branch holding this note: it has the tests. **Read first:** this note, `src/server/handoff/AGENTS.md`, sections 3 and 4 of `docs/superpowers/specs/2026-12-25-handoff-one-conversation.md`. Production change in `src/server/handoff/engine.mjs` only.
>
> **Settled, don't reopen:** no message is held, delayed or reordered; no new record state, setting, control, wording, timer or store field; a person's press (`user`, `button`) behaves as today, including its five-minute total and its final suggestion.
>
> **Build**
> 1. **The agent's handoff uses the `press` path when its text must be written by the box**: from the start when it came without a full text, and after its first collision. On that collision drop the agent's text, go back to `requested`, and try at once only if the chat is already quiet. The first try with a full text stays as now: no quiet check, no write.
> 2. **Its pause clock** is cleared whenever it goes back to waiting for a turn (also in `resumeWrite`), and saved. Keep it on an immediate second try. Otherwise a turn longer than five minutes kills it.
> 3. **Withdraw** = `cancelled`, published, saved, pending send cleared. When: an automatic handoff's first collision; the agent's second; a failed, stopped or unseen turn end once the agent's handoff is on the `press` path; the mode no longer `auto` when it would try again; `giveUp` with usable text for a handoff no person asked for.
> 4. **While it will try again**, don't clear the pending send in `abortToReady` (a background task would be reported finished too early), and don't let `thread()` flash "suggested".
> 5. **The agent asks again while one waits:** the new record replaces the old one.
> 6. **A person presses Hand off while one is on its way:** that record becomes theirs (`trigger`), saved and published, so it can't be withdrawn silently.
> 7. **`quietState` counts a message still being posted as busy.** Otherwise a text can be paid for and thrown away.
>
> **Tests:** remove `todo` from `engine.planned.test.mjs`; all must pass, also through `engine.onStore.test.mjs`. Change these four only where they expect the leftover card (now `cancelled`, no row): "a prompt during the writing goes out at once…" (`engine.writing`), "an automatic handoff gets no second try" (`engine.run`), "an auto-degraded ready card does not wedge auto mode…" and "the user kept working while the handoff was being written…" (`engine.triggers`). In the wedge test also keep a leftover card from an older version: the next automatic handoff must still replace it. Add: a restart while the agent's second text is being written resumes once and sends once; a turn end never seen (two `maintain` passes) withdraws it.
>
> **Must not move:** every other handoff, delegate and prompt-delivery test. "Agent handoff whose turn failed… becomes a ready card" stays: that is a first try with a full text, an approved rule.
>
> **Docs:** in the spec, replace "Existing automatic triggers do not gain that retry" with the rule above, and add the withdrawn case to section 4's table.
>
> **Checks:** related tests while iterating, the full check once at the end on a separate machine. No private names. Report: branch, commit, results, deviations.
>
> **On return:** send the branch to @tech-lead for owner review.

Size: small, one pull request.

## Live check after merge

In a test chat in auto mode, under the budget: have the agent hand off at the end of a turn during which another chat sent it a message. The message is answered in the old chat, the row says it is waiting, then the chat continues in a fresh session. The message appears once and no suggestion remains.

## Known and accepted

- After a second collision under the budget, the chat simply goes on until the agent asks again or it passes the budget.
- Cards left before the update stay until the person sends a message or a new handoff completes.
- A first try whose turn fails or is stopped still becomes a suggestion, as approved.
