# Owner review: a planned handoff overtaken by a message (2026-12-26)

```
VERDICT: SIGN OFF
COMMIT: 21eb7f1080ce46abffbb74946851cddfd302ff4c (only production file: src/server/handoff/engine.mjs)
TESTS: handoff, delegate and prompt-delivery files, engine suite also on the real store: 2,490 pass, 0 fail
UNVERIFIED: full suite (the lead runs it), a live chat
NEXT: lead runs the full check and merges, then the live check in the fix note
```

Read: every changed line with its callers. Brief: `2026-12-26-fix-design-planned-handoff-collision.md`.

## The seven build points

| Point | Result |
|---|---|
| 1. The agent's handoff waits, then one fresh text | Met; the first try with a full text is unchanged |
| 2. Clock off while it waits | Met, also after a restart; an immediate second try keeps the clock |
| 3. Withdrawn, no row left | Met in every listed case |
| 4. Task completion stays deferred, no "suggested" flash | Met, both tested |
| 5. The agent asks again | Met; a running one is left alone |
| 6. A press takes it over | Met as written; see note 1 |
| 7. A message still being posted counts as busy | Met; see note 2 |

**Must not move:** a fresh press keeps its one retry, its five minutes in total and its final suggestion. Message admission and order aren't touched. The four older tests changed only where the brief allows, and the leftover card from an older version is still replaced.

## Deviations: all right

- **An agent's handoff without a full text, overtaken while the box writes it, is withdrawn.** This follows the brief's limit of one paid text per request, and the same rule now covers both kinds of agent handoff. A message that is already waiting still costs nothing and is waited for.
- **Text written, not started, another turn running after a restart: withdrawn.** The text is stale and the one paid text is used.
- **A turn ran unseen while the writing was interrupted: withdrawn.** Its outcome is unknown, and nobody pressed for this handoff. A person's press still shows what happened.

## Safety

- **Messages:** no message path changed. A withdrawn handoff gives held results back to the chat.
- **Sent twice:** every try still goes through the same single claim and the replacement link. The new session is made only after the last check, and a chat already replaced refuses a second start.
- **Left paused:** the clock is cleared only when nothing is being written, and the next writing sets a new one before it pauses.

## Notes, not blocking

1. **@dev's doubt, reproduced: don't fix now.** A person presses Hand off on the agent's handoff before anything overtook it, then a message does: it stays a suggestion. The window is the seconds between the agent's request and the end of its turn, when the row already says it is waiting. The suggestion is visible and one press starts it. If it is ever seen, let any person's handoff that hasn't collided try once more, and drop the agent's text; a throwaway version of that passed the handoff tests.
2. A message that opencode takes into a turn exactly between the box's two idle questions can still waste the one paid text; the handoff is then withdrawn. Shown only with a made-up timing. No message is lost.

## Did the spec hold?

Yes, with one contradiction of mine: build point 1 could be read as a second write for a handoff without a full text, while the limits table allowed one. @dev followed the limit, which is right.
