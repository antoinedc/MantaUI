# Side chats on the iPhone: technical spec

28 December 2026. Code read at `2cc6fce3`. **Approved by the user on 28 December 2026, with the mockup.** No iPhone release without the user's word. Screens and layout rules: `docs/screens/iphone-side-chats/` (`mockup.html`, `decisions.md`); on layout they win.
This is part "E (iPhone) later" of `2026-12-27-asks-part-2-build.md`. "iPhone app" is the native app in `mobile/native/`, not the mobile web page.

**In one paragraph.** The box already sends almost everything: the list, the change event, "seen", the question cards and the marks on passed-on messages. The phone ignores all of it. The phone gets one new store that reads the list, and opens a line in the chat screen it already has, without a window. The box gets three small additions: a capability id, a read that says which line a conversation or question belongs to, and the conversation of each internal step. A line is known by its ask id everywhere, because that id survives handoffs and merges are resolved by the box. No push-service change.

Marks: **[code]** traced, **[assumed]** not verified.

## 1. What phone users see today with side chats on
1. **Manta's brief looks like the user's own message.** The box marks it (`info.askManta`, `src/shared/opencodeV2.mjs`), but the phone's message type has no such field and drops it. [code] Wrong today, and the only finding worth fixing before the rest (brief P0).
2. **Side chats come and go in Sessions.** A conversation without a window is listed only while it runs, waits on a prompt or has just ended (`sessionStatus.mjs`). Opening it makes the box create a window; sending from it makes that window permanent (`sessionMaterialize.mjs`). Not shown for projects living in the agents' shared workspace, where the phone lists windows only. [code]
3. **A side chat's question has no card in the chat on the phone.** The phone's chat screen never reads `agents:questions`; the card is on Home and the project page only, and can be answered there. [code]
4. **A plain notification from a side chat opens it titled "session"**, with no project. A question's notification opens Home with the card. Both work. [code]
5. **A finish sentence shows as ordinary text**, without a link to the line. "Following" and "Added to" don't show. [code]
6. **The main chat is safe on the phone.** The phone never chooses it: it asks `agents:open-project-chat`, and the box skips working conversations (`ledChatsByActivity`, `c.askWork`). [code] One other route, the project's designated conversation, is not covered by that check; the desktop task "side chat replies go only to the right chat" owns it.

## 2. Gaps
| Phone needs | Box sends today | Missing | Smallest change |
|---|---|---|---|
| Know the box has side chats | Nothing | An id | `side-chats-1` |
| The list | `asks:list {project}` | Nothing | None |
| Seen | `asks:seen {ask}` | Nothing | None |
| Change event | `asks.changed {project}` on `/events` | Phone doesn't subscribe | Phone only |
| "Following" / "Added to" | `filed` in the list | Phone doesn't read it | Phone only |
| Finish sentences | A message with `info.askDone {ask, title}` | Phone drops the field | Phone only |
| Passed-on messages | `info.askFrom`, `info.askManta` | Phone drops both | Phone only |
| Which line a notification or conversation is about | Only by reading every project's list | A lookup | `asks:find` |
| An internal step's transcript | `runs[].id`, a task id | Its conversation | `runs[].sessionId?` |
| A line's question | `question.id` in the list; the card in `agents:needs-you` | Nothing | None |
| Folder of a conversation with no window | `open.cwd` | Nothing | None |

### Box contract (all additive)
- **`side-chats-1`** in `BOX_CAPABILITIES`: `asks:list`, `asks:seen`, `asks.changed` and the two items below. It says the box can, not that a project has it on.
- **`asks:find {sessionId?} | {question?}`** answers `{project, ask, messageId?} | null`. By conversation it uses `askOfSession`, which already follows handoffs and merges; by question it uses the card's link. `null` when side chats are off for that project or nothing matches. No model call, no transcript read. `messageId` is set for a line done on the spot, which opens the main conversation there. Failures use the same safe sentence as `asks:list`.
- **`runs[].sessionId?`**: the task's `childSessionID`. Absent: the step shows but doesn't open.
- **Rejected:** putting the ask in the push `target`. A merge would leave a stale id in delivered alerts, and Home, search and old alerts still need the lookup.

## 3. A conversation without a window
| Thing | On the phone today | Rule |
|---|---|---|
| Load, send, Stop, model, live text, permissions, waiting messages, voice sending | By session id | Unchanged |
| Slash-command list, file mentions | From the window's folder | Use `open.cwd` |
| Attachments | Uploaded under `projectName`, empty here | Use the main conversation's workspace, as desktop does; asked once, on the first attachment |
| Prompt history | By window | Key by ask id |
| Clear, fork, delete, rename, session switcher | Need a window; clear answers "session's window not found" | **Not shown** in a line. Desktop has none there |
| Title | Window name | The line's title |
| Making a window | `sessions:materialize` from a Sessions row | Never from a line |

**Which id is held**
- **Navigation, drafts, history, links: the ask id.** New route `line(project, ask)`.
- **The transcript: `open.sessionId`, read once when the screen opens.** After that, the chat follows a handoff by itself (`thread:get`, `ChatSessionStore.move`).
- **Trap.** The list will also start naming the new session. Passing that changed id into `ChatScreen` rebuilds it: with no window it can't see that both ids are one conversation (`onChange(of: sessionId)` compares window thread ids), and the draft is lost. So a line's screen never takes a new session id from the list.
- **Handoff in progress:** messages queue on the box (`handoff-queue-1`), as in any chat.
- **Drafts:** unsent text is kept per ask while the app runs, as on desktop. Not across an app restart.
- **A merged line:** its id is gone from the list. The phone asks `asks:find` with the session and shows the surviving line's title.

## 4. The main chat, Sessions and search
- The phone keeps asking the box for the main chat. A line's screen is never opened as `isProjectConversation`, and never recorded in `ProjectConversations` or as a recent session.
- **Any door leads to the line.** A Sessions row without a window, a search hit, a notification: the phone calls `asks:find` first; a match opens the line, else today's behaviour. This also stops windows being made for side chats.
- **Rows with a window already made** open the line too. They stay in Sessions until closed.
- Sessions still lists running side chats, as desktop's does [assumed]. Hiding them would be a separate box change for both.

## 5. Notifications
| Notification | Carries today | Tap on the new app |
|---|---|---|
| `notify` from a side chat | `sessionId` | `asks:find` by session, then the line |
| A line's question | `target {kind:"decision", key}`, `sessionId`, answer buttons | `asks:find` by question, then the line at its card; no line: Home with the card, as today |
| Permission in a side chat | `sessionId`, buttons | As the first row |
| Artifact, failure | `target` | Unchanged |

- **After a handoff** the old session id still finds the line, since the lookup follows the chain.
- Lookup failed or box unreachable: today's destination, never nothing.
- An alert for the line on screen shows silently, as for any chat on screen (`visibleSessionID`).

## 6. Questions and the badge
- One stored card, one answer path: `AnswerSender` and its saved record (`2026-12-25-iphone-answers-one-record.md`). The line and the main chat show the **same card** as Home, matched by `question.id` with the decisions of `agents:needs-you`; desktop also lists it in both chats. Several cards, one record: an answer in any settles all, offline included. On the project page a line's question is only its row, which opens the line; a question with no line keeps today's card there. Inside a line and the main chat the card has no "Say something else": the text box does that.
- Answered on desktop: `taskQuestion` and `asks.changed` arrive, both re-read, the card goes.
- **Badge:** unchanged, the box's own count (`box.needs`). A line in Needs you **without** a card (an action only the user can do) isn't in that count on desktop (`needsCounts.mjs` counts cards, changes, reviews, chat questions and tracker holds) [code], so it isn't on the phone either. The phone never adds its own lines to the badge.

## 7. Seen
- A done line counts as seen when its row has been on screen with the app in front, or when it is opened. Sent once per visit; a failure is retried next time it is visible.
- **A visit** lasts as long as the project page is in the navigation stack. Opening a line and coming back is the same visit, so the line stays under "Done since you last looked". It must follow the page model's life, not `onDisappear`, which also fires when a line is pushed over the page. Another device marking it seen doesn't move it during the visit.
- Sending the app to the background doesn't end the visit; leaving the page does.

## 8. Compatibility
| Case | Result |
|---|---|
| New app, older box | No `side-chats-1`: no list, no lookup, today's app |
| Older app, newer box | Section 1. Nothing breaks: new fields and `asks:find` are ignored |
| Side chats off for the project | `{enabled:false}`: today's project page |
| On, but no lines yet | Same as off, as on desktop |
| Turned on while open | Shows at the next read (foreground, reconnect or change). The box sends no event for the switch |
| Turned off while a line is open | The conversation stays usable; its state mark goes; Back leads to today's page |
| A state the app doesn't know | Listed under Waiting, as on desktop |

## 9. Offline, reconnect, cost
- **Offline:** the last list stays, under the existing "Can't reach your box" banner. Nothing is written to disk in this version; a cold start offline shows no list. Sending follows today's chat rules.
- **Re-read** on opening the page, `asks.changed` for that project, reconnect, and return to the foreground. One read at a time; events during a read cause one more, as `HomeModel.load` does.
- **Size:** 295 bytes a line, 66 per filed message, 179 per finish, measured on the invented example in `askTypes.ts`. At the caps (200 recent lines, 200 filed): about 72 KB plus finishes, before compression. Real lines with many steps are larger.
- **Frequency:** one event per turn start and end, task status and card change of a line. Assumed 5 lines at 20 turns an hour: about 200 reads an hour with the page open, 14 MB at the cap. Acceptable on a page someone is looking at; the phone reads nothing when the page isn't in the stack.
- **Measured on a real project** (28 December, 36 lines, 81 filed, 13 finishes, 36 steps): 32 KB, 8 KB compressed, answered in 0.9 s on a busy box. Well under the 200 KB at which a minimum time between reads would be needed, so none is built. The page shows its last list while a read runs.

## 10. Words and grouping: a Swift port, held by a shared fixture
Chosen: port `src/renderer/asks/model.ts` to one Foundation-only Swift file, tested on `src/shared/askWords.fixture.json`, which desktop tests also read. It covers groups and order, state words, dates in a line, closing words, the text box's words, unknown states, held done lines, and which reply gets "Following" and which gets a step.
- **Why not the box:** "today" depends on the phone's time zone, and held lines depend on this visit on this device. It is also the pattern already used (`workWords`, `phoneWork`, `phoneSteps`).
- The one-sentence status, titles and step lines stay box text, never rebuilt.

## 11. In the transcript
| Item | Where | Source |
|---|---|---|
| "What Manta passed on", folded | In place of the message | `info.askManta` |
| "Show in the conversation" | Under the user's passed-on message | `info.askFrom`; opens the main chat with the existing jump |
| "Following …", "Added to …" | Under Manta's reply, main chat | `filed` |
| Finish sentence, opens its line | Main chat | `info.askDone` |
| A line's question card | End of the line and of the main chat | `agents:needs-you`, by `question.id` |
| Internal step, folded, read only | Under the reply that started it, else at the end | `runs`; opens the existing read-only subagent screen |
| "It stopped here", Run again, Drop | End of a stopped line | Sends the same two sentences as desktop |

**Row safety.** The transcript list is where the app crashes. New rows get ids that never change: `ask-passed:<message>`, `ask-run:<task>`. "Following" and "Show in the conversation" are drawn inside an existing row, not as rows. Existing ids don't change.

## 12. Left out of the first version
- The stand-in that shows a finish sentence before the box has posted it. The list already says Done.
- Drafts and the list across an app restart.
- Lines on the lock screen card; lines from several projects in one list.
- Hiding side chats from Sessions.
- Any merge, split or move control: said in words, as on desktop.

One addition that desktop doesn't have, approved by the user on 28 December: on a Home question, the line's name opens its side chat (it uses `asks:find`; no match or no answer from the box: no link). Built in P2.

## 13. Libraries considered
GitHub API, read 28 December 2026.
| Need | Chosen | Considered | Why not |
|---|---|---|---|
| List state, one read at a time | An `ObservableObject` store, as `HomeModel` | swift-composable-architecture: 15,057 stars, pushed 23 Dec 2026, MIT | A second architecture beside about 20 stores, for one list |
| Keeping the list | Memory | GRDB.swift: 8,797 stars, pushed 11 Dec 2026, MIT | Nothing is stored in this version |
| Types from the box | Hand-written `Decodable`, shared fixture | swift-openapi-generator: 2,033 stars, pushed 25 Nov 2026, Apache-2.0 | The box has no OpenAPI description; one would be needed first |
| Row on screen | SwiftUI scroll visibility | | Built in; the app targets iOS 26 |
| Transcript, sheets, cards | Already in the app | | |

Hand-written: the word port (must equal desktop's) and `asks:find` (reads the box's own record).

## 14. Acceptance
1. The Swift port gives the fixture's exact output for every case; changing one word in `model.ts` alone fails a test.
2. Opening a line creates no window on the box: the window count is the same before and after opening, sending and returning.
3. Text typed in a line, a handoff commits, and the list names the new session: same screen, text and cursor kept, next message goes to the new session.
4. After opening three lines and returning, Conversation still opens the main chat.
5. A tap on a side chat's notification opens the line; the same with an alert delivered before a handoff; and with the box unreachable, today's destination.
6. One question, answered in the line: gone from Home, the project page, the main chat and desktop, and the badge drops by one. Answered on desktop: gone in the open line.
7. A done line seen on the phone moves to Done earlier on the next visit, not during it, also after opening another line. Desktop agrees.
8. Manta's brief is never drawn as the user's message, with side chats on or off.
9. Older box: no `asks:*` call is made. Side chats off: the project page is unchanged.
10. No new transcript row id collides or changes on re-read: 200 messages, load earlier, a step finishing meanwhile.
11. Ten change events during one read cause exactly one more read.
12. **Independent case:** a search hit in a side chat of another project opens that line under its own project.
13. Clear, fork, delete and rename are absent in a line. VoiceOver reads a row as state, title, sentence. Largest text wraps without cutting.
14. A Home question that belongs to a line shows the line's name, and pressing it opens that line with Back named Home. A question with no line shows no link.

## 15. Risks
- **Transcript rows** (section 11): highest. Reviewed first, on its own branch.
- **Two lists on the project page:** "Now" lists tasks, and a line's tasks would appear there too. So a Now row whose task id is among a line's `runs` is left out (section 17).
- **Desktop still changing words:** the fixture turns a change into a failing test instead of a silent difference.

## 16. What the build waits for
| Desktop work | State on main | Phone |
|---|---|---|
| Waiting and Needs you replace "Not moving" | Merged (#2473) | Build on it |
| Lines sort themselves | Merged, switched off (#2496) | No wait: the list's shape doesn't change |
| Question cards in side chats | Partly merged (#2499), rest in review | P3 waits |
| Replies only to the right chat | In progress | P2 waits for the merge |
| Side chats that stop and resume | In progress | No wait: states come from the box |

The last three states come from the brief; only `main` was visible here.

## 17. Agreed with the design
1. The list replaces Now, Waiting, Next, Earlier and the status sentence where side chats are on. Running work with no line stays in a small "Now" under the list.
2. A line's question on the project page is only its row, which opens the line at the card. Questions with no line keep today's card.
3. The main chat is reached with "Conversation", as today. Home's talk bar talks to Manta's own chat, never to a side chat.
4. After a notification or search hit, Back shows the project's name: the line opens over its project page.
5. Only rows really on screen, or an opened line, count as seen. Folded rows don't.
6. An internal step opens the existing read-only screen. "What Manta passed on" unfolds in place.

## 18. Briefs for @dev
**Common.** Base `origin/main`, one branch each. Read this file, `mobile/native/AGENTS.md`, `src/server/asks/README.md` and the approved mockup. Invented data only. No control or text beyond the mockup. No `.pbxproj` edits by hand, no tags, no merge. Swift can't be compiled on this box: the lead runs `ios-mantaui` with `action: test-unit` on the branch, then `simulator` for pictures, light and dark, normal and largest text. Foundation-only files also run with `swift test` on Linux where a toolchain exists. **On return: send the branch to @tech-lead for owner review.**

| Brief | Size | Build | Owns | Needs |
|---|---|---|---|---|
| **P0 phone: marks** | S | Decode `askManta`, `askFrom`, `askDone`; draw the folded "What Manta passed on" (criterion 8) | `MantaModels`, `ChatModels`, `TranscriptRow`, `TranscriptComponents`, their tests | Approval |
| **B1 box** | S | Section 2 contract | `asks/read.mjs`, `asks/questions.mjs`, `asks/wiring.mjs`, `rpc.mjs`, `boxCapabilities.mjs`, `askTypes.ts`, `src/shared/api.ts`, `httpApi.ts`, `asks/README.md`, tests | Approval |
| **B2 fixture** | S | `askWords.fixture.json` and the desktop test that reads it | `src/shared/askWords.fixture.json`, new `src/renderer/asks/askWords.fixture.test.ts` | Approval |
| **P1 phone: words and store** | M | Types, word port, `AsksStore`, API calls, visit rule (1, 7, 9, 11) | New `AskModels`, `AskWords`, `AsksStore`, `MantaAPIClient+Asks`, tests; `BoxCapabilities`, `Package.swift` | B1's contract, B2 |
| **P2 phone: list, line, routes** | L | List on the project page, line screen, lookup from every door, the line's name on a Home question (2 to 5, 12 to 14) | New `AskListView`, `LineScreen`; `ProjectScreens`, `NeedsCards`, `HomeNavigation`, `SessionListView`, `ChatScreen`, `ComposerView`, tests | P1, B1; right-chat fix |
| **P3 phone: inside the transcript** | M | Section 11 except P0's row; the question card in a line and in the main chat (6, 10) | `ChatModels`, `TranscriptRow`, `TranscriptComponents`, `ChatSessionStore`, new `LineParts`, `LineQuestion` | P0, P2; question-card fix |

- **Parallel:** P0, B1 and B2 together; P1 may start on B1's contract with fake data. Then P2, then P3. No two briefs running together share a file.
- **Box checks:** `npm run test:file -- src/server/asks/read.test.mjs`, the same for `questions` and `wiring`; `npx vitest run src/renderer/asks`; at the end `npm run typecheck && npm test` once, on a separate machine.
- **B1 tests:** find by the first, middle and live session of a chain, a merged line, a question of a task of the line, side chats off, an unknown id.
- **Mac plugin:** P0, P1, P2, P3. New files need the project regenerated there. B1 and B2 don't.
- **Stop and report** if a row id must change, or a control seems missing.

**Release:** box first (ordinary update), then the app. Desktop and push service need no release. A human pushes each tag; no iPhone release without the user's word.

**Live check:** on one project, open a line from a notification, answer its question there, hand it off mid-draft, return. The badge matches desktop, the draft survived, and Conversation opens the main chat.

## 19. Not verified
How often the list is re-read in a normal day; whether a permission prompt in a side chat always notifies; whether desktop's Sessions hides side chats; the three unmerged desktop branches. No Swift was compiled or run.
