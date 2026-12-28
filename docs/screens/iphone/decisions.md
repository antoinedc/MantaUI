# The iPhone app: decisions note

23 December 2026. The direction is decided; the new controls are not approved yet. Nothing is built. Mockup and reasoning: `proposal.html` in this folder.

## The problem
You are away from your desk. A task has stopped on a question, you want to know whether anything is stuck, or an idea needs handing over. Today the app opens on a list of sessions, and only permission requests can be answered from a notification.
It worked if a question is answered in seconds, and if nothing you said is ever lost.

## Decided by the user, 23 December 2026
1. The app opens on Home (direction A), with a bar for talking or typing to Manta. Directions B and C are closed; C's one-by-one pass through questions is not in the first version.
2. An overview across all projects on the lock screen, as a live card. The user's words: "I meant lock screen widget, like progress update". Notifications stay. Confirmed on the drawn card, with one correction: "yes, but this looks too crowded". Version 6 cut it down; the user then said "overall it's fine", so the card counts as accepted.
   Dropped: the Home Screen widget of the previous version (N14), because the user meant the lock screen.
3. A waiting voice message sends itself when the box is back, even hours later. This changes a July rule. Typed messages still wait for Retry.
4. Voice starts without a live call: safe dictation, then spoken replies (since version 7: the reply read as written).
5. All seven items listed on the page leave the phone.
6. "Failed" is no longer a status. A failure Manta is handling shows as "Recovering" and isn't counted as failed. One it can't fix becomes a question in "needs you".
7. Same content as the desktop. The user's words: "there needs to be consistency between [...] the content that you see on mobile and the content that you see on desktop". Rule: the phone never shows content the desktop doesn't have. Same text, same name, written once by the box. Only the layout differs.
8. Out of the first version: "Go through them" (N4) and the Listen button.

## Still open
1. `same-summary`: is this the right shared summary? Recommended: yes. See below.
2. `new-list`: is the shorter list right to build? N2, N3, N5, N7, N8, N9, N12, N13, N15. Recommended: all nine.

## One summary, the same on both (version 7)
Whoever finishes the work writes its summary once: a report has its summary, a task has its Result.

| Thing | Desktop today | Phone |
|---|---|---|
| Routine's report | Title, unlabelled summary (up to 400 characters), report, problems. `work/RoutineReportPage.tsx` | The same. N10 "In short" is gone |
| Report or page an agent made | No summary; the Context panel says what it is and why. A "what changed" text per version was merged on 23 December (#2197); the phone shows that same text. `work/ArtifactPanels.tsx`, `work/PagePanel.tsx` | The same, without the Context panel |
| Finished task | "Result", up to 300 characters. `work/taskPanelView.ts` | The same |
| Change to merge | A question with Merge and Don't merge, no summary. `src/server/agentMerge.mjs` | N12: the task's Result under the question, new on both |

- **For N12, use the Result of the run that made the change.** The task's newest Result may be the reviewer's ("Review passed"). No Result: the question stays as it is today.
- **Spoken replies (N3) read the reply as written.** The separate short spoken text is dropped, because only the phone would have it. Kept because the user chose spoken replies and it adds no text. Stop stays, because something is still spoken.
- **Left the new list:** N4 (dropped), N1, N10 and N11 (the desktop has them).
- **Also brought back to the desktop's words:** Home's lines, the project sentence, Earlier, Ready rows, answered questions, page notes. Removed: the "Checked" list on a change, the closing sentence on Home, the overnight line in the conversation, the extra rows under Manta's answer.
- **"Recovering" is not on the desktop yet** (it says "failed"). Both must change in the same release.

## The lock screen overview
Apple's name: Live Activity, with its Dynamic Island forms. One card for all projects, never one per task.

**Content:** the same three things in every state, in three text sizes at most and without dividers.
1. Headline: what needs the user, else what is ready, else "Nothing needs you".
2. One line: tasks running, and finished since the user last looked. This is the progress across all projects.
3. One row: names of the busy projects in Home's order. A question mark needs the user, a check is ready. Names that don't fit become "5 more". Quiet projects are not on it.

No model writes any of it.

**Removed in version 6, all one tap away:** the question's text (the notification has it), task names, step bars and "4 of 6 steps", counts per project, waiting counts, the name of finished work, a logo per project, the divider, the second and third row.

**Considered and left out:** one progress bar for everything. The number of tasks grows during the day, so the bar would move backwards.

**When it is there**
- Starts silently when Manta is opened and something is running, waiting or needs the user.
- Opening Manta again replaces it with a new one, so the eight hours start again.
- Leaves 15 minutes after nothing is running, waiting or needs the user. New work in that time keeps it.
- Swiped away: stays away until Manta is opened the next day.
- Not started from the server: Apple requires an alert for that, and the phone would light up for nothing.
- No new setting. iOS can switch it off per app.

| State | Headline | Line | Row |
|---|---|---|---|
| Work running | Nothing needs you | 8 running · 9 finished | Atlas, Harbor, Beacon |
| A question | 2 decisions need you | 8 running · 9 finished | ? Atlas, Harbor, Beacon |
| Something finished, until it is opened | 1 ready for you | 8 running · 10 finished | ✓ Quarry, Atlas, Harbor, Beacon |
| Nothing left, for 15 minutes | Nothing needs you | Nothing running · 9 finished | none |
| After eight hours, up to four more | Stopped updating at 17:41 | Last known: 8 running | last known, grey |
| No news for 30 minutes | No news since 9:38 | Last known: 8 running | last known, grey |
| Eight busy projects | 2 decisions need you | 11 running · 9 finished | ? Atlas, Mesa, Lumen, 5 more |

Waiting and recovering projects are in the row without a mark; Home says which is which. Large text shows fewer names. Hidden previews change only the notification: the card has nothing private on it.

**Dynamic Island:** small: logo and one number (question mark and count, check and count, or tasks running). Beside another app's card: logo over the number. Touch and hold: the same three things, always black.

**Notifications:** the question's notification is the only buzz. The card changes silently and never uses its own alert.

**Taps:** the whole card is one target. With a question it opens that question, else the finished work, else Home. No answer buttons; the notification has them.

**Facts from Apple** (read 23 December 2026):
- Live for up to 8 hours, then ended by iOS. Up to 4 more hours on the lock screen. Height above 160 points may be cut off. Data up to 4 KB. A person can swipe it away or switch it off. [Source](https://developer.apple.com/documentation/activitykit/displaying-live-data-with-live-activities)
- A server can start it, but the message must include an alert. Urgent updates count towards an hourly allowance; the page gives no number. Low-priority ones don't count. An update may never arrive, so a card can carry a time after which it is old. [Source](https://developer.apple.com/documentation/activitykit/starting-and-updating-live-activities-with-activitykit-push-notifications)
- Low priority is sent with the phone's battery in mind. [Source](https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns)
- Meant for things with a clear start and end, up to eight hours. Prefer one card for several events. Don't send a notification and a card alert for the same thing. After the end, 15 to 30 minutes is usually enough. [Source](https://developer.apple.com/design/human-interface-guidelines/live-activities)
- The switch is in Settings, Apps, the app, Live Activities. [Source](https://support.apple.com/guide/iphone/access-features-from-the-lock-screen-iphcd5c65ccf/ios)

**What it takes:** an add-on to the app, a short overview from the box, and a new kind of push in the push service (today it only sends notifications). The box ends the card shortly before eight hours, so the last words are ours, and sends a low-priority sign of life so the card can tell when it is old.

## Earlier decisions
**Changed on 23 December:** session list as first screen; failed messages never sent again by themselves (for voice messages).

**Would change, not asked separately:** terminal as first class (kept in full, one level deeper).

**Still holding:** your messages as full-width bands, as in today's app; no tab bar; native glass on bars only; one accent action per screen; box setup on the desktop; agents' sessions read-only; no per-session mute; the phone takes its colours from the desktop; no app-side guessing of spoken commands.

**Live voice call:** built 18 August, hidden the next day, removed 4 December with the feature it belonged to. The October iPhone plan left it out. This proposal does not bring it back.

**Spoken-command mode:** removed 13 August for dictation only. The commit gives no reason beyond that; the voice notes say not to reintroduce it.

## Reused
The report page, the merge question, the task's Result, Home, the decision card, status words and logo states, the project summary, artifacts, notification rules, the autonomy levels, today's voice recorder and transcription, the notes the box keeps on pages.

## Facts from the code that shaped this
- A phone call or audio change during a recording deletes it. So does a failed upload. If only the transcription fails, the box keeps the audio and offers Retry.
- The box sends answer choices with a question's notification, but the app only registers buttons for permissions.
- The push service sends notifications only. Updating a live card needs a change there.
- Tasks report steps only sometimes, and the number of steps can grow while they run.
- Questions don't say what kind of action they are about. The "tap after a spoken yes" rule needs that.

## Assumptions
- The ranking of phone jobs is judgement; no usage numbers were available.
- Four seconds to fix a wrong word is a starting value to test.
- Costs are estimates; the arithmetic is on the page.
- 15 minutes before the card leaves, 30 minutes before it counts as old, and "the next day" after a swipe are starting values.

## First step for @dev, once approved
Useful in today's app too:
1. Keep a recording on the phone until the box confirms it has it, through calls, audio changes, failed uploads and restarts.
2. Show the heard words with Fix and Don't send before they go.
3. Give question notifications their answer buttons and a text reply, and show an error if the answer didn't arrive.

Done when a call during a recording leaves a playable message, turning the network off and on delivers exactly one copy, and a question can be answered from a locked iPhone.

## Not checked
How late low-priority updates to the card are on a real iPhone, how many urgent ones an hour are too many, whether replacing the card is invisible, and whether the alert Apple requires for a remote start can be silent. The app was not run (no iPhone here). Recording from the Action button on a locked phone, battery use, recognition of project names and Manta's answer time all need a real device.
