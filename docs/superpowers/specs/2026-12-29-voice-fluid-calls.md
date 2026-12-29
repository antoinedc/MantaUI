# Voice mode: fluid calls (29 Dec 2026)

Status: ready to build. The user approved all five steps on 29 Dec 2026. Read at `f0e1ecdd`. Owner: Tech Lead.
Extends `2026-12-27-voice-project-questions.md`; where they differ, this holds. Names and sentences are made up.

## 1. Problem and choices

Reading (3.0 s), writing (5.7 s) and choosing (1.7 s) run one after the other, so a project question takes 10.9 s at the median (24 questions). At 15 s it is dropped.

| Cause (all CONFIRMED in code) | Where |
|---|---|
| The lookup is aborted at 15 s and he is told to ask again | `commands.mjs` `LOOKUP_MS`, `lookUp` |
| A newer question aborts the one before it | `commands.mjs` `talk.lookup?.abort()` |
| Nothing is said between "Let me check" and the answer | `desk.mjs` `act` |
| The project list is awaited before the choice, with no limit | `desk.mjs` `chooseFor` |
| The answer is one JSON object, so nothing can be said before its last character | `lookup.mjs` `readReply` |
| `POST /session/{id}/generate` returns the whole text, never a stream | `opencode.mjs` `generateInSession` |
| No command covers several projects | `commands.mjs` |
| `no_such_command` only says "I can't" | `desk.mjs` `act` |

Why OpenCode froze is a HYPOTHESIS (disk and memory pressure). This spec survives a freeze; it doesn't prevent one.

| Decision | Why | Rejected |
|---|---|---|
| "All projects" is composed by code from the box's records, with no writer | Fast, works while OpenCode is frozen, can't invent | One writer call over every project: about 6 s for writing alone |
| The partial answer uses the same composer | One rule for "what moved" | A second, smaller model: it also goes through OpenCode |
| The writer replies one JSON object per line, the spoken lines first | Each line is complete, so it can be parsed and checked before it is said | Parsing half-written JSON: an unfinished sentence can't be checked |
| Streaming: prompt a hidden session and read its `session.text.delta` events | Same sign-in path as today, and the events already reach the box's bus | A direct call to the model's maker: bypasses the account routing |
| Times are measured on the box | No new message from the app. Only the network and the app's buffer are missed | A "sound started" message from the app |
| Late answers wait for a quiet moment | Never talks over him | Interrupting |

## 2. Behaviour and acceptance

"End of words" is the moment the box records the end of his turn (`endAt`), as in the figures above. Meta reports it about 0.6 s after he stops.

### Step 1: never drop a question
- The 15 s cut-off goes. With no answer sentence 8 s after the choice, Manta gives a **partial answer** from the box's records and keeps looking: "I can't read everything yet. From the task records: Harbor merged the calendar fix. I'll tell you the rest."
- With no records: "I can't read everything yet, and the task records show nothing new for Harbor. I'll keep looking."
- The **late answer** comes at the next quiet moment: "About Harbor: …". A newer question doesn't cancel it. An objection ("that's not what I asked") replaces the lookup it objects to.
- The lookup ends 120 s after the choice. If it found nothing more: "I couldn't get the rest for Harbor. What I told you comes from the task records."
- While he waits for a first answer, a short line fills any silence: "Still looking.", then "It's slow, I'm still on it.", in turn.
- When Manta has asked him something and he hasn't replied, fillers and late answers wait for him, but for 8 s only, counted from the last time either was heard. After that they are said as usual, and a late answer closes that question. News still waits for his reply, however long.
- An answer still owed keeps the call open: the minute of silence that ends a call doesn't count while one is pending.
- He interrupts: speech stops at once and the text stays on the bar. "Stop": late answers of earlier questions go to the bar only.
- Connection lost, box restarted or call ended: the call ends with today's message, and pending answers end with it, logged as `undelivered` (section 6).

Accept (fake clock, fakes only):
1. OpenCode never answers: partial answer 8 s after the choice; the closing sentence by 120 s.
2. OpenCode answers after 30 s: partial, then the late answer once, at a quiet moment.
3. From the end of words to the first answer, no gap without sound exceeds 5 s, with Meta's first audio at 0.9 s and the choice as slow as its 4 s limit.
4. Two questions 3 s apart, both slow: both are answered, each naming its project.
5. The project list hangs: after 1 s the last list read in this call is used.
6. He speaks over a late answer: it stops, isn't repeated, and stays on the bar until the next line.
7. The log holds the fields of 3.4, with no audio.

### Step 2: all projects
- New command `ask_all_projects { period }` for "what moved / was done / was merged in my projects?". `whats_new` stays for what waits for him.
- **Moved** = something merged, or a task finished, in the period. Merged projects first, then newest first.
- **Merged** = the commits of the period on the local copy of the default branch. The tracker's `shipped` records count only when git has none in the period: a squash gets a new commit id, so counting both would count one piece of work twice. The cost: when git has commits, a task only the tracker knows as merged isn't listed; its project is still named.
- **Default branch** = the remote's, as the clone records it (`origin/HEAD`). If it isn't recorded: `origin/main` or `origin/master`, when exactly one exists. Without a remote: the only local `main` or `master`. Otherwise git says nothing.
- No fetch, so a merge the box hasn't fetched yet is missed. It never says "live": the box has no record of that.
- A shipped task is never listed as finished.
- One sentence each: "Harbor merged the calendar fix, and 2 more." or "Lantern finished the export task."
- `period`: `today`, `yesterday`, `week` (7 days) or `recent` (24 hours, the default), in the box's time zone.
- Nothing moved: "Nothing was merged or finished in the last 24 hours." with the period's own words. A project that couldn't be read is named as such, never taken for a quiet one.

Accept:
1. Six fake projects, four with merges (one known only from git, one only from the tracker): all four named.
2. First answer sound within 6 s of the end of words. It works with OpenCode frozen.
3. One project's reader hangs: the others are said within 6 s, and that one is named as not read.

### Step 3: short answers
- An answer is at most **180 characters** spoken, whole sentences, project prefix and date included. It covers `ask_project`, `project_status`, `ask_all_projects`, partial and late answers. News and notes read aloud keep their limits.
- No PR, task or commit numbers are spoken. Code removes them; the prompt also asks. The bar keeps them.
- The bar shows the full answer, at most 1,200 characters. It already scrolls.
- **Many projects within 180 characters**, in this order:
  1. A sentence per project while all the merged projects' names still fit.
  2. The other merged projects by name: "Also merged: Bluebird, Cedar Notes and Dune."
  3. Those that only finished tasks, by name if they fit, else as a number: "3 more finished tasks."
  4. If even the merged names don't fit: as many as fit, then "and 4 more, all on screen."
  5. The bar always lists **every** project that moved, one per line. Step 4 needs about 12 merged projects or more.

Accept: 0, 1, 3, 8 and 20 projects, in both languages: never over 180; every project is spoken or counted; every one is on the bar; no `#12`, `PR 12` or commit id is spoken.

### Step 4: no dead ends
- When no command does what he asked, Manta says "I can't do that myself. I'm passing it to Harbor's chat." and shows the existing 4-second card with the project, his words and "Don't send".
- The message is **his own words**, never the model's. The project is the one he named, else the last one talked about, else the one on screen, else "Which project?".
- The card follows today's rules: a clear yes, or another command, lets it go; "no", other words, "Don't send" or the end of the call drop it.
- After: "Sent to Harbor." / "Not sent." If the box can't tell within 10 s: "I don't know if it went. Check Harbor's chat." It never sends twice by itself.
- Unchanged: `unclear` and `not_for_manta` never open a card; "I didn't find that" is an answer, not a dead end.

Accept:
1. "Archive the old invoices in Harbor": card, then exactly one message holding those words.
2. "Don't send", "no", or End within 4 s: nothing sent.
3. With no project known, it asks which, then shows the card with the first words.
4. A request that needs a card replaces a card already there, which doesn't go.
5. The card never says "Answered" or "The question is still open" for a message.

### Step 5: faster
- **Speak first.** The first checked sentence is said while the rest is written.
- **Prepare during the choice.** Reading the last 48 hours already starts then; opening the hidden session does too.
- **Read less.** A question is simple unless he objects (`again`), names a time before the last 48 hours, or uses a name the window doesn't hold. Simple: don't wait for the search of older conversations or for opened tasks, and send at most 24,000 characters: the newest 16,000 whole, then matching passages of the rest of the window. If the writer answers "not found", the full reading of today runs, once.
- **Checks don't move.** Each line passes, before it is said: known sources, `unsupportedFacts`, secrets and private numbers, no repeat of an answer he refused. A line that fails is dropped with all that follow. If it was the first, the lookup is retried once in full, then says "I couldn't look that up."

| Median, end of words to first answer sound | Today | Target | From |
|---|---|---|---|
| Choice | 1.7 s | 1.7 s | log |
| Reading after the choice | 3.0 s | 0.6 s | target; its slowest part overlaps the choice |
| First sentence written and checked | 5.7 s (whole answer) | 1.8 s | target, **unmeasured** |
| Meta's first audio | not logged | 0.9 s | independent test, library entry of 26 Dec 2026 |
| **Total** | **10.9 s before sound** | **5.0 s** | no margin: the T4 gate and T6 measurements decide |

Prompt: about 6,000 tokens for a simple question instead of about 30,000 (characters / 4), so a simple answer costs less than today's.

Accept: median of `answerMs` at most 5,000 over at least 20 real project questions; on the same questions `answer-eval.mjs` shows no answer that was right before and is now wrong or missing.

## 3. Contracts

### 3.1 Desk and commands (`desk.mjs`; built by T1, used by T5)
```
ctx.speak(text, { kind, detail? })   // queues a sentence now; kind: "answer" | "partial"
ctx.show(text)                       // replaces the bar text of this answer, same `said` id; ignored once another line is shown
ctx.hold({ kind, title, text, send })// kind: "answer" (default) | "message"; `send(commit)` as today
ctx.records                          // 3.3
outcome = { say?, detail?, kind?, spoken?: true, remember?, later?: Promise<{ say, detail?, remember? } | null> }
command.fallback = true              // the one command the desk runs for `no_such_command`; never offered to the chooser
```
- `spoken: true`: the command already spoke; the desk says nothing more and logs the turn.
- `later`: the desk ends the turn, then says the result once at the next quiet moment, as kind `late`. `null`: nothing to say. A rejection is logged and `couldntFinish` is said. Pending promises keep the 60 s silence limit from ending the call; `end()` aborts them through `ctx.callSignal`. An unanswered question of Manta's holds back a late answer and the fillers for `CARRY_HOLD_MS` only.
- For `no_such_command` the desk runs the fallback command with `{ wanted, project? }`. With none registered, today's sentence stays.
- Fillers come from the desk, for any command with `ack: "check"`, until its first `answer` or `partial` line.
- `clip` keeps line breaks in what is shown.

### 3.2 Lookup (`lookup.mjs`; built by T6, used by T5)
```
lookup({ …today's fields, room = 180, onSentence? }) → { say, detail, full, found, stats, aborted? }
onSentence(text)   // a checked sentence, in order; all of them together ≤ room; never after `signal` aborts
```
`say` is all the spoken sentences, `full` is for the bar. The command puts "Harbor: " in front and passes `room` = 180 minus its length. Both sides must work when the other isn't merged: no `onSentence` call means the command says `say`; no `full` means the bar shows `say` and `detail`.

Writer's reply, one JSON object per line:
```
{"say":"The calendar fix is merged.","sources":["s4"]}
{"say":"The export still waits for your answer.","sources":["s7"]}
{"full":"…","sources":["s4","s7"]}
```
At most two `say` lines, the direct answer first. Not found: `{"found":false}` alone.

### 3.3 Records (`records.mjs`; built by T2)
```
createRecords(readers, { clock, scrub, warn }) → { moved, one }                 // built by wiring.mjs; commands use ctx.records
moved({ projects: [{ slug, name }], period, signal })
  → { rows: Row[], unread: slug[], unreadNames: string[], label }               // at most 1.5 s per project, 2.5 s in all
one({ project: { slug, name }, signal })
  → Row | Row & { unread: true } | null                                         // last 48 h, plus running and waiting now
Row = { slug, name, at: ms | null, merged: string[], finished: string[], running: string[], waiting: string[] }   // titles, newest first
sayMoved(result, { language, room = 180 }) → { say, full, names: string }       // moved()'s result as it is
sayPartial(row, { name, language, room = 180 }) → { say, full, names }          // one()'s result as it is, null included
withoutRefs(text) → text                                  // removes "#12", "PR 12", "(#12)" and commit ids
readers = { trackerEvents(slug, { from, to, kinds }), mergedCommits(slug, range), workProject(slug), needsYou(), sessionProject(sessionId) }
```
- `label` is the period used; an unknown one is `recent`. `null` from `one`: everything was read and nothing is there. `unread: true`: nothing was found and something couldn't be read.
- An abort rejects with the signal's reason. Any other failed read comes back as unread, never as a rejection. Each folder's git calls have 1 s.
- Titles pass `lookup.scrub` before they are spoken or shown: the newest 10 of each list. The others, or all of them if the check can't run, are `""`. The length of a list is always the true count. Nobody prints a title from a row: use `say`, `full` and `names`.
- `sayPartial` holds its own opening and closing sentences and the project's name: nothing is put around it.
- French: titles are stored in English. Only the sentence about to be spoken goes to the existing translator, for at most 1.5 s, and is said only if it still fits in `room`; else `names` (project names and counts, already in French) is said. The bar keeps titles as written. No other tracker text goes to Meta.
- `eventsBetween` reads by the events' own project, through its index; `kinds` narrows it. Events that carry no project of their own (written before that column existed) aren't returned.

### 3.4 Log (`~/.manta/voice-log`, same file and 14 days)
```
{ event:"sound", turn, say, kind, firstSoundMs, endMs, cut }
```
- `kind`: `ack | wait | partial | answer | late | news | other`. `turn` is null for news.
- `firstSoundMs`: end of words → first audio sent to the app. `endMs`: end of words → end of playback (the app's `played` less its 500 ms of quiet, or first sound + bytes / 48 per ms for a sentence followed by another).
- `cut`: `null | "speech" | "typed" | "stop" | "ended"`; `endMs` is then the moment of the cut. No sound at all: both null.

Added to `turn`: `answerMs` (first sound of the first `answer` or `partial`), `silenceMs` (longest gap without sound until then), `answered`: `full | partial | none`. The line is written when that sound starts, or when the turn or the call ends without one.
Added to `lookup`: `mode: "simple" | "full"`, `firstSentenceMs`, `attempts`, `late`, `undelivered`.
Each line has numbers, codes and ids only. `turn` keeps his words and Manta's, as today.

### 3.5 Wire (`voiceWire.mjs`; built by T3, sent by T1)
- `pending` gains optional `kind: "answer" | "message"`; missing means `answer`. An older app ignores it.
- `said` is unchanged. The same `id` again replaces the text; `text` may hold line breaks.

### 3.6 Times

| Name | Value | Owner |
|---|---|---|
| `LIST_MS`: project list before the last good one is used | 1,000 | T1 |
| `CHOICE_WAIT_MS`: filler while choosing, from the end of words | 3,000 | T1 |
| `CARRY_HOLD_MS`: an unanswered question of Manta's holds back fillers and late answers | 8,000 | T1 |
| `FILL_MS`: filler after `played` | 3,000 (plus 0.5 s detection and 0.9 s voice = 4.4 s) | T1 |
| `PARTIAL_MS`: from the choice | 8,000 | T5 |
| `LATE_MS`: from the choice | 120,000 | T5 |
| `REST_MS`: from the first sentence to the end of the turn | 10,000 | T5 |
| `SEND_MS`: message to a chat | 10,000 | T5 |
| Writer: no first text → next attempt; 3 attempts at most, all inside `LATE_MS` | 35,000 | T6 |

### 3.7 Stream (`writerStream.mjs`; built by T4, used by T6)
```
createWriterStream({ oc, subscribe }) → { open({ model, signal }) → Promise<Writer> }
Writer = { write({ instruction, signal, onText(delta) }) → Promise<string>, close() → Promise<void> }
```
One hidden, tool-less, internal-marked session per writer. It is always deleted: on success, failure, abort, or when unused for 15 s.

## 4. Libraries considered

npm registry and weekly downloads, read 29 Dec 2026.

| Need | Chosen | Considered (latest, date, weekly, licence) | Why not |
|---|---|---|---|
| Streamed text | `@opencode/client` 2.6.7, already used | A model SDK | Bypasses the account routing |
| Reading the reply as it comes | One object per line and `JSON.parse` | `partial-json` 0.1.7, May 2024, 21.7 M, MIT | Gives half sentences, which can't be checked |
| | | `jsonrepair` 3.15.0, Jul 2026, 6.5 M, ISC | Guesses at broken text; a bad line must fail |
| Cutting at sentences | `bySentences` in `lookup.mjs`, already used | `sentence-splitter` 5.1.2, Dec 2026, 0.5 M, MIT | The writer already sends one sentence per line |
| | | `sbd` 1.0.19, May 2021, 0.04 M, MIT | Same, and unmaintained |
| Retrying | A loop of 3 in the lookup | `p-retry` 9.0.0, Nov 2026, 74 M, MIT | One caller, no backoff needed |
| Merged work | Tracker store and local `git log` | The forge's API | Network, limits and tokens for facts the box mostly has |
| Voice, choice, translation | Meta, as today | None | The user keeps Meta |

## 5. Build order

| Task | Steps | Owns (nobody else edits these in the same wave) | Needs | Size |
|---|---|---|---|---|
| **T1** Desk, timings | 1, 4 | `voice/desk.mjs`, `log.mjs`, `text.mjs`, `testKit.mjs`, `news.mjs` and tests `desk`, `log`, `news`, `answers`; new `scripts/voice/times.mjs` | none | L |
| **T2** Records | 1, 2, 3 | new `voice/records.mjs` and test; `voice/wiring.mjs` and test; the voice block of `index.mjs` | none | M |
| **T3** Call bar | 3, 4 | `src/renderer/voiceCall/*`, `src/shared/voiceWire.mjs` and test | none | S |
| **T4** Stream | 5 | new `src/server/writerStream.mjs` and test; `opencode.mjs` and test | none | M |
| **T5** Commands | 1 to 4 | `voice/commands.mjs`, `chooser.mjs`, tests `chooser`, `projectQuestions`, `french`, `pageNotes`, `answers`; `chooser-cases.json`, `chooser-eval.mjs` | T1, T2 | L |
| **T6** Lookup | 3, 5 | `voice/lookup.mjs`, `window.mjs`, `wiring.mjs`, tests `lookup`, `window`, `sourcePicking`, `wiring`; the voice block of `index.mjs`; `answer-eval.mjs`; `voice-call.md` | T2, T4 | L |

- **Wave 1, in parallel:** T1, T2, T3, T4. **Wave 2, in parallel:** T5 and T6, from main with wave 1 merged.
- T5 needs T3 merged before release, not to build. Steps 1 to 4 can ship without T4 and T6.
- **T4 gate, before T6 starts:** the lead runs its measurement. If the first sentence isn't at least 1.5 s sooner than today's whole answer, T6 keeps the non-streaming call with the same reply format (shorter reading and output still help), and Tech Lead revisits the 5 s target.

## 6. Not included, and open questions

**Unapproved proposal, not to be built:** when the call ends before a late answer is ready, send it as a notification. Today's rule stands: the answer is lost with the call and logged. Recommendation: leave it out and count `undelivered` first.

**Open product questions: none that block.** The rule for many projects (step 3) is a choice the user can override.

## 7. Only a real call can verify

The lead runs these on the box, after wave 2.
1. Real sound: first word, pauses between sentences said one by one, and whether fillers annoy.
2. `answerMs` median at most 5 s over 20 questions, read with `scripts/voice/times.mjs`; all projects within 6 s.
3. French: short answers, all projects, names pronounced, titles translated.
4. Interrupting an answer, a filler and a late answer; Manta's own voice not taken for his.
5. A real slow OpenCode: partial, then late answer. Never freeze the live service for this; the forced freeze is a test with fakes.
6. The card for a message: 4 seconds, "Don't send", and one real message in a test project's chat.

Paid, run by the lead before release: the chooser test (pass marks unchanged) and the answer test before and after T6.

## 8. Briefs for @dev

**Every brief includes these rules.**
- Read root `AGENTS.md`, `docs/repo-notes/voice-call.md` and this spec; the spec decides. If the code makes a point impossible, stop and report it.
- The repo is public: made-up names only; nothing from a voice log or conversation in code, tests, commits or branch names.
- No new control, setting or step. Keep Meta and `voiceLanguage`. Never touch `~/.manta/lead-release/voice-launcher`. No tag, deploy or merge.
- Comments and docs say what the code does, not its history. Every sentence Manta says exists in English and French.
- Tests use fakes and the fake clock: no Meta, OpenCode or live state. Never run a paid script; list it as not done.
- While iterating, run only the named tests, with `npm run test:file -- <path>`. Once at the end, run `npm run typecheck && npm test` on Freestyle: `~/.local/bin/fs-run.sh better-ui <worktree> 'npm ci && npm run typecheck && npm test'` in the background, VM deleted after.
- Commit on your branch. **Report:** branch and commit; each acceptance point with its test; the full check's result; departures from the spec; what is not done. On return, the lead sends the branch to @tech-lead for owner review.

### T1: the desk never goes silent, and logs its times
> **Goal:** sections 3.1, 3.4 and 3.6 (T1 rows): speaking while a command runs, late answers at a quiet moment, fillers, the fallback command, cards for messages, the time log.
> **Read:** `voice/desk.mjs`, `news.mjs` (its quiet-moment rule: reuse `quiet()`), `log.mjs`, `serviceMeta.mjs`, `text.mjs`, `src/renderer/public/voice-worklets.js`.
> **Own:** T1's row in section 5. **Forbidden:** everything else, notably `commands.mjs`, `chooser.mjs`, `lookup.mjs`, `wiring.mjs`, `index.mjs`, `voiceWire.mjs`, the renderer.
> **Build:**
> 1. `ctx.speak`, `ctx.show`, `ctx.callSignal`, `ctx.records` (a new optional `createCall` dependency), `outcome.spoken` and `outcome.later`.
> 2. Fillers while choosing and while a `check` command runs. None while he speaks, after "stop", or once an answer has started.
> 3. The project list: the last good one of this call after `LIST_MS`.
> 4. `hold` with `kind`, sent on the wire. Every sentence and log line about a held answer follows the kind, including the one said when he stops it by voice. A second hold drops the first.
> 5. The fallback command for `no_such_command`.
> 6. `sound` lines and the new `turn` fields.
> 7. In `text.mjs`, all the new sentences of section 2 except those composed by `records.mjs`.
> 8. `scripts/voice/times.mjs <file.jsonl>`: per command, count, median and maximum of `answerMs` and `silenceMs`, and the number of partial, late and cut answers. It prints no words.
>
> **Checks:** tests `desk`, `news`, `log`, `answers`, `newsShutdown`, with fake commands for `later`, `spoken` and the fallback.
> **Done when:** step 1's points 3, 5, 6 and 7 and step 4's points 2 and 4 pass at desk level, and today's commands behave as before apart from fillers.

### T2: what moved, from the box's own records
> **Goal:** section 3.3, wired as `records`, with the rules of steps 2 and 3 for many projects.
> **Read:** `tracker/engine.mjs` (`eventsBetween`, and the landed check for how the default branch is found), `work/feed.mjs`, `voice/lookup.mjs` (`scrub`, `withoutNumbers`), `voice/wiring.mjs`, the voice block of `index.mjs`.
> **Own:** T2's row. **Forbidden:** `desk.mjs`, `commands.mjs`, `lookup.mjs`, `text.mjs`, `tracker/*`, `work/*`. The sentences live in `records.mjs`, in both languages.
> **Build:** the readers, `moved`, `one`, `sayMoved`, `sayPartial`, `withoutRefs`. `mergedCommits` runs `git log --first-parent` on the local copy of the default branch in each registered folder (found as in section 2, step 2): argument array, no shell, no fetch, 1 s limit; a folder that isn't a repository gives nothing. Pass `records` from `wiring.mjs` to `createCall`.
> **Settled:** no model and no OpenCode call. A slow project goes in `unread`. Never say "live" or "deployed".
> **Checks:** the new `records` test (a temporary git repository is fine) and `wiring`.
> **Done when:** all of step 3's acceptance and step 2's points 1 and 3 pass at this level, and a test fails if `records.mjs` imports OpenCode or `rpc`.

### T3: the card and the bar
> **Goal:** section 3.5: the card says the right thing for a message, and the bar shows a list one project per line.
> **First:** load the `modern-web-guidance` skill (telemetry off), search, and end your report with its disclosure section.
> **Read:** `src/renderer/voiceCall/` (all), `src/shared/voiceWire.mjs`.
> **Own:** T3's row. **Forbidden:** `src/server/`, `src/main/`, `src/preload/`.
> **Build:** `kind` in the wire and in the held item; for `message`, the label "Your message", then "Sent." and "Not sent."; a failure shows the box's sentence, as today. In CSS, `white-space: pre-line` on the bar's line. Same card, same button, same 4 seconds.
> **Checks:** `npx vitest run src/renderer/voiceCall` and `npm run test:file -- src/shared/voiceWire.test.mjs`.
> **Done when:** both kinds pass in both languages, a missing `kind` behaves as today, a repeated `said` id replaces the text, and no new control exists.

### T4: a writer that streams
> **Goal:** section 3.7.
> **Read:** `opencode.mjs` (`generateTextStrict`, `generateInHiddenSession`, `runSynchronousSession`, `postPrompt`, `syncSessionControls`), `docs/repo-notes/auto-rename-oneshots.md`, the event pump in `index.mjs`, `scripts/voice/sandboxWriter.mjs`.
> **Own:** T4's row. **Forbidden:** `index.mjs` (T6 wires it) and `src/server/voice/`.
> **Build:** create, prompt, read `session.text.delta` for that session only, resolve on its end, delete. Share the create and delete steps with `generateInHiddenSession`; don't copy them. `subscribe` is the box's bus (`kind: "opencode"`). A missed end or a lost event stream must not hang: once the text stops for 5 s, read the session once. A refusal throws with its status, as `generateTextStrict` does.
> **Prove without paying,** using the throwaway OpenCode and a fake model server on 127.0.0.1 (`MANTA_EVAL_UPSTREAM`): (a) text arrives before the reply ends; (b) what the request holds beyond the instruction, in characters, against today's call; (c) no notification, job or window appears for the session. If OpenCode adds instructions of its own, report the size and any existing way to leave them out.
> **Measurement for the lead:** add `scripts/voice/stream-probe.mjs`, which times today's call and the stream on one made-up 24,000-character prompt, 10 runs each. Don't run it against a real model.
> **Checks:** the `writerStream` and `opencode` tests.
> **Done when:** success, refusal, abort before and during text, a lost stream and an unused writer are tested, each leaving no session behind.

### T5: all projects, no dead ends, nothing dropped
> **Goal:** steps 1, 2 and 4 in the commands, and the 180 limit where a command makes the sentence.
> **Start from:** main with T1 and T2. **Read:** `voice/commands.mjs`, `chooser.mjs`, `desk.mjs`, `records.mjs`, `projectQuestions.test.mjs`.
> **Own:** T5's row. **Forbidden:** `desk.mjs`, `records.mjs`, `lookup.mjs`, `wiring.mjs`, `index.mjs`, `text.mjs`, the renderer. If a sentence is missing in `text.mjs`, add only that sentence and report it.
> **Build:**
> 1. `ask_project`: remove `LOOKUP_MS` and the abort by a newer question. Speak each `onSentence`; at `PARTIAL_MS` without one, return the partial answer with `later`; after a partial, keep sentences for `later`. An objection aborts only the lookup it replaces.
> 2. `ask_all_projects`: `period` is one of `today`, `yesterday`, `week`, `recent`; `ack: "check"`; `sends: false`. A French sentence is translated as in 3.3.
> 3. `pass_to_chat` (`fallback: true`): the project as in step 4, his words from `ctx.words`, `ctx.hold({ kind: "message", … })`. `commit()` comes before the first call that changes anything. It sends through the same two calls and the same `noteId` as `tell_project`; share that code.
> 4. `project_status`: at most 180 spoken, the whole summary on the bar.
> 5. Chooser: `no_such_command` gains an optional `project`, checked with `projectByName`. Correct `whats_new` and the rules so a question about all projects goes to `ask_all_projects`, and one that names a project never does.
> 6. At least 24 new chooser cases, half French: all projects, one project, what waits for him, and requests no command does.
>
> **Checks:** tests `projectQuestions`, `chooser`, `french`, `answers`, `pageNotes`, `desk`.
> **Done when:** the acceptance of steps 1, 2 and 4 passes with the real desk, records and checks over fake readers.
> **Not done by you:** the paid chooser test.

### T6: say the first sentence sooner
> **Goal:** step 5, section 3.2, and the 180 limit in the lookup.
> **Start from:** main with T2 and T4, after the T4 gate. **Read:** `voice/lookup.mjs`, `window.mjs`, `wiring.mjs`, `writerStream.mjs`, `docs/reviews/2026-12-28-fix-design-voice-answers-2.md`.
> **Own:** T6's row. **Forbidden:** `desk.mjs`, `commands.mjs`, `chooser.mjs`, `records.mjs`, `opencode.mjs`, `writerStream.mjs`.
> **Build:**
> 1. The reply format of 3.2, read line by line. It must give the same result when the whole text arrives at once.
> 2. All checks on each line before `onSentence`; `withoutRefs` on spoken text only; the date of an old answer inside `room`.
> 3. Simple and full reading as in step 5, decided by code, and one full retry after "not found" or a refused first line.
> 4. `ahead` also opens the writer. It is closed if unused.
> 5. Attempts and times as in 3.6; the new `lookup` log fields.
> 6. `answer-eval.mjs` prints the mode and the time of the first sentence, and takes `--full` to force the full reading, for before and after.
> 7. Update `docs/repo-notes/voice-call.md` for all five steps, after rebasing on T5 if it is merged.
>
> **Settled:** nothing is said before its check. The prompt rules of 28 Dec (merged, waiting, dates, other projects) stay.
> **Checks:** tests `lookup`, `window`, `sourcePicking`, `wiring`, `projectQuestions`.
> **Done when:** the first sentence is given while a fake writer is still writing; an invented number in line 1 or line 2 is never said; a planted instruction and a stored secret reach neither voice nor bar; a question about last month takes the full reading; today's lookup tests pass, changed only for the new format and limit.
> **Not done by you:** the paid answer test.
