# The ask record

One record per thing the user asks for. Spec: `docs/superpowers/specs/2026-12-26-asks.md` §2 and "The contract of brief 1". Off unless
the box config's `asks.trialProjects` names the project (by registry slug). Nothing here is shown to the user.

Tables (`ask`, `ask_message`, `ask_link`, `ask_event`, `ask_reading`) are created by `../requests/store.mjs`.

## Contract

Every function is **async**.

- `enabledFor(project)` → boolean.
- `offeredTo(sessionID)` → boolean: does this conversation get the tool? A led chat in a trial project, or Manta's own chat while any
  project is on. Throws when it can't be told.
- `apply({sessionID, messageID, callID, ops})`, behind `POST /api/asks`. The running tool call is verified, so the tool is named `ask`
  and its only argument is `ops` (1 to 20; `directory` may ride along). A call is all or nothing, and the same call again returns the
  first answer. It answers `{v:1, ok:true, results:[…]}`, one result per operation; a refusal is `{v:1, ok:false, code, error}`.
  - `{op:"open", title, project?, now?, messages?}`
  - `{op:"add", ask, now?, title?, messages?}`
  - `{op:"now", ask, now}`
  - `{op:"finish", ask, result, link?, messages?}`
  - `{op:"drop", ask, reason, messages?}`
  - `{op:"none", messages?}`
  - `{op:"list"}`
- `noteFor(sessionID)` → text, or `""`; behind `GET /api/asks/note?sessionID=` → `{text}`.
- `link({kind, ref, fromSession, named, continues, item, now, at})` → `{ask, how, nowRefused?}`; never throws. `kind`: run, item, card,
  delivery. `ref` and `continues` are record ids, `item` is a run's item or an item's parent, `named` an ask's id or its title, `now` a
  launch's sub-line, `at` when the record was made if that isn't now. A title matches whatever its capitals. `how: "waiting"`: that title isn't open yet; saving the ask fills the row.
  A new run without `now` keeps a sub-line written since the launching conversation's current reply started, and clears an older one.
- `openLines(project, max)` → array of `- <id>: <title>` lines.
- `cardAnswer(fact)`: wired to the send hook in `index.mjs`; nobody else calls it.

## Which message an operation is about

`messages` names user messages, each by id or by some of its words (no match or several: `which_message`, with the list). Unnamed,
`open`, `add` and `none` take the one waiting message and are refused when several wait; with nothing waiting `open` takes the message
the reply answers. `finish` and `drop` tie a message only when it is named; `now` and `list` decide nothing.

Waiting: typed by the user (`createUserStarted`: a message, a card answer or a slash command), since the project was turned on, and
tied to nothing. After a handoff the conversation just before counts too. One page of each is read.

## Filled when the ask is saved

A run or item that named a title not yet open, from the same conversation; and, when the reply names exactly one ask, the cards,
deliveries, runs and items made since the reply started that named none. A run or item never takes an ask that has ended.

A card's ask is found from the card's own link, so it is known only once something has called `link({kind:"card"})` for that card.

## Side chats

On for the projects in `asks.lineProjects` (spec `docs/superpowers/specs/2026-12-27-asks-part-2-build.md`); put together in `wiring.mjs`.

- `reader/` reads each message of the main conversation and opens or joins lines. A slash command is read as typed. A message written inside
  a line is not read: it is recorded as `inside` for that line.
- `lineTool.mjs`: the `ask_line` tool (`POST /api/asks/line`), the per-reply note (the main conversation only: its own unfiled messages and lines
  nothing started on; served with today's note by `GET /api/asks/note`), and the launch rule: a handoff, delegate or further round from the
  main conversation that names an ask is refused (use `ask_line` `start`). A launch from a line's conversation is tied to that line.
  Besides the operations above it has `{op:"wait", ask, what, until?}` (what the line waits for; `until` a date or date and time at least an
  hour ahead) and `{op:"needs", ask, what}` (the one action only the user can take). Same callers as `now`. Each replaces the other, and
  both are cleared when the line ends or reopens, gets a sub-line, or the user writes about it (added or written inside).
  Every decision is asked with a question card, so `needs` is refused while the line has one open (or one held on its work item), and
  when its sentence asks for a decision (`asksDecision`, text.mjs). The checker writes no such sentence either: it asks the line's
  conversation through `pickUp`.
- Only the line a subject belongs to answers it: a working conversation passes the rest on and says just where it went (`ASK_WORK_RULES`,
  `../agents.mjs`). The box does not enforce this.
- `work.mjs`: the working conversations. One has no window: where no workspace holds its folder, its launches use the main conversation's. It works in the main conversation's folder; where that
  conversation isn't in the ask's project (Manta's own chat), in the project's registered folder, and with none it is refused.
- Picking up a line that stands still (`work.mjs`). `pickUp([{line, reason}])` asks each line's conversation to get it moving: its own, or
  ONE message per main conversation with all its lines, at most one every two hours, only while it is idle and no message of the project is
  being read. That message is posted as a task's result is: no app shows it, and what its reply launches is tied to no line (`ties.mjs`).
  A pick-up into a main conversation names its lines in its metadata, and a line the checker sent back for a missing card goes in a
  message of its own, so a card asked in that reply has one certain line.
  It leaves out a line with work, a question card or a prompt on its way, and a line a main conversation leads while that conversation
  (handed-off parts included) has an open card tied to no line (the "nothing has started" note leaves that one out too). It counts each try in the transaction that queues it, and
  hands a line whose conversation is gone to the user. The sweep is its safety net: an open line with no `needs` and no wait still due, after
  two hours without movement, then two hours later; 15 minutes after the second try it shows under Needs you ("Manta couldn't get this
  going"). A wait without `until` is looked at after 7 days. Tries start again only when the user writes about the line, a run is tied to it
  or `start` opens its conversation, or `wait`/`needs` is said; never for a sub-line.
- `read.mjs` `find` (`asks:find {sessionId} | {question}`, side chats capability `side-chats-1`): `{project, ask, title, messageId?}` (`title`: the surviving line's) or `null`
  (side chats off for that project, or nothing matches). By conversation: the line it is the working one of, through handoffs and merges; a
  task's or main conversation is no line's. By question: the ask on the card's link, or the one whose work item (`held`) has that id. `messageId` only for a line done on the spot: where to
  open the main conversation. No model call, no transcript read.
- `read.mjs`: the list's data (`runs[].sessionId` is a task's conversation, absent when unknown). State, first that applies: open question card (`needs`); ended (`done`/`earlier`); running; `needs`; a wait
  still due (`waiting`); last run didn't finish (`stopped`); tries used up (`needs`); else `waiting`. A working conversation with a
  background command or subagent running is running, and is not picked up. A failed, stopped or paused newest run is "didn't finish" only
  until the conversation that got the result has completed a turn after it (`../conversationWork.mjs`). The chat supervisor also watches the
  working conversations of open lines.
- `ties.mjs`: what a main conversation makes names no line. `tieLoose(session)` fills the rows that hold none, when an untied task is
  announced and at each turn end, from the user messages that reply answers (`message`) and the task results that started it (`result`),
  counted together. For a question card only, a pick-up that started the reply counts as the lines it names; for everything else it
  leads to no line. A line backed by results alone (`result`) was itself inferred, so it carries only to the same work (`carries`): a task on
  the same item as a task already on that line, started from its branch (`branchedFrom`, asked for by name), or whose brief names its branch (not a single
  plain word), commit, job id or session id; an item only when its own tasks are on that line and no other. The brief is what Manta wrote
  (`taskBrief ?? prompt` on the job record; with the record gone only the same item counts), never the stored prompt, which holds recent chat.
  A missing tie is better than a wrong one, so there is none unless exactly one line is certain: none for two lines; none
  while a message is being read, has neither a filing nor a successful reading, or has a part other than a plain remark that the reader left
  and nobody has taken or closed; none when a post that started the reply leads to no line (a task with no line, a merge post, any unknown
  post; the box's quiet notes don't count); none when the reply's start is past what is read; none to a line of another project than the
  task's, item's or merge's; and a run or item never takes an ended line. An existing tie never changes.
  `onMerged`, called by `agentMerge.mjs` each time it learns a pull request merged, writes an `ask_link` of kind `merge`
  (`<repo>#<number>@<sha>`). When the box knows a task for that commit (`commit`), else for its branch (`branch`), the merge is tied
  through such a task or not at all; only with no known task is it tied as above. With its project unknown it isn't tied. A failure
  is logged and never affects the merge. A merge made elsewhere while Manta isn't waiting on it is not recorded.
- `questions.mjs`: an ask's question is one stored card, listed in its working and its main conversation, whichever conversation or task asked it. `ask_line` `answer` settles it with the
  recommended option (only alone in its call; never a card the box put up).
  A question the tracker holds on an item tied to the line (`heldByAsk`) is no card and is never copied into one: the line's own
  conversation draws the tracker's card from the Needs-you read (`AskLine.held`), the line counts as needing the user, `lines` lists it
  without a card id, and `answer` refuses it. A line with no conversation of its own shows and counts none (it is on Home only).
- An open card no listed line shows (none holds it, or only a dropped one) is in the list's `cards`, by the project stored on the card; the
  app lists it under Needs you and opens the conversation that shows it. `changes.mjs` publishes for it too.
- `changes.mjs`: a turn of a working conversation, a task's new status or a card of a line publishes `asks.changed`; it watches the bus. The
  app also reads the list again after a reconnect. It also asks `ties.mjs` to tie.
- `notes.mjs`: what the user writes in a line's conversation is noted in the main one (`askNote`, no turn). The note is for its agent only:
  clients are given no message and no list of notes for it, since a row there read as the message being in the main conversation too. It
  goes through `work.mjs`'s outbox; messages in a row about one ask replace the still-waiting note with one that holds them all.
- `checker/`: lines sort themselves (spec `2026-12-28-lines-sort-themselves` §2.3 to §2.8). ON: `CHECKER_ON` in `checker/index.mjs`;
  while it is false there is no model call and no write.
  - Events only name candidate lines (`checker.note`, `noteSession`: a turn's end, a task's status, a card, a merge). The asks poller runs
    `checker.tick` after the sweep, so there is no other timer: a line is looked at 60 s after its last event, while its leading conversation
    is idle with nothing queued. Every 2 hours (and at boot) every open line is compared, and older untied records are tied.
  - `packet.mjs` `factsOf`: the recorded facts and their hash. The same hash as the last check: nothing happens. No call either while a
    question is open, a task runs, the last task didn't finish, a wait is still due, or `needs` has no newer fact.
  - One call at a time per project, not again for a line within 10 minutes (except a merge, an answer, a date or an ended wait), at most 150 a
    box a day, retries included. A failed check leaves the line unchanged; 3 tries per hash.
  - `method.mjs` `closeProblems`: the box closes a line only when every asked part has a closing fact (a merge into the default branch, a
    change found in it, a closed item, a delivered file), for code the project's rules say in quoted words that merged is done, no change is
    outside the default branch, the user's words were all read (none cut or unreadable), the user wrote nothing newer, and (checked while writing) nothing changed during the call. It writes through
    `finish` and keeps an `ask_event` `closed` with the quoted rule words. Else the line's conversation is asked through `pickUp`, and offered again until it is taken.
  - A wait said by the checker may hold a reference (`ask.wait_ref`: `task:`, `line:`, `merge:`); the reference ending, or the date, makes
    the line a candidate.
  - `scripts/asks-check-replay.mjs` replays it over lines the box holds, before it is turned on.
