# Owner review: voice T6, read less and answer sooner (2026-12-29)
Reviewed: `9710d09c` against main `d3b8c67c` (7 files differ), spec `2026-12-29-voice-fluid-calls.md` step 5 and 3.2. Names are made up.

**VERDICT: CHANGES. Three blocking findings, all in `lookup.mjs`, small. The design holds.**

Method: every changed line of `lookup.mjs` read, with its callers and readers. Temporary probes (not committed) ran the same cases on this branch and on main's lookup. A scratch version of the three fixes passed today's tests (lookup, window, sourcePicking, projectQuestions, french, desk), then was thrown away.
UNVERIFIED: how the real writer behaves and the 6.5 s (the lead's paid test); real sizes on the box; T5's code (its branch can't be opened from here); the full check, which is @dev's report.

## Blocking

### 1. An answer slightly too long is cut in the middle of a sentence
`forSpeech` → `bySentences` → `atWords`. When the first sentence doesn't fit beside what is awaited, it is cut between words with no mark, and the next one is glued on.

| Writer's reply, room 172 | Spoken |
|---|---|
| 115 + 79 characters (asked: 105 + 57) | "…the export is live too for all of them **except those on The second review** and your go-ahead on the new calendar page **are still**" |
| 104 + 49, within what was asked, answer three days old | "As of 26 December: … except those on **the old yearly The review** of the calendar page is still awaited." |

Main says all of these whole: its limit is 400. At 180 a small overshoot is enough, and the date isn't counted in what the writer is asked for. The spec promises whole sentences, and a cut exception changes the meaning.

**Passes when:** a sentence is spoken whole or not at all. If the first one doesn't fit beside what is awaited, the awaited part goes to `detail`. Only a first sentence longer than the whole room is cut, ending in "…".

### 2. A question he just answered is still announced as waiting
`ahead` keeps every read for 15 s. The reads of one turn that wasn't a question serve a later one.
- Probe with the real desk: "Blue" answers the open question; 3 s later, "What else waits for me?". The writer still gets that question as waiting now. On main it doesn't.
- New here: until now only the conversations were read ahead, not what waits or runs.
- He answers by voice and asks what is left: an ordinary sequence. The 4-second card fits inside the 15 s.

**Passes when:** each turn starts again everything but the window (the conversations). These reads are cheap: shared for 3 s, or about 5 to 50 ms.

### 3. Some questions about the past stay on the short reading, and its prompt prevents the fallback
- Not recognised as an earlier time: "since the beginning", "depuis le début", "in 2025", "this quarter", "last summer", "two nights ago", "before Christmas".
- The prompt then says: if he asks about an earlier time, "say that you only have everything since then". That counts as an answer, so the full reading never runs.
- On a busy project "since then" was 10 minutes ago in the probe (made-up volume). Main holds up to 48 hours.

**Passes when:** on the short reading, the prompt asks for "not found" in that case; the full reading follows, and keeps today's line. Don't add a longer list of words: this covers every wording.

## The seven points
1. **Fallback: not in every case.** An objection, an unknown name, a window not all read and no source all go full. Earlier times: finding 3. "Not found" after the short reading alone is possible in one case: two writer calls used up, then "not found" on the third (probed, rare). One line, in the brief.
2. **Reading ahead: partly.** Nothing paid, nothing written, right project only (a set read for another project is dropped). It is **not** dropped when the choice is something else: finding 2. No pile-up: 8 turns in 24 s on one project started 2 window reads; alternating between two projects started 8, as on main, each limited to 6 s off the main thread.
3. **Writer: yes.** 35 s each, 3 at most, an abort stops it at once. **35 s is per call, not in all.** The slowest probe took 118.9 s, before finding the model, which has no limit here. So T5 settles within 120 s only by its own timer, as T1's contract asks. Check that in T5's review.
4. **Secrets and planted instructions: yes.** Stored secret, phone and e-mail in the spoken part, the overflow and `detail`: gone from `say`, `detail` and `full`. Cleaning comes before any cut. Reading ahead doesn't bypass it. `detail` never goes to the voice service.
5. **Invented numbers: yes.** `happened` and `open` are checked whole against every source sent, before numbers are removed or anything is cut. Numbers written as words aren't checked, as before.
6. **Main thread: yes.** Conversations are read in the worker. The tracker's 100 tasks took 5 ms and 2,000 events 10 to 53 ms. Choosing the text blocks 31 ms for 290,000 characters (main: 26) and 66 ms for 580,000 (main: 44). Made-up data.
7. **`voice-call.md`: true but for four points:** the times it recognises (finding 3); "used once, within 15 s" (finding 2); "not found" (point 1); "only the call's signal stops a lookup", which is false until T5, since the command still stops it at 15 s or for a newer question.

**To add with T5:** `ask_all_projects` and its periods; the partial answer at 8 s, the late one, the end at 120 s; a newer question no longer stops the first, an objection stops only its own; `pass_to_chat` as the fallback, with the message card; `project_status` at 180; the bar shows `full`. Remove "none is marked yet", "nor `later`" and "No command uses it yet".

## Dev's departures
- **(a) Full reading for a time the short one doesn't cover: accept.** A list of today's work from extracts would miss things. It does make "today" and "this morning" slow on a busy project: 16,000 characters reach back about 3 hours at 125 turns a day (scaled from the made-up replay of 28 Dec: 60,000 = 10.2 h). Other questions stay short. If `mode` is full for more than about a third of real questions, the median is at risk: look at it then. A window not all read also goes full: accept, how often is unknown.
- **(b) Words that don't fit go to `detail`: accept,** with finding 1.
- **(c) `mode` and `attempts` in the log: accept,** it is the spec.
- **(d) Prefix over 180 and numbers off the screen until T5: accept,** not released alone.

## Merge order
Once the three are fixed, **merging to main before T5 is safe**: voice is off unless switched on, nothing ships without a release, and today's commands work with it (projectQuestions, desk and french pass). Don't release any box version from main between the two merges: a retry would end in "That's taking too long".

## Not blocking
1. Stopping while the window is still being read starts the full reading and waits for it, up to 7 s in all. Nothing is said and no writer is called. One line, in the brief.
2. After a second look that fails, the same full prompt is sent again. It is what the spec asks.

## Tests run here
lookup 40, window 33, sourcePicking 28, wiring 10, projectQuestions 23, desk 90, french 19, pageNotes 32, answers 41, news 36, records 22, chooser 14, log 6: all pass. None covers the three findings.

## My spec
It shares two faults: "used once, within 15 s" was safe for conversations, not for what waits; and it kept a prompt line written for a 48-hour window.

## Brief for @dev (launch as written)
> **Goal:** the shorter reading never makes a right answer cut, out of date or missing.
> **Start from:** `voice-t6-read-less-answer-sooner` at `9710d09c`, current main merged in.
> **Read:** this review; in `src/server/voice/lookup.mjs`: `forSpeech`, `bySentences`, `ahead`, `instruction`, `readFirst`, the final loop.
> **Build:**
> 1. `forSpeech`: whole sentences only. If the first sentence of `happened` (date included) doesn't fit beside what is awaited, the awaited part goes to `detail`. If the first sentence of `open` doesn't fit its share, it goes there too. Only a first sentence longer than the room is cut, between words, ending in "…". In the prompt, keep 20 characters of `happened`'s limit for the date.
> 2. `ahead`: a fresh set of the same project keeps its window read, its start time and its age. Every other read starts again at each call.
> 3. `instruction`: on the short reading, a question about a time before `reach` must get `"found": false`. The full reading keeps today's line.
> 4. "Not found" on the short reading with no call left is a failure (`lookupFailed`), never "I didn't find that".
> 5. After a stop during the first reading, don't start the full one.
> 6. `voice-call.md`: these rules, and what stops a lookup until T5 is merged.
>
> **Settled:** the sizes, 35 s, three calls, departures (a) to (d). No longer list of time words.
> **Out of bounds:** every other file except `lookup.test.mjs`, `window.test.mjs`, `sourcePicking.test.mjs`. No new sentence, control or setting.
> **Done when (tests that fail today):**
> - Room 172: replies of 115 + 79 characters, and of 104 + 49 three days old, are spoken in whole sentences; what is left out is in `detail`.
> - A first sentence of 199 characters ends in "…" within the room.
> - A question open at one `ahead`, answered, then `ahead` again 2 s and 9 s later: the prompt no longer holds it. The window is read once.
> - "What have we shipped since the beginning?" on a busy window: the short prompt asks for "not found", and the answer comes from the full reading.
> - Two calls that time out, then "not found": not said as "I didn't find that".
> - A stop while the window hangs resolves at once and opens no task.
>
> **Checks:** tests `lookup`, `window`, `sourcePicking`, `projectQuestions`, `desk`, `french` with `npm run test:file -- <path>`. Then once on Freestyle: `npm ci && npm run typecheck && npm test`, VM deleted after. No paid script. Made-up names only.
> **Report:** branch, commit, each point with its test, the full check, departures.
> **On return:** send the branch to @tech-lead for a second look at that diff only.

## Next
1. The lead launches the brief. The paid test running now covers `9710d09c`: read its answers for cut sentences and "I only have everything since". Because points 1 and 3 change what the writer is asked, run it again on the fixed branch, with and without `--full`.
2. Second look, then merge. Release only with T5.
3. Live check: answer a question by voice, then ask at once what else waits; it must not be named.
