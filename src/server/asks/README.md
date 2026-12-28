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
- `lineTool.mjs`: the `ask_line` tool (`POST /api/asks/line`), the per-reply note (the main conversation: unfiled messages, lines nothing
  started on, and lines without a conversation that look finished or out of date, 8 at most, the least recently named first, then the longest idle;
  a working conversation: its own line when it looks so. Such a line has no paused task, and neither a change nor a message of the user's
  for two hours; the main conversation's note names none of a project while one of its messages is still being read; a line updated after
  being named stays out for 24 hours; served with today's note by `GET /api/asks/note`), and the launch rule: a handoff, delegate or further round from the main
  conversation that names an ask is refused (use `ask_line` `start`). A launch from a line's conversation is tied to that line.
- `work.mjs`: the working conversations. One has no window: where no workspace holds its folder, its launches use the main conversation's. It works in the main conversation's folder; where that
  conversation isn't in the ask's project (Manta's own chat), in the project's registered folder, and with none it is refused.
- `read.mjs`: the list's data. A line whose working conversation has a background command or subagent running is `running`. A failed,
  stopped or paused newest run makes it `stopped` only until the conversation that got the result has completed a turn after it
  (`../conversationWork.mjs`). The chat supervisor also watches the working conversations of open lines.
- `ties.mjs`: what a main conversation makes names no line. `tieLoose(session)` fills the rows that hold none, when an untied task is
  announced and at each turn end, from the user messages that reply answers (`message`) and the task results that started it (`result`),
  counted together. A missing tie is better than a wrong one, so there is none unless exactly one line is certain: none for two lines; none
  while a message is being read, has neither a filing nor a successful reading, or has a part other than a plain remark that the reader left
  and nobody has taken or closed; none when a post that started the reply leads to no line (a task with no line, a merge post, any unknown
  post; the box's quiet notes don't count); none when the reply's start is past what is read; none to a line of another project than the
  task's, item's or merge's; and a run or item never takes an ended line. An existing tie never changes.
  `onMerged`, called by `agentMerge.mjs` each time it learns a pull request merged, writes an `ask_link` of kind `merge`
  (`<repo>#<number>@<sha>`). When the box knows a task for that commit (`commit`), else for its branch (`branch`), the merge is tied
  through such a task or not at all; only with no known task is it tied as above. With its project unknown it isn't tied. A failure
  is logged and never affects the merge. A merge made elsewhere while Manta isn't waiting on it is not recorded.
- `questions.mjs`: an ask's question is one stored card, listed in its main conversation too. `ask_line` `answer` settles it with the
  recommended option (only alone in its call; never a card the box put up).
- `changes.mjs`: a turn of a working conversation, a task's new status or a card of a line publishes `asks.changed`; it watches the bus. The
  app also reads the list again after a reconnect. It also asks `ties.mjs` to tie.
- `notes.mjs`: what the user writes in a line's conversation is noted in the main one (`askNote`, no turn). The note is for its agent only:
  clients are given no message and no list of notes for it, since a row there read as the message being in the main conversation too. It
  goes through `work.mjs`'s outbox; messages in a row about one ask replace the still-waiting note with one that holds them all.
