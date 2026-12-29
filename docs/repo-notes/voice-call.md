# Voice call (`GET /voice`)

Spec `docs/superpowers/specs/2026-12-27-voice-mode-v1.md`; code `src/server/voice/`; wire `src/shared/voiceWire.mjs`.

- **The box decides every word and action; Meta only hears and speaks.** Replies are held (`create_response: false`), delegation is off, and a
  sentence is said only through `say`. `serviceMeta.mjs` is the only file with Meta's voice address and events.
- Off unless box config `voiceMode` is `"on"` (no Settings row). The key is the **shared** secret `META_DEV_API_KEY`, read at each start.
- A command is one entry in `commands.mjs`. Add an entry, not a branch in `desk.mjs`. Section 4's checks are pure, in `chooser.mjs`.
- Handlers run in-process through `dispatch`, so voice does what the buttons do.
- **Notes on a page** (`show_note`, `leave_note`, `send_notes`): the page panel registers them in the window (`usePageVoice`, `setPageHost`) and its notes
  go to the box as `screen.page`. The box resolves "this": the note left last in this call on that page (until he opens another one), else the open
  note, else the only draft. A send goes only when the numbers in his words (`chooser.mjs`) agree with the model's; else it asks which. With no
  number, only plain words ("send it", "envoie cette note") send "this": a note described by what it says is asked about.
  `did` code `ambiguous` = a note being written isn't added yet. A send is `sendPageNotes`, the composer's own, without the typed text. Note texts
  lose secrets, e-mails and numbers (`lookup.scrub`, which is `withoutPrivate`) before they are spoken or put in the chooser's request; the note and the message keep them.
- **Answers** (`show_question`, `answer_question`): `commands.mjs` keeps the question shown last (`talk.shown`); what of it reaches Meta went
  through `withoutPrivate`. The desk times the 4 s (`hold`, wire `pending` / `pending_done` / `dont_send`): speech holds it; after words it goes
  only for a clear yes (`isClearYes`) or another command (not `go_back`, `stop_talking`), decided in `act`; all else drops it. The send reads
  the question first and calls the engine only once `commit()` allows, so it stays stoppable until then. `talk.shown` is forgotten when the
  window's view, project or page changes. An option goes only when his newest words name its number, or say "recommended", and are all plain
  choosing words (`checkAnswer`); else "Which one?". A recorded action (`act.kind`) skips the classification. It goes through `agentsEngine` directly with `via: "voice-call"`, which `rpc` refuses, so
  the engines' own lock decides; a stored question whose `classifyQuestion` hasn't finished needs a tap.
- The turn log is `~/.manta/voice-log/<day>.jsonl` (0600, 14 days). The server log gets event names and codes only, never words.
- **A question about a project** (`ask_project`, spec `2026-12-27-voice-project-questions.md`): `lookup.mjs` gets named read functions only
  (wired in `index.mjs`), never `rpc` or a sender; one tool-less model call writes the answer and code checks it (cited sources, numbers,
  secrets, age). `forSpeech` there is the one place that decides what is spoken (it goes to Meta). Excerpts and the answer never enter
  later choices: history holds "(answered about X)". `names.mjs` gives projects their other names.
  Recent things are not chosen by words: the last 48 hours go newest first, up to 90,000 characters (`window.mjs`: every reply each ended
  turn finished, the running turn's texts, what he wrote or answered, the tracker's events at 300 characters each), and only what is older or
  isn't a record of those days goes by passages (matching paragraphs, 12,000 characters). One sender rule (`senderRule`) says which `user`
  rows are his, in the window and among search hits. Secrets are removed from each whole record before any cut. The call's last question
  and answer on the same project go along; that answer is not a source, and an objection never gets the same one again. The writer returns
  `happened`, `open` and `detail` (only what the first two leave out). Its OpenCode calls take the interactive lane.
  Time (spec `2026-12-29-voice-fluid-calls.md`, step 5): every read that needs only the project (window, running work, open questions, the
  tracker's list and events, the summary) starts while the command is being chosen (`lookup.ahead`, for the project named, else the last talked
  about, else the one on screen; used once, within 15 s). Code then decides how much to read. A **simple** question doesn't wait for the search
  of older conversations or for opened tasks and sends at most 24,000 characters: what runs and waits, the window's newest 16,000 whole, then
  passages of the rest. It takes the **full** reading (the sizes above, opened tasks, the search, not waited beyond 3.5 s once all else is
  read) when he objects, names a time from before what the simple reading holds whole (`earliestNamed`), uses a name the window doesn't hold,
  or the window wasn't all read. One full retry follows "not found" (unless already read in full) or a refused spoken part. A writer call with
  no whole reply in 35 s is made again; 3 writer calls at most per question. Only the call's signal stops a lookup.
  What it resolves (once, after every check): `say`, at most `room` characters (180), without task, PR or commit numbers; `detail`, what the
  words leave out; `full`, for the bar, the whole answer with its numbers then the writer's detail, at most 1,200. `happened` and `open` pass
  the facts check together; a `detail` that fails is dropped. The `lookup` log line says `mode` and `attempts`. The writer is told his other projects' names: a source may speak of them, and their news is not this project's.
  The writer is Claude Sonnet 5.5 at `low` effort when the box lists it under the Summary model's provider, else the Summary model
  (`answerWriter`); a call with an effort that fails, other than by abort or timeout, is asked once without it.
- **No silence** (`desk.mjs`, spec `2026-12-29-voice-fluid-calls.md` §3): while the command is chosen (3 s after his words) and while a
  `check` command runs (3 s after `played`), a short filler fills the wait. A command may speak itself (`ctx.speak`, `ctx.show`) and may return
  `later`, whose result is said once at the next quiet moment (after "stop", only shown); the call stays open for it. An unanswered question
  of Manta's holds back fillers and late answers for 8 s. A project list slower than 1 s gives way to the last one read in the call. A
  command marked `fallback` would run when none does what he asked; none is marked yet, so no command uses it, nor `later`.
- **Times**: besides `turn` (with `answerMs`, `silenceMs`, `answered`), the log holds one `sound` line per sentence (numbers, codes and ids
  only). `node scripts/voice/times.mjs <file.jsonl>` sums them per command.
- **What moved** (`records.mjs`, `createRecords`, built in `wiring.mjs`): what was merged, finished, runs or waits, per project, from the
  tracker, the work feed and local `git log` on the default branch (no fetch, no model, no OpenCode), with the sentences that say it in both
  languages. No command uses it yet.
- **The bar** (`src/renderer/voiceCall/`): a `pending` card may be `kind: "message"` (wire `voiceWire.mjs`), and a line keeps its line breaks.
- **News** (`news.mjs`, spec §7): push.mjs offers each notification before sending it (`setNewsOffer`); `desk.offer` answers null with no
  live call, so nothing waits. Otherwise a send can take up to 30 s: don't await `fireNotify` where the caller has a shorter time limit.
  push.mjs alone takes waiting news back (its own question answered or withdrawn, never a newer notification), through an abort signal. A
  restart waits for released sends (`drainAfterNews`, 3 s) before the drain.
- Meta's small model: only the default `tool_choice` works. It sometimes writes its call as plain text; rules that say "call a tool; write no
  text" reduce that, and a reply with no call is "What should I do?".
- Paid scripts, key by `META_API_KEY_FILE` only: `scripts/voice/probe.mjs` (held replies and timings), `drive.mjs` (a call against a fake
  window), `chooser-eval.mjs` (the chooser test; run it after changing the chooser's rules or a command's description).
- `scripts/voice/answer-eval.mjs` (paid: one writer call per question; run on the box): the real lookup over questions from a file outside the
  repo, printing each answer, its reading mode, times and sizes; `--full` forces the full reading, for comparing; `--sandbox` writes through a throwaway OpenCode on this checkout's Claude plugin and prints the model
  and effort really sent. Its header says how.
