# Following what you asked for: options and decisions

26 December 2026. **Proposal, nothing approved, no production code.** Mockup: `mockup.html` in this folder (three options, one switch, invented data).

## Problem
Someone who gives Manta several things to do in one conversation comes back and can't tell where each one stands. The session list used to answer that; the Overview answers "what is the team doing?" instead.
It worked if they can find the third thing they asked for, its state and its result, without scrolling the chat or opening a session.

## What the history says
| Tried | What fell short |
|---|---|
| One sidebar row per session (until 10 Dec) | A place for each piece of work, but one row per run and nothing ever left: 28 rows in one project, 26 finished |
| Topics (10 to 18 Dec) | 124 in 7 days in one project, 121 with one message of the user's or less, 22 titled by filler |
| Overview and Activity (since 19 Dec) | Built on tracker items: 693 new in 7 days in one project, 37 filed for the user; one ask spreads over 5 to 9 items |

**One correction to the brief.** It says every attempt used a machine unit. Topics were designed as the user's unit ("one piece of work or one subject", `consolidated-work/rules.md`). They failed on three rules:
1. A topic was created when work was launched, and attached to whichever message was being answered.
2. "When in doubt, it makes a topic."
3. A topic was also a filter and a place to file messages, so it had to be picked and managed.

So "one line per ask" is not enough by itself. The rules below are what differ.

## Rules shared by the three options
1. **Only the user's words create a line.** Never a launch, a routine, a result or another agent.
2. **When in doubt, no line.** Manta's reply names the line it made or added to, so a miss shows at once.
3. **Nothing is picked before talking.** Reply attaches one ask to one message, then lets go.
4. The line shows state, one sentence on where it stands, the result, and the messages about it. Tasks and runs are folded under "How it was done".

| Case | What happens |
|---|---|
| Quick question, "keep going" | Nothing is created |
| Several asks in one message, typed or spoken | One line each |
| Change of direction | Same line, renamed; the open line says what changed |
| Answer from Needs you | Added to its line |
| Work the team or a routine started | No line; it reaches the user only through Needs you |
| Failure Manta can't fix | Under Needs you, "Didn't finish", with today's Run again and Drop (keeps the 23 Dec rule: a failure being handled isn't shown as failed) |
| Forgotten ask | "Not moving", amber; never leaves by itself |
| Done | Stays until seen, moves to "Done earlier" on the next visit; a reply reopens it |
| Wrong grouping | Two lines for one thing, or one line for two. Reply in words ("this belongs with…"); no filing control |

## Options
| | A · Beside the conversation | B · Inside it | C · On the Overview |
|---|---|---|---|
| Where | List to the right of the chat, always in sight on a wide window | One living card per ask; moves to the end on news; a count above the text box finds any card | Asks replace the task rows of Activity; today's side panel opens them |
| Reply | Same text box, ask attached | Same text box, ask attached | Text box in the panel (exists for sessions) |
| Phone | Project page is the list; a count on top of the conversation leads to it | Cards in the conversation; project page as today | Project page is the list |
| Could remove | Overview and Sessions tabs (five tabs become three) | Task pills in the chat | Activity's task rows, later the Sessions tab |
| Weak spot | Needs width | A wall of cards in a busy week; a wrong card sits in what you read | Seeing and saying are on different tabs |
| A wrong grouping costs | One extra line | Clutter in the conversation | Damage to a screen the user likes |

## Recommendation: A
It gives back the one good thing about the session list, a place for each piece of work in sight while you talk. Drop B. Keep C as the fallback if a side list is not wanted.

**Smallest version:** the list, opening a line, jumping to the message, Reply. Nothing removed, so the Overview stays as a safety net. If the replay on real data fails, build none of the three.

**Later, if approved:** remove Overview and Sessions. Needs you, results and running work are in the list; agents' sessions open from "How it was done"; old side chats go under "Done earlier"; routine reports stay in Routines and Artifacts. Not drawn yet: where a needs-you question with no ask behind it sits in the list.

## What each option needs from the data
| | A | B | C |
|---|---|---|---|
| A short title per ask, and the message it came from | Yes | Yes | Yes |
| New, follow-up or nothing, decided per message | Yes | Yes | Yes |
| Every task tied to an ask, or to none | Yes | Yes | Yes |
| State, result sentence, time of last movement | Yes | Yes | Yes |
| All messages about an ask | Yes | Yes | First message is enough to start |
| Precision and delay | A wrong line is tolerable; seconds | Highest; at once and in the right place | A minute late is fine |

- **Exists:** request records with a title, their source messages and a new / follow-up reading (`src/server/requests/`); the last-looked time per project; tasks with their items.
- **Trap:** when a launch names no request, today's tracking falls back to the most recent ask. That is the topics mistake again. A task tied that way must count as "no ask".
- **Bars I suggest for the replay** (my judgement, not measured): at least 9 of 10 asks have exactly one line; no line titled by filler; no line without words from the user; about 25 lines at most in the busiest week.

## New concepts
All are proposals; the user asked for better tracking, not for these controls.
| New | In | Why | What it takes |
|---|---|---|---|
| The ask as a visible line | All | The user's own unit | The data above |
| List beside the conversation | A | State in sight while talking | New pane, reuses Activity's rows and the task panel |
| Reply, with the ask attached to the message | A, B | Certain delivery to one piece of work | Quote exists; the attachment is new |
| Reply box in the task panel | C | The same | The session view has this box |
| "Following…" and "Added to…" under Manta's reply | A, C | Shows a wrong grouping at once | Replaces today's task pills |
| Ask card that moves on news; count above the text box | B | Finds a card without scrolling | New |
| "Not moving" | All | A forgotten ask stays visible | A rule on last movement |
| "Done earlier" | All | Where finished lines go | A fold; no new screen |

## Research
- **Claude Projects** (docs read 26 Dec 2026) is the closest product: one conversation, a pane beside it with threads grouped by state. Small questions are answered in place, several asks in one message are split, wrong routing is fixed in words. A message in the main conversation reaches a thread only when it is matched; a direct reply always does. [Docs](https://code.claude.com/docs/en/projects)
- Its pane lists threads, not asks. Community search excerpts mention buried results, too many threads and threads closed too early; those posts could not be opened, so they are leads only.
- Reused from the library: when work counts as done (15 days old), clearing finished work (15 days old).

## Open for the user
1. Does the list live beside the conversation? Recommended: yes.
2. Do finished lines leave on the next visit, once seen? Recommended: yes.
3. Can the Overview and Sessions tabs go later? Recommended: yes, once the list has proved right.

## Not settled here
- Whether people trust the list needs a trial with the user who complained.
- Manta's answers, the new-or-follow-up decision and the results are canned in the mockup.
- Artifacts, Sessions and File explorer are not drawn. When a page or a review opens on the right, it should take the list's place while open (not drawn).

Guides used for the mockup: `dialog`, `ime-safe-enter-submit`, `scroll-completion-effects`, `single-line-overflow`.
