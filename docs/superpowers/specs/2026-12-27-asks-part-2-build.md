# Asks, Part 2: build decisions and briefs

27 December 2026, code read at `e6428cebd2`. Adds to `2026-12-26-asks.md` ("the spec"); where they differ, this file wins. Approved screens: `docs/screens/asks/`.
The user lifted the wait for the gate: "implement the sidechat now with the best method". Best method = version A of the replay exam; its prompt is `2026-12-27-asks-method-a-prompt.md`.

**In one paragraph.** A separate model call (the *reader*) files each user message on the list while Manta is already answering. Manta never waits at the start of a reply; it waits only when it needs a line to start work on. If the reader fails, Manta files that message itself, as today. The box lets only one of them open lines for a message.

## 1. How the method runs live
- **When.** On the accepted send (`afterPrompt` in `opencode.mjs`, outcome `accepted`), queued without being awaited. A send is never delayed or refused by it. A slash command is read once the box has tied its message to the command.
- **Order.** One message at a time per project: each reading depends on the list the last one left.
- **What Manta sees.** Nothing new at the start of the reply: the per-reply note is decided once and its fetch is cut at 1.5 s, while a reading takes 2.4 s (median), 7 s (95th percentile) before session overhead. Instead the tool gets `lines`: it waits up to 20 s for the readings of the messages this reply answers and returns what each opened or joined, and parts left unfiled. Manta sends it with the reply's first other tool call, so it normally costs no step. A result posted into the running turn was rejected: if the turn has no next step it starts a second reply (`topics/outcome.mjs`).
- **If the reply ends without `lines`.** The line stays and says "Nothing started yet"; the next note names it. The box doesn't wake the main conversation. The pilot counts these.
- **Failure.** An invalid answer gets one retry with the reasons. Then, or after 60 s in all, the reading is `failed`: Manta files the message with `open`, `add` or `none`. A late answer is dropped. After a restart, readings of the last hour with no result run again; nothing was written before their one transaction, so nothing doubles.
- **Login.** The box's own connected Anthropic login, through the hidden-session one-shot (`generateTextStrict`); never a key file. Model `claude-opus-5-6`, default effort. A box without that model uses the conversation's own model, and the reading records which. The Summary model is not used: a cheaper model is untested. It is part of answering the user, so the background-work budget doesn't stop it.
- **Cost.** Exam: $31.34 for 1,737 messages = $0.018 each at list price (about 6,250 tokens in, 266 out, most of it cached). The one-shot may not reuse the cache: then up to about $0.037 (6,250 x $5 + 266 x $20 per million). At 37 messages a day in a busy project: $0.7 to $1.4. On a plan it uses quota, not dollars.
- **Differs from the exam, so check it:** the one-shot enforces no answer schema and adds OpenCode's own system text. Brief B replays one private window through the live path before the pilot.
- **Manta's own chat is not read in this version.** The method doesn't say which project a new line is for. There Manta files messages itself, as today. This is where much of the exam's gain came from (+2.2 without it), so expect a smaller gain in the pilot. The method task should add a `project` to each opened part and test it.

## 2. Who does what
| Who | Does |
|---|---|
| Reader | Opens lines and joins messages to lines. Nothing else |
| Main conversation | Starts work, passes messages on, answers a question for the user, writes the sub-line, finishes or drops what it did itself, corrects on the user's words |
| Working conversation | Runs the ask: sub-line, title on purpose, finish, drop, its own launches |
| Box | One writer per message, ids, delivery, sentences |

The new tool is **`ask_line`**, in its own tool group. Today's `ask` tool stays as it is for the trial (section 6). Operations, `op` first, 1 to 20 per call, all or nothing, same answer and refusal shape as `POST /api/asks`:

| Op | Fields | Rule |
|---|---|---|
| `lines` | | Waits for the readings, returns them and the open asks; to a working conversation also those ended in the last 7 days |
| `start` | `ask`, `brief`, `now?` | Opens the ask's working conversation with the brief and the user's messages word for word. Refused if it has one: use `add` |
| `add` | `ask`, `messages`, `context?`, `now?` | Passes the user's own message to the working conversation, once per ask. A working conversation uses it for another line of its project; a line without a conversation then gets it in the main one |
| `answer` | `ask`, `messages` | Spec 3.2 |
| `now`, `finish`, `drop` | as spec 2.2 | `drop` from the main conversation on an ask with a working one is delivered there, and that one stops its tasks |
| `open`, `none` | as spec 2.2 | Main: only for a message whose reading is off or `failed`. Otherwise refused, naming the lines it has. Working conversation: see section 4 |
| `merge` | `ask`, `into`, `messages` | Section 3 |
| `split` | `ask`, `title`, `messages`, `words?` | Section 3 |

- This replaces "`ask open` gains `work: true` and `brief`" (spec 3.1).
- **A joined message isn't forwarded by the box.** In the replay 72 of 215 "shown" joins (33%) were wrong. Manta reads the suggestion and passes the message on with `add`; naming another ask than the reader moves the message and is recorded.
- **How a launch finds its line.** Runs start from the working conversation, and that conversation belongs to one ask: this becomes the first rule of spec 2.4, before any named field. From the main conversation a launch that names an ask is refused with "use `start`"; one with no ask goes through, says "not tied to an ask", and is counted.
- **Two writers.** `ask_reading` has one row per message with a state (`pending`, `done`, `failed`, `lead`). Opening lines and moving the state happen in one transaction; the second writer finds the state changed.
- **Question cards.** An answer to a card tied to an ask belongs to it and isn't read. An answer to a card with no ask is read: choosing options often starts work.

## 3. Fixing a wrong split or join
Said in words, in the line or to Manta. No control. Both operations must name the user's message that asks for it; Manta doesn't correct joins between old lines on its own idea, since its own rules hid more asks than the reader.
- **Merge.** The ask gets `merged_into`; its messages, runs and cards keep their record and are looked up through it, so nothing is rewritten. If only the merged ask had a working conversation, the other takes it over. If both had one, the surviving one gets the other's brief, user messages and last state as one message, and the other's runs are moved to it with the function handoffs use (`repointJobSessions`, `child: false`). The old transcript stays readable as one folded, read-only step.
- **Split.** Opens a line at the named messages (`words` when only part of a message). Runs already started stay where they are; the old working conversation is told what left. Then `start` as usual.
- **Record.** `ask_event` kinds `merged`, `split`, `moved`, `retitled`: who, which user message, which readings. This is the pilot's correction count and the method's test material.

## 4. Messages written inside a side chat
They belong to that line and aren't read: the method opens a line when unsure, which is wrong as a default there, and it was never tested there. The working conversation judges. A clearly separate wish: it uses `open` with that message, which makes a **sibling** line, then `start`; it says "Following ..." in its reply. When unsure it stays in the line. The main conversation gets the usual quiet line. Each message is recorded as `inside`, so the method task gets this missing test set.

## 5. A replaceable method
`src/server/asks/reader/method.mjs` exports one object: `{ version, model, build(packet), check(answer, packet), decide(answer, packet) }`.
- `packet`: `{ list, last, assistant, message, sentences }`, plain data, as in the exam's view: 40 most recent lines plus 5 older ones sharing words, finished ones included, each with its opening words; what the assistant wrote since the user's previous message, questions with options.
- `decide` returns only `{ do: "open", title, sentences, opening }` or `{ do: "join", ask, sentences }`, plus unfiled parts. The rule "new unless shown" lives there, in code.
- Everything else (queue, retry, transaction, store) knows only this. One method in the code at a time.
- Stored per reading: `message_id`, `session_id`, `state`, `version` (name + hash of prompt, schema and code), model used, ids shown, raw answer, time taken, tokens. Enough to replay it.
- `scripts/asks-replay.mjs` runs a method over packets in a private folder. A better version changes this folder only.

## 6. The hidden trial (until 29 December, 19:30)
- New config list `asks.lineProjects`, server only, empty by default. `asks.trialProjects` keeps its meaning. A project may not be in both: then the trial wins and the box logs it.
- A tool has one description per box, so editing `ask`, `ASK_RULES`, the note or the `ask` fields on launches would change what the trial scores. **Don't touch them until the lead says the trial is scored.** New behaviour uses the new tool, its own rules text and its own note. A test pins their hashes.
- Merging is safe. Avoid installing a box version during the trial. If the pilot is ready earlier, it runs in a fourth project.
- Afterwards the trial's score is the baseline for today's method; a later clean-up removes the old tool.

## 7. Sizes
**Title 60, sub-line 90** (the limits already in the code). Of the 833 titles the winning method wrote in the exam only 20% fit in 32 characters; half are over 40, the longest is 56. A limit of 32 would refuse most of them or force an untested prompt. The design's reason, "never cut off", is kept: each text wraps to two lines at most. The instruction still asks for about five words.

## 8. Prerequisites
- **Notifications by judgment: on main** (#2427, `src/server/notifyRoute.mjs`), before the 1.6.1 release commit (#2431). The lead confirms the box runs 1.6.1 or later.
- **A chat without a terminal window: works, with one gap** (read in code, not run):
  | | |
  |---|---|
  | Led, and may notify, merge, launch | Yes: `classify` never looks at windows |
  | Never the project's chat, never gets its news | Yes: `ledChatsBy...` and the main-chat rule list windows only |
  | Handoff | Yes: with no window "the link alone redirects delivery" (`handoff/engine.mjs`) |
  | Results, schedules | Yes: delivered by conversation id |
  | Restart | Woken when it has work in flight. Add open asks' conversations to the watcher for killed commands (spec 3.8) |
  | Clean-up | Nothing deletes it. If archived, a message brings it back |
  | Starting a task | Yes if a workspace holds the project's folder. **Gap:** otherwise refused ("could not resolve the tmux session"). Brief A passes the main conversation's workspace |
  | Screen | The chat view accepts no window, but gets no folder: the list read supplies it |

## Libraries considered
Nothing new is needed: `ajv` checks answers, the existing store and chat view stay. The spec's table (26 December) stands.

## Pilot
One project, 20 asks or one week, spec section 5 bars: owners that redid work or asked again at most 1 in 10; tokens per ask no higher than before; no lost result. Added, reported without a bar: **user corrections per 20 lines** (merge, split, moved), failed or slow readings, lines nobody started, `lines`-only steps. A daily check is created when it is turned on.

One-line risk, no requirement: a crash between OpenCode accepting a message and the box noting it leaves that message unread; the next note lists it as undecided, as today.

---
# Briefs for @dev

**Common.** Read the spec, sections 3 and 8, and this file. Off by default: with `asks.lineProjects` empty nothing changes for anyone. No control or step beyond `docs/screens/asks/`. No agent names or roles in code. Public repository: invented data only. New state in the asks tables with `CREATE TABLE IF NOT EXISTS` or an added column; queries start from an index. While iterating: `npm run test:file -- <file>`. Once at the end on a VM: `~/.local/bin/fs-run.sh better-ui <worktree> 'npm ci && npm run typecheck && npm test'`. Commit, don't merge. **On return: send the branch to @tech-lead for owner review.**

**Order.** 0 first (small). Then A, B and C at once: B and C on fake data. D after A. E (iPhone) later. A file has one owner.

## Brief 0: the shared contract (S)
- **Goal:** what the others code against, doing nothing yet.
- **Own:** `src/server/requests/store.mjs` (table creation), `src/server/asks/store.mjs`, `engine.mjs` (exports only), `src/shared/askTypes.ts`, `src/shared/api.ts`, `src/server/rpc.mjs` (channels), `src/renderer/api/httpApi.ts`.
- **Build:** `ask_reading` (section 5); on `ask`: `work_session`, `opening`, `merged_into`, `seen_at`, `opened_message`; `lineEnabled(project)`; channels `asks:list(project)` and `asks:seen(ask)`; event `asks.changed {project}`. `asks:list` answers `{enabled, asks: [{id, title, state, line, result?, link?, movedAt, question?, seen, open: {sessionId, messageId?, cwd}, runs: [{id, line, state}]}], untied, filed: [{messageId, ask, how}]}`. `filed` (`opened` or `added`, the last 200 messages) feeds the approved "Following" and "Added to" under Manta's reply. `state`: `running`, `needs`, `stopped`, `still`, `done`, `earlier`.
- **Done when:** existing asks tests pass unchanged; the hash test of section 6 exists; `asks:list` answers `{enabled:false}` when off.

## Brief A: working conversations (M to L)
- **Goal:** an ask runs in its own conversation; the main one hears only start, questions, result.
- **Own:** new `src/server/asks/work.mjs`, `lineTool.mjs` (all ops of section 2 except `answer`); new plugin file `tools/ask-line.ts`, `tools/index.ts`, `tools/scopes.ts`, `toolScopes.mjs`, `V2_ONLY`; `asks/engine.mjs`; `asks/README.md`; `agents.mjs` (new rules text, the stamp left out of "project chat"); `delegate.mjs` (launch rule, workspace); `index.mjs` wiring.
- **Not:** `tools/asks.ts`, `ASK_RULES`, the reader, the renderer.
- **Build:** spec 3.1, 3.2 without `answer`, 3.3, 3.8 server side; sections 2, 3, 4. Ids are saved before the conversation is created. The finish sentence reuses the topic outcome card's saved-id post.
- **Done when:** spec 3.7 criteria 1 to 4, 6 to 8, 11, 12, 15, 18, 20 and 22 pass; both merge cases and a split pass; a task starts from a conversation with no window in a folder no workspace holds. Independent case: a result that arrives after its ask was merged reaches the surviving conversation.
- **Checks:** `npm run test:file -- src/server/asks/work.test.mjs`, the same for `lineTool.test.mjs`; one real-OpenCode run on a VM: start, restart, hand off, result.

## Brief B: the reader (M)
- **Goal:** each user message is filed within seconds, or handed to Manta.
- **Own:** new `src/server/asks/reader/` (`method.mjs`, `prompt.md`, `packet.mjs`, `queue.mjs`, tests), `scripts/asks-replay.mjs`, the call after an accepted send in `opencode.mjs` (one line, not awaited).
- **Contract:** `createReader({generate, store, listMessages, modelFor, now})` gives `noteAccepted({sessionId, messageId, text})`, `settled(messageIds, waitMs)`, `start()`. A wires it.
- **Build:** sections 1 and 5. Port the packet, sentence cutting, checks and rule from the private replay folder; the prompt goes in word for word.
- **Not:** tuning the prompt, reading Manta's own chat or side chats, shadow runs.
- **Done when:** tests cover the prompt's three invented examples, a slow, failed, invalid and late answer, two quick messages in order, a restart, a steered message, a slash command, and that the send returns before the reader answers. Independent case: Manta files a message at the same moment as a late reading, and one set of lines exists. The replay script, run by the lead on one private window, gives at least 99% valid answers after the retry, and reports agreement with the exam, time and tokens. It needs about $2 to $4 at list price.
- **Checks:** `npm run test:file -- src/server/asks/reader/queue.test.mjs`, same for `method`, `packet`.

## Brief C: the list on the desktop (M to L)
- **Goal:** the approved screen: list beside the conversation, a line opens in place of it.
- **Own:** new `src/server/asks/read.mjs` (answers `asks:list`); new `src/renderer/asks/`; `App.tsx`, `ChatPanel.tsx`, `Transcript.tsx`, `MessageRow.tsx`, `shell/useWmProject.ts`, `shell/wmView.ts`, `work/pingLink.ts`; demo data in `api/demoAsks.ts`.
- **Build:** spec 3.6; `decisions.md` rules; everything reuses the existing chat view, composer, status mark and question card. Load `modern-web-guidance` first. Texts wrap to two lines. "Seen" is sent when a finished line is on screen. Unsent text is kept per line. A push opens its line. "Following" and "Added to" come from `filed`. A quiet line is one row component, `asks/QuietLine.tsx`, drawn from a posted note's metadata `{askNote: {ask, title, count}}`; D posts it. Task pills are left out of the main conversation where the project is on.
- **Not:** server rules, merge or move controls, iPhone, removals.
- **Done when:** spec 3.7 criteria 9, 13, 16, 17, 21 pass; with the project off, the page is unchanged; `?demo&desktop&state=asks` shows every state, light and dark, at 390 px and wide, compared with the mockup; keyboard: open, Escape back to the same row.
- **Checks:** `npx vitest run src/renderer/asks`, screenshots on a VM.

## Brief D: notes, questions, `answer` (S to M, after A)
- **Goal:** both conversations stay in step, and one answer settles a question everywhere.
- **Own:** new `src/server/asks/notes.mjs`, `questions.mjs`; `taskQuestions.mjs`; the `answer` op's handler, registered in `lineTool.mjs`.
- **Build:** spec 3.2 (`answer`), 3.4, 3.5. The note carries the metadata C draws; no renderer file is touched.
- **Done when:** spec 3.7 criteria 5, 10, 14, 19 pass. Independent case: "take your recommendation" with two open questions changes nothing and Manta asks.
- **Checks:** `npm run test:file -- src/server/asks/notes.test.mjs`, same for `questions`.

**After all four:** one full run, owner review, release by the user's go-ahead, pilot on. Live check: ask for two things in one message; two lines appear, each opens its own conversation, and the main one shows one result sentence each.
