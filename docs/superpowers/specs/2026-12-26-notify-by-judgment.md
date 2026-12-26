# Notifications by judgment

Status: technical plan, ready to build. Read against main @ 7ac0d2bf. Owner: Tech Lead.
Goal: a push means something important finished, or work is stuck until the user answers. The chat Manta leads in each project decides; the box stops deciding.

## 1. What pushes today

Routing decisions in the box's journal, 22 to 26 Dec (measured by the lead, not re-measured here): decision 347, notify 259, artifact 127, failure 9. About 740, or 150 a day. They are routed notifications, not phone alerts: one may go to desktop and phone, and a parked phone push can be cancelled.

| Trigger | Log kind | Code | After |
|---|---|---|---|
| Question or decision in Needs you | decision, 347 | `work/pingReads.mjs` → `work/pings.mjs` | Chat decides |
| Permission, or a question the box couldn't store: the turn is frozen | decision (in the 347) | `push.mjs` `firePush` | Automatic |
| File or report made for the user | artifact, 127 | `index.mjs` `onArtifactRecorded` | Chat decides |
| Failed task nobody picked up | failure, 9 | `createFailureScan` | Removed; already does nothing since recovery is on (`recovery/flag.mjs`) |
| `notify` tool | notify | `POST /api/notify` | The one way for project work |
| Reminder the user asked for | notify | `schedule.mjs`, kind `notify` | Automatic |
| Routine run | notify | `routines.mjs` `notifyRun` | §3.5 |
| Provider state change | notify | `index.mjs`, `createProviderHealth` | Automatic, narrowed (§3.6) |
| Chat stopped and can't be revived; a warning from a box upgrade | notify | `chatSupervisor.mjs`, `upgradeV2.mjs` | Automatic |
| Forge rule with `notify` | notify | `forge/rules.mjs` | Automatic: the rule is an explicit request |
| Knowledge is on (once ever); first change to a repository (once per repo) | notify | `knowledge/engine.mjs`, `repoWriter.mjs` | Automatic: one-time disclosures of spending and outside action |
| Weekly knowledge summary | notify | `knowledge/weeklyNotice.mjs` | No push; Settings → Knowledge has it |
| New server version | notify | `serverUpdate.mjs` | No push; the banner stays |
| Progress report with a `push` sink | notify | `index.mjs` `/api/progress` | Removed; the tool only offers `ui` |

**Not measured: how the 259 `notify` split.** This task ran on a worker without access to the box's journal, `routines.json` or OpenCode database. `2026-12-26-notify-by-judgment.measure.py` (beside this file, tested on made-up data only) gives the split. It reads the log and the routine runs, and touches the database only for sessions named in the log. Run it before the release: it is also the baseline. The design doesn't depend on the split, except §3.5's size.

## 2. Findings that shape the design

1. **Asking no longer blocks the chat.** Since 15 Dec a question returns at once with a note (`taskDecision.mjs` `placeholderAnswer`) and the turn goes on. So the asking chat can judge in the same turn. CONFIRMED in code.
2. **A task's result wakes the chat that started it**, and names its open questions (`delegate.mjs`, `waitingLine` and `decisionLines`). That turn is already paid for. While the task still works, it isn't stuck.
3. **Work launched by the tracker never reaches a chat** (`agents.mjs` `trackerLaunch`, `deliverResult: false`). Neither do the box's own questions (tracker holds, recovery). "The lead judges when the result arrives" is false for these. Without a path, their pushes would be lost.
4. **Removing alerts would freeze the phone's icon number.** `syncBadge` sends a number only when it falls; a rise rides on the alert (`push.mjs`).
5. **A push a chat sends can be lost on the phone.** With the user at the desk the phone copy is parked, and the chat's next turn (`session.status` busy) deletes it.
6. **Provider notices repeat after each restart**: what was announced is only in memory (`endpointHealth.mjs` `published`).

### Outside evidence (read 26 Dec 2026)

- [Apple, Notifications](https://developer.apple.com/design/human-interface-guidelines/notifications): "Avoid sending multiple notifications for the same thing, even if someone hasn't responded", because people may turn all of them off. The badge must not be the only sign of essential information.
- [Apple, Managing notifications](https://developer.apple.com/design/human-interface-guidelines/managing-notifications): Time Sensitive only for what is happening now or within an hour.
- [Field experiment, n = 237](https://scholars.duke.edu/publication/1402953) (2019): three batches a day lowered stress; no notifications at all raised anxiety and fear of missing out. So the aim is few, not none.
- [Claude Code](https://code.claude.com/docs/en/remote-control) uses the same split: "Push when Claude decides", and a separate switch for permission prompts and questions. It keeps questions automatic. We don't, because questions here are most of the volume and don't stop the chat; the frozen ones stay automatic.

## 3. Design

One rule: **if a chat can judge it, that chat decides. If none can, the box sends it.**

### 3.1 The tool

`notify` keeps `message`, `title`, `urgent` and gains optional `card`: the id of an open question. With it, the box attaches that question's answers, so the lock screen buttons work exactly as today. Description, word for word:

> Send the user a push notification (computer and phone; the box picks the device). You decide when, and every push makes the next one matter less. Send one when something important the user is waiting for is finished, or when work is stuck until they answer. Don't send one for progress, internal steps, reviews, a task starting, something small, or something they are watching now. One per event: never repeat it, and put things that finished together in one. If the user asked to be told about something, tell them. Their notification preferences, in AGENTS.md or in this chat, override this. Say the outcome or the question itself in one plain sentence, with nothing private. For a waiting question pass its `card`, so they can answer from the lock screen. Set urgent only for something that can't wait minutes. For a reminder at a set time use the schedule tool.

The reply says what happened, one of:
- "Sent. N notifications went out in the last 24 hours, this one included."
- "Not sent: the user is looking at this project now." (not with `urgent`)
- "Not sent: that question is already answered." / "Not sent: the user was already notified of that question."
- "Not sent: only a chat with the user can notify them. This was passed to the project's chat, which decides." (§3.3)

The count is feedback for the model, not a limit.

### 3.2 Who judges what

| Source | Judge | When | Extra cost |
|---|---|---|---|
| Question asked by a chat | That chat | Same turn; the question's reply reminds it | One tool call |
| Question or result of a task a chat started | The chat | When the result arrives | One tool call |
| Tracker work, tracker and recovery questions | The project's chat | §3.4 | Per project: a turn every 15 minutes at most for questions, one an hour otherwise |
| Chat not led by Manta, or an agent's own conversation | Itself: nobody else hears it | Same turn | One tool call |
| Frozen turn; question in a project with no open led chat | The box | At once | None |

### 3.3 Tasks

Tasks, routine runs and subagents can't push. Their call is not lost: the message goes to the project's chat as news (§3.4). The server decides by the kind of session (`conversationKind`): `machine` is refused; `unknown` is allowed, so a failed lookup never loses a push the user asked for. The tool stays in their list: hiding it needs a new tool group for no added safety.

### 3.4 News for the project's chat

For what no chat hears, reuse the tracker's note and hourly post:

- An item is one durable note for the project: a question (with its `card`), something ready for the user, or a task's refused `notify`.
- The chat gets it free with its next reply, as tracker notes do today.
- Not picked up in 5 minutes: one post wakes the chat with everything waiting.
  - News with no unanswered question: at most one an hour per project, sharing the tracker's existing limit (`LIMIT_POST_EVERY_MS`).
  - News with an unanswered question: it may wake the chat once the question is 5 minutes old, at most once every 15 minutes per project. This limit is its own and doesn't depend on the tracker's hourly one. The post carries everything else waiting. It counts towards the hourly limit but isn't blocked by it.
- Answered, opened or withdrawn first: dropped.
- "The project's chat" is one chat: the project's main chat when it is open, else the open led chat used last. Only that one gets the news, as a post or with a reply (§3.9, Brief B 8).
- No led chat open: the box sends a question itself, grouped as today; a file just stays in Ready.

Worst delay for a stuck question: about 20 minutes, when a question post just went out (15 minutes, plus the one-minute pass). The icon number and Needs you update at once.

### 3.5 Routines

The routine's own "Ping me" setting stays; a control must not become a dead one.

| Setting | After |
|---|---|
| When there's news (default) | The project's chat decides, from the findings card it already gets. A run given up as failed goes there as news. A routine with no chat: the box sends, as today |
| On every run | Automatic: explicit request |
| Only when a run fails | Automatic, once recovery gives up |
| Never | No ping for its reports or failures; the card says so to the chat. A question still goes to the chat (§3.6) |

The findings card gains one line stating the setting and whether the box already notified. The default's help text changes to "Manta decides if it's worth a ping." (wording only, next desktop release).

### 3.6 What stays automatic

1. A turn frozen on a permission or an unstored question: the chat can't run.
2. A question in a project with no open led chat: no judge.
3. Reminders, forge rules, and routines set to "On every run" or "Only when a run fails": asked for.
4. Provider signed out, out of credit, or plan used up, at most once per provider and state in 12 hours, kept across restarts. Short rate limits and "failing" no longer push: a chat that stops for them is covered by 5.
5. A chat that stopped and can't be revived; a warning from a box upgrade.
6. The two one-time disclosures.
7. A task's refused `notify` (§3.3) in a project with no open led chat: the box sends the task's message as it is.
8. A routine run with no project chat, under "When there's news": its findings and its failure, as before.
9. A routine run with no project chat that stops and waits for input, under every setting of "Ping me".

"Ping me" covers what a run reports, not work stuck on an answer. So under "Never" a routine's question still reaches the project's chat as news, and case 2 or 9 when no chat is open.

### 3.7 Preferences

Plain language in the global or project AGENTS.md, which chats already read, for example "Only notify me about releases and questions" or "Never before 9:00". No new control. "Never before 9:00" is followed by judgment, not enforced.

### 3.8 Phone and desktop

- No app update needed. A push with a `card` has the shape of today's question alert (`kind: "decision"`, `target`, `answers`, `answerRef`, `confirm`), so both installed apps handle it. Other pushes have today's `notify` shape.
- The icon number is sent alone when it rises too, through the path that already sends falls. It makes no sound and shows nothing.
- In-app toasts for these events stop with the pings, because one message carries both. Needs you, Ready and the counts stay.
- A parked phone push is no longer cancelled by its chat starting a turn; it is by the answer, by the user returning to the desk, or by a newer one with the same tag.

### 3.9 One chat today, one conversation per ask later

Part 2 of `2026-12-26-asks.md` gives each ask its own working conversation. The rule doesn't change: whoever hears it decides, in the turn it already has.

| What | Today | With Part 2 |
|---|---|---|
| Result or question of a task | The chat that started it | The same rule: the ask's working conversation |
| An ask finishes | The project's chat, in the turn that finishes it | The working conversation, in the turn that finishes it. The sentence the box posts in the main conversation starts no turn and sends no push |
| Something done on the spot | The project's chat | The main conversation |
| News no chat hears (§3.4), routine findings | The project's main chat | The main conversation, never a working one. Also for tracker work linked to an ask: no conversation started it |
| No open led chat | The box | The box. An open working conversation doesn't count |

- **One event, one push.** A question: guaranteed by the box, since a card is notified once whichever conversation asks. A finish: only the working conversation gets a turn for it, and what the main one later reads says the notification is already decided.
- **The count** in the tool's reply covers the whole box: every conversation, project and automatic sender. It needs no change.
- **Asks that finish close together** send one push each. No grouping: a busy project has 6 to 11 asks a day (asks spec, section 1), and waiting to group would need a second judge. §6 will show if that is wrong.
- **Looking at the project** stays about the whole project on the computer: another line of it is on screen with the list, which shows the finish or the question. On the phone it stays about the conversation on screen, so a push for another line arrives.
- **The tap** needs no new data. Every push already carries the conversation or the question it is about, and Part 2 finds the line from either. Until then it opens that chat or that question, as today.

Built now: only the single choice of chat for news. Everything else falls out of the rule or belongs to Part 2 (asks spec, 3.8).

## 4. Rejected

| Option | Why not |
|---|---|
| A notify field on the question | The question tool is OpenCode's, not ours. It covers neither finished work nor the box's questions. The reminder in the question's reply gets the same moment |
| Wake the chat for every event | A full turn over the whole conversation each time: up to about 95 a day at today's decisions and artifacts (474 in 5 days), against an hourly cap |
| A small model as the judge | A second decider without the conversation. The user asked for the chat |
| Keep automatic pings with a daily cap | Drops by count, not importance: the tenth may be the one that matters |
| A settings screen | Not approved, not needed |
| Take the tool from tasks | A user's "push me when X" inside a routine's text would vanish silently |

## 5. Acceptance

1. A chat asks a question: no push. It then calls `notify` with the card: one push, whose buttons answer it from the lock screen on the installed app.
2. Same card again, or after the answer: nothing sent, and the reply says why.
3. A task started by a chat asks and ends: no push before the chat's turn on the result.
4. A tracker question with an idle chat: free with the next reply, or one post after 5 minutes. Further questions post at most every 15 minutes; news with no question makes at most one post an hour. A restart in between neither loses nor doubles it.
5. The same with no led chat open: the box sends it once.
6. A permission request in a chat pushes at once, and Allow and Deny work.
7. Each routine setting behaves as in §3.5, with and without a chat, and never sends twice.
8. A reminder arrives while the user looks at the project.
9. A task calling `notify` sends nothing; its message reaches the project's chat.
10. The icon number follows Needs you up and down with no alert.
11. User at the desk, chat notifies, then starts another turn, user leaves within 30 minutes: the phone gets it.
12. A provider out of credit across three restarts: one push.
13. "Only notify me about releases" in a project's AGENTS.md: a finished review sends nothing, a release does (live check, new chat).
14. Two led chats open in a project, and the one that isn't the main chat replies while news waits: it gets none, and the main chat gets it once. The same for the chat of a finished task.
15. The main chat is closed and another led chat is open: that one gets the news. None open: the box sends a question once.

With Part 2: criteria 18 to 22 of the asks spec, 3.7.

## 6. Measuring

Every sent line gets `source=` (`chat`, `reminder`, `routine`, `provider`, `supervisor`, `upgrade`, `forge`, `knowledge`, `frozen`, `no-chat`) and `card=` when there is one; every refusal logs `[push] not-sent reason=…`. The script counts sources, before and after.

- **Pushes a day by source**, against 150.
- **Missed:** questions that stayed open over 2 hours with no push for their card. From the saved questions, the tracker's holds and the log.
- Review after 7 days. Proposed triggers, to adjust once the baseline split is known: over 30 a day, tighten the description; any missed question that had stopped work, look at that path first.

The lead creates a one-off routine on release day: run the script for 7 days before and after, list the missed questions, compare with this section, report, turn itself off.

## 7. Rollout and rollback

- Doesn't wait for asks Part 1 or 2: nothing here depends on them. The other way round, Part 2's pilot must include its section 3.8 from its first day.
- B branches from A. Merge and release both together, in one server update: A alone would send more, not less. The add-on updates with it. No data migration, no manual step.
- Open chats read the new tool text when the add-on reloads: one full re-read of each conversation's cache.
- Live check, by the lead: acceptance 1, 4, 6 and 10 on a real phone, with the user told first.
- Rollback: revert both. Today's pings return. Tell the user first: volume goes back up.

## 8. Briefs

### Brief A: give the chat what it needs to decide (size L)

Repo: MantaUI. Spec: this file; read §2, §3 and §5 first, then `docs/repo-notes/web-push.md`, `tool-notify.md` and `src/server/tracker/AGENTS.md`. Nothing is switched off in A, so A is never released alone.

Build:
1. **Tool.** `docs/opencode-plugins-v2/manta/tools/notify.ts`: §3.1's description, optional `card` last in the schema, and return the server's `message`. Same text and field in the V1 file `docs/opencode-tools/notify.ts`. Move the rules out of `docs/manta-tools-notify.md` where they now differ.
2. **Route.** Extract `/api/notify` into its own module with injected dependencies. Order: message present → `conversationKind` (`machine` → news, §3.3) → `card` checked against the open Needs-you entries of that project → already notified → looking at the project (`isViewingProject`, not with `urgent`) → send. Refusals are 200 with `{ok:true, sent:false, message}`. `fireNotify` itself stays ungated: reminders use it directly.
3. **Card push.** Reuse `decisionEntries` and its `extras`; tag `question-<card>`. Remember notified cards and the last 24 hours of sends in `work_meta`, like `seenStore`.
4. **Reminder in the question's reply.** `placeholderAnswer`, only for questions asked by a chat or an agent's own conversation: "No notification was sent. If work is stuck until they answer, send one with notify and card "question:<id>"."
5. **Lead's brief** (`agents.mjs` `MECHANICS`, not the user-editable `agent.md`). Add to the "When a result arrives" bullet: "Then decide whether the user should be notified (`notify`): only if it is something important they are waiting for, or work is stuck until they answer." No second copy of the rules.
6. **News** (§3.4). A `news` kind in `tracker_note`, taken by `takeNotes`; a one-minute pass posts what is untold after 5 minutes through `postToManta` without `createChat`, inside the shared hourly limit (count these posts in `lastPostAt`). Withdraw marks it told. Post text: "From the box, not the user. No notification was sent for these:", one line each with its `card`, then "Decide whether the user should be notified now. If not, end your turn without a reply."
   What becomes news: tracker holds and recovery questions for the user; questions, blocked ends and for-the-user artifacts of jobs with `deliverResult: false`; proposals from a round no chat started; refused `notify` calls. Not news: anything whose asker is a chat, or whose job posts its result to one. Entries marked `quiet` stay quiet.
7. **Icon number.** `syncBadge` also sends a rise. Keep the queue and the stored number.
8. **Parked push.** Remove the cancel on `session.status` busy. Cancel by card on answer.
9. **Log** `source=`, `card=` and `not-sent` (§6), from every caller.

Out of bounds: no setting, no new screen, no quiet hours, no model call to judge, no change to device routing, the gateway or the apps.
Tests: acceptance 1, 2, 4, 5, 9, 10, 11 as unit tests with a fake clock; a restart between note and post; news taken by a reply just before the post; `card` of another project refused; unreadable session kind still sends. Run the related tests while building, the full check once, on a Freestyle VM.
Done when: the tests pass and the report shows the tool's replies and one post's text.

### Brief B: stop the automatic pings (size M, after A)

Spec: this file, §1, §3.4, §3.5, §3.6, §3.9. Branch from A, after its fix round is signed off. Also build points 2 to 4 of "What Brief B must add" in `docs/reviews/2026-12-26-owner-review-notify-judgment-a.md`, and its note 6.

Build:
1. `createDecisionWatch` stops pushing: it records news, withdraws and feeds the icon number. Only frozen turns and no-chat questions still reach the decision ping.
2. `work/pings.mjs` keeps only the decision path, for frozen turns and no-chat questions. Delete artifact and failure pings, `artifactPingOf`'s ping use, `createFailureScan` and its poller, and `scripts/work-modes/ping-replay.mjs`. Leave the desktop's handling of the old kinds: older boxes still send them.
3. Routines per §3.5. Today a findings report is announced through its artifact and `notifyRun` skips it (`viaArtifact`): that skip must go, or routines with no chat turn silent. Add the line to `buildFindingsCard`. A chat run waiting for input is news; one with no chat is sent as today.
4. Provider notices per §3.6 (4), with the last send kept in `work_meta`.
5. Remove the pushes for the weekly summary, a new server version and the progress `push` sink, keeping their in-app parts.
6. Help text of "When there's news" in `routineSettingsView.ts`, and the same meaning in `routinesView.ts` and `schedulesView.ts` where it promises a ping. Follow the web guidance rule in AGENTS.md.
7. Update `web-push.md`, `tool-notify.md`, `manta-tools-notify.md` and `src/server/work/README.md`.
8. **News goes to one chat** (§3.4). Today the post goes to the led chat active last, and any led chat that replies first takes the news, a finished task's included. Make one lookup for a project's news chat: among the open chats of `ledChatsByActivity`, the main chat (`topicsLead.liveChatOf`) if it is one of them, else the first; null when there are none. If the main chat can't be read, the first. Use it in all three places: "is a chat open", the post, and the pickup with a reply (`trackerNotesFor`: another chat gets its tracker notes without the news, which stays waiting). Look it up at pickup only when news waits. Other tracker posts and notes stay as they are. Nothing about asks in the code: Part 2 only has to leave working conversations out of `ledChatsByActivity`.

9. **A question that comes back can still be sent by the box.** One incomplete read withdraws a question, and `work/pings.mjs` then refuses that id for 6 hours, while the news is put back. In the decision path, a withdrawn id is refused only until a read shows the card open again (the watch's `stillOpen`); an id whose push went out stays refused. "Went out" means not `unreached`: after a failed phone send the news keeps waiting and a later pass tries again.

Out of bounds: Needs you, Ready, sidebar counts, `firePush`'s frozen path, reminders, the supervisor.
Tests: acceptance 3, 6, 7, 8, 12, 14, 15; with no chat open, a question held for its push, missed by one read and back in the next is sent once, and so is one whose first phone send fails; every caller of `fireNotify` in §1's table has a test for "sends" or "doesn't"; a search shows no other sender.
Done when: the tests pass and the report lists every remaining automatic sender, which must equal §3.6.

On return of each branch, send it to @tech-lead for owner review.

## 9. Unverified

- The split of the 259 `notify`, and how many of the 347 decisions no chat hears (it sets how often a chat is woken; the hourly cap bounds it).
- The token cost of one woken turn: it depends on each conversation's length.
- Lock screen buttons with the new sender: same payload in code, not tried on a phone.
- Whether an edited AGENTS.md reaches a chat already open; acceptance 13 uses a new one.
