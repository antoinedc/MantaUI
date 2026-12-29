# Following what you asked for: decisions, version 2

26 December 2026. **Proposal, no production code.** Mockup: `mockup.html` in this folder (one design, invented data).
The user chose option A of version 1, the list beside the conversation. Version 1, with the two other options and the history, is in git.

**28 December 2026, decided by the user:** the group for lines where nothing was moving is gone. Its name suggested something was wrong when the work was
usually ready and waiting to be tried. Finished work is Done, what only the user can do is in Needs you, the rest of what is idle
is in a folded "Waiting" with its reason, and Manta itself picks up lines nobody explained.

## Problem
Someone who gives Manta several things to do in one conversation comes back and can't tell where each one stands.
It worked if they can find the third thing they asked for, its state and its result, without scrolling the chat.

## What changed since version 1
| Change | Why |
|---|---|
| Options B and C are gone | The user chose A |
| Everyday labels | "The label needs to be very clear and not technical at all" |
| A line opens the work's transcript, with a text box | Asked by the user; replaces the summary panel and its Reply button |
| Internal steps are folded inside the ask | "From the main conversation point of view, you should only know what I asked for" |
| A question is answered where it came up, or from Needs you | The context is there |

## Rules
**The list**
1. Only the user's words create a line. When in doubt, no line. Nothing is picked before talking.
2. One ask = one line = one piece of work to open.
3. Manta's reply names the line ("Following", "Added to"), so a mistake shows at once.
4. "Done" exists only when Manta says so. No percentages, end times or step counts.
5. An open line with nothing running says why: what it waits for ("Waiting", folded) or what only the user can do ("Needs you").
   Manta asks about one that says neither, twice at most, then puts it to the user. Done lines move to "Done earlier" on the next
   visit, once seen.
6. Done follows how the project delivers: merged where merging into main is the delivery, live where the work must be live.
   Still wanting to try it doesn't keep a line open.
7. "Done since you last looked" comes first: it is what the user should see on opening the conversation. Then Needs you, Didn't
   finish, Running, Waiting and Done earlier. A folded title looks like the others (the user, 28 December).
   Waiting starts open when nothing is running, Done earlier when nothing waits either (the user, 29 December).

**What is internal**
1. Work started because of the user's words is the ask. Work started for any other reason (review, research, check, fix round) is internal to the ask that needed it.
2. The reason it started decides, never the agent's name or role: teams and their process belong to the user (`src/server/requests/README.md`).
3. An internal step is one folded line in the transcript, in plain words with its outcome. It opens in place, read only, one level deep.
4. It never shows in the list or in the main conversation, as a line, pill, card or message.
5. Its question becomes the ask's question. Its failure shows only when the ask itself can't go on.
6. Work with no ask behind it (a routine, the team's own) makes no line. It reaches the user only through Needs you.

**Inside a line**
1. It opens where the conversation was; the list stays. There is one text box on screen, and it says "To:" and the subject.
2. "Back to Manta", the project in the sidebar or Escape returns to the same spot. Unsent text is kept per line.
3. A message goes to the ask as a whole. Running: it is read at the next step. Finished or stopped: the work continues in the same transcript.
4. Several steps at once: one voice speaks for the ask. Running internal steps show as folded lines with the running mark. There is nobody to choose.
5. A question can be answered with a choice or in the user's own words. Asking something back leaves it open. Answering in one place settles both.

**What the main conversation shows**
- That an ask started, that it needs the user, and its result in one sentence with a link.
- When the user writes in a line: nothing shows in the main conversation (changed 28 Dec 2026; it was one quiet line, "… · You added a message", which read as the message being there too). Manta gets the message as a hidden note and doesn't reply to it.

## How to write a line
**Subject:** two to five everyday words, the user's own where possible. At most 32 characters, so it is never cut off. Name the thing, not the activity. It changes only when the ask changes.
**Second line:** one plain sentence, at most 45 characters. What is true now for the user. No agent, task, tool or file names.

| | Good | Bad |
|---|---|---|
| Subject | Slow calendar on phones | Investigate mobile calendar latency |
| Running | Found the cause, now testing the fix | Reviewer running tests, round 2 |
| Needs you: the question itself, short | What about berths that are already booked? | Input required |
| Didn't finish: what is in the way | 214 bookings have no email address | Failed: null key in 214 rows |
| Waiting: for what | The printer's delivery | Stale |
| Needs you: the action only the user can take | Paste the text on your profile | Pending user input |
| Done: what is different now | Opens in about a second now | Merged and deployed |
| Internal step: what, then the outcome | Checked by a second pair of eyes: two things to fix | Review round 1: changes requested |

If no good sentence is available, keep the previous one. Never fall back to a technical one.
The transcript is the real one, so its text can be more technical than the list.

## Less common cases
| Case | What happens |
|---|---|
| Manta did it itself (29% of real asks had no task) | The line goes to that spot in the main conversation. Writing about it there continues it |
| Asked in Manta's own chat | The line is in the project it is about; Manta answers where it was asked |
| Old work, transcript gone | A short summary of what came out, and the text box. The work restarts from the summary |
| Wrong grouping | Said in words, in the line or to Manta. The two become one; no filing control |
| Two asks wrongly in one line | Said in words the same way. Not drawn |
| A message can't be sent | It stays, with "Try again" |

## iPhone
Same content. The project page is the list, and a line opens full screen with Back named after where the user came from. Home shows Needs you with the same question card.

## New concepts
All are proposals unless marked asked.
| New | Why | What it takes |
|---|---|---|
| List of asks beside the conversation (asked) | State in sight while talking | New pane and the data below |
| A line opens a transcript you can write in (asked) | Context, and steering | Background sessions are read only for the user today, on both apps |
| Folded internal step, read only (asked) | The process stays inside | Its owner, a plain summary with outcome, its transcript |
| "To:" in the text box | Always clear who gets the message | Small, on the existing text box |
| "Back to Manta" | Return in one press | Small |
| Quiet line in the main conversation | Explains later results; Manta knows | A silent note to Manta, plus the line |
| "Following", "Added to" | A mistake shows at once | Replaces today's task pills |
| "Waiting", "Done earlier" | Asks that wait on something else, and finished ones | What the line says it waits for; folds |

Reused: question card, folded steps, text box with Stop, state colours and mark, Run again and Drop.

## What the design needs from the data
1. Per ask: subject, second line, state, last movement, the messages about it, and its main transcript.
2. Per piece of work: which ask it belongs to, or none, and whether it is the ask's own work or an internal step. Recorded at launch.
3. **Trap:** today a launch that names no request falls back to the most recent ask. That must count as "none".
4. One voice per ask. Simplest for the reader: one main session per ask that starts its own internal steps, continued for every fix and reopening. Today Manta's conversation often starts them itself, side by side. If that stays, the order and the ownership have to be recorded so the transcript can still read as one.
5. Per internal step: a plain line while running, a plain line with the outcome, its transcript.
6. Writing from the user into the ask's session: while running, when finished, and when the session is gone.
7. A question tied to its ask and its place in the transcript, settled once for all places.
8. A silent note to Manta that doesn't start a reply.
9. Internal results still reach whoever leads the ask, but aren't shown in the main conversation.

## Can Manta keep this list right?
Not with today's records: 28% of asks show as one clean line; the best automatic method reached 42%, on a smaller set. It may work if Manta writes the list itself. That is unproven, so it first runs hidden for three days. The bar to go on screen is 85%.
The hidden trial should also count internal steps that would have shown as a line. The target is none.

## Smallest first version
The list, opening a line, writing in it, folded internal steps, question in place, the quiet line. Overview and Sessions stay as a safety net.

## Open for the user
1. Does a line open in place of the conversation, with the list still visible? Recommended: yes.
2. Is one quiet line enough in the main conversation when you write inside a line? Recommended: yes.
3. Do finished lines move to "Done earlier" on the next visit, once seen? Recommended: yes.

## Not settled here
- Whether people trust the list needs a trial with the user who complained.
- Where a needs-you question with no ask behind it sits in the list.
- A page or review opening on the right would take the list's place (not drawn).
- Replies, results and grouping are canned in the mockup.

Guides used for the mockup: `accessibility`, `stack-drill-down`, `ime-safe-enter-submit`, `single-line-overflow`, `scroll-completion-effects`.
