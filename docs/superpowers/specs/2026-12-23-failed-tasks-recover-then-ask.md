# Failed tasks: recover, then ask

Status: design for approval. The direction (A, "Recover, then ask") is the user's choice; everything marked "proposal" is not approved.
Mockup: `docs/screens/failed-tasks/mockup.html` (four cases, today and after, desktop and phone width, light and dark).
Background: `docs/reviews/2026-12-22-fix-design-failed-tasks-recover.md`.

## Problem

The user sees a red "Failed" and can't tell whether Manta is dealing with it or needs them. Seven failures with one cause look like seven problems. It works when every failure is either being handled, and not shown as failed, or is one question the user can answer without opening a task.

## The rule

1. While Manta handles a failure, the task is **Recovering**. It counts as running and as failed nowhere.
2. When Manta can't fix it, there is **one question** in Needs you. The project is then "1 decision needs you".
3. A step that may already have sent, published or deployed is never repeated without the user's answer.

Every failure is in one of these two states, or finished. None is silently dropped.

## What the user sees

| State | Task row | Project pill and logo | Home | Routines | User can |
|---|---|---|---|---|---|
| Recovering | Under Now, blue logo, "Recovering · {what}" | On track, blue | "{n} running" | "Recovering" | Nothing needed; open the task |
| Asks you | Not under Now; in the question | "1 decision needs you" | Question card, "1 decision needs you" | "Waiting for your answer" | Pick, type, dismiss, open the context |
| Answer sent | Starts, or closes | Follows the work | Confirmation line, then gone | "Running now", or "Today: stopped" | Nothing needed |
| Dismissed | Task stays open, not running | Follows the other work | Question gone | "Today: stopped" | Ask for it in chat |
| Running again | Normal row | On track | Normal | "Running now" | As today |

The task's history keeps the facts in grey ("Cut off by a restart", 15:39). A project with only a recovering task is On track, not Quiet.

## Exact texts

Recovering, after "Recovering · ":

- "Picking up where it stopped"
- "Trying once more"
- "Trying again at {time}"
- "Waiting for a free slot"
- "Checking what already went out"
- "Manta is looking into it"
- "Manta is acting on your answer"

On phone width this line wraps; it is never cut.

Questions follow one shape: what failed, why, then the question. The first option is the recommended one. "Something else" and "Dismiss" are today's.

**Folder gone (grouped)**
- "7 routines can't start: the folder their chat runs in was deleted. Run them from the project's main folder?"
- About: the first three tasks, then "and 4 more".
- "Use the main folder" (recommended): "All 7 start now, and their next runs use it too."
- "Pause the 7 routines": "Nothing starts until you turn them on again in Routines."

**Refused by the provider**
- "Claude's safeguards blocked this security audit twice. Run it on another provider's model?"
- "Use {model}" (recommended): "The audit starts again on {provider}'s model." The model must be one this box can run now, from another provider. With none, this option is left out.
- "Drop the audit": "#58 closes without a result."

**May already have sent**
- "The daily outreach was cut off while sending. 6 of 10 emails went out; the other 4 may have too. Send those 4?"
- "Don't send them" (recommended): "Nobody gets the same email twice. The next send is tomorrow at 15:00."
- "Send the 4": "Up to 4 people may get the same email twice."
- When the counts aren't known: "The daily outreach was cut off while sending. Some emails may have gone out. Run it again?"

**After the answer:** "Answer sent · "{answer}"." plus what happens now, for example "Manta starts the 7 routines now." Sending, send errors and "Already settled" keep today's texts.

## When Recovering becomes a question

The first line that applies wins.

| What happened | Manta first | Asks |
|---|---|---|
| May already have sent, published or deployed | Checks, repeats nothing | When the check can't tell, after 10 minutes at most |
| Only the user can decide (folder, sign-in) | Nothing to try | Right away |
| Provider refused the content | Tries once more | After the second refusal |
| Cut off by a restart | Resumes once | If it is cut off again and Manta can't continue it |
| Stalled, out of time, never started | Tries after 15, 45 and 120 minutes, as today | When the tries are used up and Manta can't fix it |
| Plan limit reached | Waits for the reset, shown as Waiting, as today | Never |

- If it isn't known whether a step went out, treat it as "may already have".
- Recovering lasts 4 hours at most, then it asks. The 10 minutes and 4 hours are proposed values.
- If the check settles it, there is no question.

## Grouping

- Same project, same cause and same fix: one question. For a missing folder, the same cause means the same folder.
- A later failure with that cause joins the open question. The count changes, with no new notification. A choice the user has already made in the card stays.
- One answer applies to every task in the group, including those that joined before it was sent.
- If the answer fixes only some, a new question names what is left and never offers the failed option again.
- After Dismiss, those tasks don't ask again. A later scheduled run that hits the same cause does.

## Existing, changed, new

- **Reused as is:** the question card, its context panel, Send and Dismiss, the confirmation line, task rows, logos, and the decision notification.
- **Changed:** the Failed project state, its logo colour and its counts go. So do the red rows, the "Failed" filter in Routines and the "checks failed" notification.
- **New, asked for:** Recovering; one question covering several tasks (today a question is about one item); questions about a failure reaching the user (today they go to the project's lead); choosing another provider's model as an answer.
- **New, needed to keep the promise:** a check for what already went out; routine runs resuming after a restart (today only handed-off tasks do); a readable cause for each failure.

## Open questions

1. **Switch to the project's main folder without asking?** Recommended: yes. In the real case the main folder still existed, so Manta could have fixed it. The question then appears only when that folder is gone too.
2. **Is 4 hours the right limit for Recovering?** Recommended: yes. Today's three tries take 3 hours, plus one for Manta to look.
3. **One cause across several projects, such as a lost sign-in: one question or one per project?** Recommended: one, on Home. Not drawn.
4. **Remove Resume, Run again and Drop from failed rows?** Recommended: yes. The answers replace them.

## Proposals, not drawn

- A line in the daily summary saying what Manta recovered by itself.
- Remembering an answer for next time, such as "always use the main folder".

## For the build

- Surfaces: Home, the sidebar, the project overview and its status explanation, Activity, the task panel, Routines, notifications. The iPhone app reads the same states and needs its own pass.
- Failures already on the box at the update must move to Recovering or a question by themselves.
- Accessibility: the logo is labelled "Recovering" and the word is always written, so colour is never the only sign.
- Web guides used: `size-aware-styling`, `dialog`, `dark-mode`, `accessibility`.
