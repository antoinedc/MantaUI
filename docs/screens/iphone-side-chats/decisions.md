# Side chats on the iPhone: decisions

28 December 2026. **Proposal, nothing built.** Mockup: `mockup.html` here (invented data, canned replies). Desktop design: `../asks/`; where the shipped desktop code differs, the code wins.

**Problem.** Away from the desk, someone who gave Manta several things to do can't see where each one stands, or write to just one of them. It worked if they find the third thing they asked for, and answer it, without scrolling the main chat.

## Rules
1. **The project page is the list.** Same groups, order and words as desktop. Waiting and Done earlier are folded with a count.
2. **A line opens full screen**, pushed on the stack. The title (whole, wrapped) and state stay above the conversation: that is how you know which chat you write in. The main chat shows the project's name and no state.
3. **Back is named after where you came from:** Home, the project, or Conversation. A push or a search hit opens the line over its project page, so Back is the project's name. If the line can't be found, today's destination opens.
4. **Unsent text is kept per line** while the app runs, not across an app restart. The text box also says "To:" and the title, as on desktop. A failed message stays in place with today's "Couldn't send — tap to retry".
5. **Main chat:** "Following" and "Added to" under Manta's reply, one finish sentence with a link. Task pills are hidden where side chats are on, except an Architect's proposals, as on desktop. Writing in a line shows nothing here.
6. **One stored question.** The same card on Home, in its line and in the main chat; one answer settles all, also in the user's own words. On the project page its row opens the line, as on desktop. A question with no line keeps today's card there, under Needs you.
7. **Seen** = a finished line was on screen, or was opened, with the app in front. The box stores it, so desktop agrees. It stays under "Done since you last looked" until you leave the project page.
8. **A line done in the main chat** opens the main chat at that message, with no second conversation.
9. **Handoff:** the line follows its live conversation. Today's "Handoff" row shows inside it; title, unsent text and Back don't change.
10. **Only the owning chat answers.** A side chat is never what "Conversation" or the talk bar opens, and isn't listed as the project's main chat.
11. **Side chats off, older box, or a list with no lines at all:** today's project page. An app that can't read the list never shows an empty one.
12. **Manta's own chat** has no list, as on desktop. A line asked for there is in the project it is about.
13. **Voice:** today's composer and recorder, bound to the line's conversation. A recording made in a line is sent to that line, also hours later or after a handoff.
14. **Old transcript gone:** what came out, and the text box.
15. **Offline:** the last list with its time, and today's banner; in a chat, today's "Connection lost". Opened offline, the app has no list to show: Home has only the banner and the talk bar. **Loading:** today's spinner.

16. **No clear, fork, delete, rename or session switcher** in a line, and so no actions menu or search in its bar: desktop has none there.

## Today's section and what it becomes (side chats on)
| Today | Becomes |
|---|---|
| Status sentence | Removed: it counts tasks, the list counts what you asked for |
| Needs you | The group "Needs you"; cards remain only for questions with no line |
| Now | Only running tasks with no line (a routine, the team's own), under the list. Absent when there are none |
| Waiting for a free slot, Next | Removed: a line says itself what it waits for |
| Earlier | Removed: finished lines are in Done earlier. A routine's report or page stays in Artifacts and Home's "Ready for you" |
| Conversation, Artifacts, Sessions, Files | Unchanged |

The phone can do this alone: a Now row whose task id is among a line's steps is left out. Earlier is only counts, which can't be split that way, so it goes. Cost: finished work with no line and no report is not listed on this page.

## Agreed with the technical spec
Spec: `docs/superpowers/specs/2026-12-28-iphone-side-chats.md`, section 17.
1. **List or Now and Earlier:** the list replaces both. Running work without a line shows under the list, in "Now".
2. **A line's question on the project page:** only its row, which opens the line at the card. Questions without a line keep today's card, in the same "Needs you" group. Never both.
3. **Main chat:** the "Conversation" button, as today. The project page has no talk bar; Home's talks to Manta's own chat, never to a side chat.
4. **Back after a notification or search hit:** the project's name, since the line opens over its project page.
5. **Seen:** only rows really on screen, or a line you opened. Folded rows don't count. A finished line stays in place until the page is left, also after opening another line and coming back.
6. **Internal step:** the existing pushed read-only screen (`ChatSubagentScreen`). It exists, a long transcript inside another scrolls badly on a phone, and the transcript list is where the app crashes. "What Manta passed on" is short and unfolds in place.

**Where this differs from the spec, and why**
- **The question also shows in the main chat.** The spec's P3 draws it only in a line. Desktop lists it in both, so P3 should too.
- **In a line the card has no "Say something else":** the text box under it does that.
- **One proposal exists** (below); the spec says none.
- **Agreed, with a limit to know:** a line that needs an action only the user can do (no question card) shows on the project page, not on Home or in the badge. The spec assumes desktop counts the same; it is not checked.
- **On a step's screen** desktop's note ends after "to read only": "Write below" would be wrong, there is no text box.

## Reuse
| Part | Swift |
|---|---|
| Page, titles, rows, cards | `ProjectPageScreen`, `HomeSectionTitle`, `HomeCard`, `HomeRow`, `HomeStatusLogo` |
| Folded groups | `HomeSectionTitle` as a button with a chevron (small change) |
| Question | `HomeNeedsSection`'s card, the same in a line and the main chat |
| Conversation, text box, voice | `ChatScreen`, `ComposerView` with its placeholder passed in, `VoiceOutbox` |
| Your messages, "What Manta passed on" | `UserBand`; the fold of `StepRowView` |
| Internal steps | `ChatSubagentScreen` |
| Handoff, offline | `HandoffThreadRow`, `HomeBanner`, "Connection lost" |
| Work with no line | `WorkLineRow`, `TaskSheet` |

New, because nothing fits: the line's title with its state; the "Following" link; the "It stopped here" card. All three exist on desktop.
Running uses the desktop's blue pulsing dot; `HomeStatusLogo` uses green today.

## Proposals, need approval
1. **The line's name on a Home question opens its side chat** (dashed in the mockup). Why: the card alone lacks context, and otherwise it takes two more presses.

New concepts beyond desktop: only this one.

## Not in the first version
Merging or splitting lines by hand (said in words, as on desktop), a list across projects, search inside lines, lines on the lock screen card.

## Mockup shortcuts
- "Say something else" on Home opens the line. The app keeps today's behaviour: it records in place.
- The talk bar's mic isn't drawn; it stays.
- Model picker, attachments, Artifacts, Sessions and Files are switched off. The main chat's own bar buttons (sessions, search, actions) aren't drawn; they stay.
- An answer typed in a line settles the card at once here; in the app Manta reads it and then takes the card down.
- The question sits at the end of the main chat; recording is a stand-in.

## Acceptance
**Project page**
- Same lines, groups, order and words as desktop for the same data; a title of 60 and a sentence of 90 characters show whole, also in large text.
- No piece of work appears both in the list and under Now; no question shows twice on the page.
- Finished lines move to Done earlier on the next visit, not during this one; desktop agrees.
- Side chats off or an older box: the page is unchanged.

**Line**
- Back from Home, project, main chat and push leads where its name says.
- Text typed in line A is there after visiting line B while the app runs, and never sent to B.
- No clear, fork, delete, rename or session switcher.
- A message or recording made offline reaches only its own line, once.
- Every state shows the desktop's closing words, card and placeholder.
- A handoff while it is open keeps the title, the unsent text and Back.
- "Show in the conversation" lands on that message, or says it couldn't be found.

**Questions**
- Answered in any place or on desktop: settled in all others. A late second answer says it is already settled.

**Main chat**
- Each link opens its line; a finish shows once; no task pill for a line's work.

**Accessibility**
- Targets 44 pt. A row is read as state, title, sentence, as on desktop. Opening a line puts VoiceOver on its title; Back returns to its row. Reduce Motion stops the pulse.
