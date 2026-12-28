# Failed-task recovery (#565): check before the switch-on

Code: `e4a8a35a10`, run on a throwaway machine with recovery on. **Switch on: no, one small fix first** (finding 1). Everything about picking up once passed.

## Finding 1 (blocks): the phone says "failed" while Manta is recovering

- **What happens:** a routine is cut off and a notification goes out at once: "Weekly mail bravo · failed", "timed out after 30 minutes". The app says "Recovering · Trying again at …" at that moment. If a question follows, a second notification goes out for it.
- **Evidence (measured):** the text above is what the server sent to the phone route (`server-lines.txt`, last line). All five cut-off routines sent one at the cut. No phone was attached, so this is the text sent, not a picture of it.
- **Where:** `notifyRun` and `notifyDecision` in `src/server/routines.mjs` don't look at recovery. This text predates recovery; the switch-on makes it wrong. The approved design lists notifications among the changed places and one notification per question.
- **Weighing:** likely (every cut-off routine, unless its notifications are "never") / a false alarm, no work lost / small fix.
- **What would pass:** with recovery on, a cut-off routine sends no "failed" notification while Manta is recovering it; the question still sends its own; a test covers both.

## Check 1: a cut-off routine picks up once

Each routine appends lines 1 to 10 to a file and was cut off by its time limit after line 6. Details in `facts.txt`.

| Case | Result | Evidence |
|---|---|---|
| "Send the 4", pressed in the real app | Pass | Lines 1 to 10, each once. The new round ran in the cut-off run's own session. One routine run, now done. One result in the project's chat. One question, closed |
| "Don't send them", pressed in the real app | Pass | Still 6 lines, last written 12:48. No new task, no message to the run. Read again 17 minutes after the answer |
| Server killed (`kill -9`) right after the answer | Pass | Same results as "Send the 4". The file had 6 lines at the kill, 10 when the server was back |
| Plain appends, no counts printed | Pass | "Some may have gone out. Run it again?", "Don't run it" recommended. Nothing was written while it waited or after "Don't run it" |
| Extra: an ordinary task, cut off | Pass so far | Continued by itself in its own session, no line repeated. Not followed to its end |

Limit of the restart case: the rest had already been handed to OpenCode when the server died, and OpenCode kept running. A crash between saving the answer and starting the rest was not hit.

## Check 2: pictures

In `docs/reviews/evidence/2026-12-25-recovery-switch-on/`, 1440 px wide, from the real server.

| Place | Picture | Reads |
|---|---|---|
| Chat line | `1-recovering-chat.png` | "recovering" |
| Task panel | `2-recovering-task-panel.png` | "Recovering", "Trying again at 01:27 PM" |
| Sessions | `3-recovering-sessions-set.png` | "Recovering" |
| Seats | `4-recovering-seats-set.png` | "Recovering" |
| Routine's page | `5-`, `10-`, `13-` | "Recovering", "Waiting for your answer", then "Report ready" |
| Overview, Home, Routines list | `6-`, `7-`, `11-` | as designed |
| Question with "why" open | `8-question-why.png`, `9-question-why-plain-dark.png` | "6 of 10 went out. For the other 4 there is no record either way." |
| After the answers | `12-after-send-the-4.png`, `14-after-dont-send.png` | "Answer sent · “Send the 4”. Manta is acting on your answer." |

**Set by hand:** in pictures 3 and 4 a real cut-off task was marked as Dev's in the test server's records, because those pages list only tasks given to a team member. Its recovery state is real.

**Decision count:** correct. 4 open: Home said 4, each project 1. After an answer the project page kept the old count for up to 7 seconds, then dropped it.

No text is cut off or overlapping, and no pictured page says "failed".

## Minor, not blocking

- The project page says "Nothing is running or waiting." above an open question (picture 8).
- The panel shows "Reason: reached its time limit" and "To try again, continue this job (…)" while Manta is already retrying (picture 2).

## Scripted or changed for the test

- The model was scripted (`scripted-model.mjs`), including its answer to "what already went out". This checks the mechanism, not how well a real model judges.
- The time limit was 10 minutes instead of 30, so "timed out after 30 minutes" beside "10m 20s" comes from the test. The wait before the retry was the real 15 minutes.
- The desktop app ran in a browser with a stand-in for the desktop shell. Sign-in was off.
- For the notification text, one log line was added on the test copy.
- A first set of four routines finished by itself at the limit, because the script carried on after its wait was killed. The script was fixed and four new routines were used; the first set isn't counted.
