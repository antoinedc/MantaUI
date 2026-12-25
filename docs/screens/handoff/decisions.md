# Handoff in one conversation: decisions

25 December 2026. Approved by the user on 25 December 2026, as drawn. Nothing is built yet. Mockup: `proposal.html` in this folder.

## Problem
A long conversation continues in a fresh session. Today that looks like being moved to another chat that opens with a wall of text. It works if the user can keep reading and writing in one thread and barely notices the switch.

## The design
Every handoff state is the same thin row at the end of the thread. Only its content changes.

| State | Row in the thread | Composer |
|---|---|---|
| Suggested | "This conversation is getting long" + Hand off | Works. Sending a message instead removes the suggestion |
| Waiting (Hand off pressed while the agent works) | "Handing off when this turn ends…" (approved by the user on 25 December 2026) | Works, you can keep typing until the handoff starts. No new button |
| Running | Breathing logo, "Handing off…" | Paused. Same size, draft visible, "Your draft is kept. You can write again in a moment." |
| Done | "Handoff · Show message", closed | Works, draft and cursor where they were. The agent carries on below |
| Message opened | "Handoff · Hide message", the text below | Works |
| Several handoffs | One row each | Works |
| Failed | "Couldn't hand off: (reason). You can keep writing." | Works, draft kept. The row leaves with the next message |
| Long message you sent | Four lines, then Show more / Show less | Works |

- **Automatic and suggested** differ only in who starts it. A suggestion appears once its text is ready; nothing shows while it is being prepared.
- **Unsent text and attached files** stay in the composer through all states. Nothing is sent by itself.
- **Opened message:** on desktop in place, scrolling in its own area (as "Carried-over context" does today), so the thread doesn't jump. On the iPhone in a sheet, because the text can be many screens long.
- **Long messages:** the iPhone's rule on both, first four lines as laid out on screen. The desktop keeps its existing fade, the iPhone its "…". A message that fits has no toggle.
- **Not drawn, reuse today's:** loading earlier messages, and an earlier part that was deleted.

## What it replaces

| Today | In this design |
|---|---|
| Handoff card (title, source, state badge, text) on both devices | The row |
| Clear & start | Hand off |
| Start in new session, Edit first, Copy, Rewrite, Retry, dismiss (×) | Gone. Open question 1 |
| "Carried-over context" block above the composer | Gone |
| "Earlier part" fold with Open earlier part / Open an older part | The row, with the real messages above it |
| "Continued from … · View previous" on the iPhone | Gone |
| "Previous sessions" menu and the read-only view with Back to current | Gone for continued conversations. Still needed for old branched ones |
| Switching to another chat panel | The same panel stays |
| Handoff text as the first message of the new session | Behind the row |

Unchanged: the "Handoff: auto / suggest / off" control, `/handoff`, and the Hand off button in the context popover. My proposal: those last two start at once, because there is no card left to review.

## New concepts
| Concept | Asked for? | What it takes |
|---|---|---|
| Paused composer | Yes | A read-only state of the existing composer |
| One thread across sessions | Yes | See below; the large part |
| Folded sent messages on desktop | Yes | Small |
| Sending a message removes the suggestion | My proposal, replaces × | Small; it does what × does today |

## Notes for the developer
- **One thread is the hard part.** The transcript shows one session, and the desktop makes a new chat panel for each session. Scrolling back, search results, jump to message and delete must work across the chain, and the panel must survive the switch (cursor, uploads, a recording in progress). The iPhone transcript has the same limit.
- **Title:** the new session is created without a title today. Carry the old one over.
- **Pause from the box's record only,** never from a timer, on every device showing the conversation. Unlock on done or failed.
- **The pause can be long.** The box allows 120 seconds to write the message and one retry.
- **The message must outlive the handoff record,** which is pruned. Read it from the new session's first message.
- Remember which messages are unfolded while the conversation is open; rows are recycled when scrolled away. When folding, keep the top of the message in view.
- `readonly`, not `disabled`, on the textarea: focus and cursor survive. Announce start, done and failure once each in a polite live region.
- Native `<details>` for the row. Guides: `accordion`, `animate-to-intrinsic-sizes`, `accessibility`.
- Reuse: `EarlierPartFold` (row), `ClampedMarkdown` (fold look and labels), `StatusLogo` (running), `UserPromptClamp` (iPhone), the iPhone sheet.
- The time shows beside the row on hover, as on other rows.

## Questions (answered 25 December 2026)
1. May the extra card actions go (Start in new session, Edit first, Copy, Rewrite, Retry, ×)? Answer: yes, they go. The text can still be selected and copied, and Hand off can be pressed again.
2. Automatic handoffs can pause typing for a minute or more. Keep typing blocked, or allow typing and block only sending? Drawn as asked: blocked. Answer: blocked, as drawn.

## Checked
Rendered in Chrome at 1360 and 390 px, light and dark. Not checked: a real iPhone, a screen reader.
