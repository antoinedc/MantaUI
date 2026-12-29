# Owner review: voice T6, read less and answer sooner (2026-12-29)

# Second look, `fa3bb212`
Against main `ebf1f84a`, which has T5 (#2563). Names are made up.

**VERDICT: DON'T MERGE YET. Two blocking findings, both in how a long sentence is said; about 10 lines. Everything else of the brief is met.**

Method: every changed line of `lookup.mjs` read. On a scratch merge with main, the 16 voice test files pass. Probes ran the real desk, T5's commands and this lookup together; main's lookup and this one were given the same data. Scratch versions of the fixes were tried, then thrown away. Nothing was run on a model.
UNVERIFIED: speed and accuracy (the lead's paid test), the full check (@dev's report).

## Blocking
### 1. With T5, a long first sentence is still cut in the middle
The lookup now gives a first sentence longer than the room whole. T5's `fit` (`commands.mjs`) then cuts it again, and it splits sentences by its own older rule. Real desk, answer in time and late alike:

| Reply | Spoken |
|---|---|
| "The new invoice export was merged … but it was then switched off for all of them because of a fault." | "Harbor: … but it was then **switched off…**" |
| "… went by post to M. Martin at the harbor office and to Dr. Omar at the bank, but neither …" | "Harbor: … at the harbor office **and to Dr.**" |

The same in French. It takes a first sentence over about 160 characters; the writer is asked for 100, but often goes over.
**Would pass:** `fit` keeps the first sentence whole up to 380 characters, and both files share one sentence rule.

### 2. Shortening a "list" can drop the "but", and a sentence can end at "p.m."
The rule takes any sentence with a colon and two separators, and applies to later sentences and to `open` too, so to whatever room is left.

| Reply | Spoken |
|---|---|
| "Where it stands: it is merged, but not installed on your box, and nobody has asked for it." | "Where it stands: **it is merged, and more on screen.**" |
| "Il reste un point : la page est prête, mais rien ne passe entre l'app et la box." | "Il reste un point : **la page est prête, et d'autres à l'écran.**" |
| "Nora replied at 5 p.m. and agreed to all of the points …" | "**Nora replied at 5 p.m.**" |

The first is the paid test's own error: merged, but not on the box. The colon rule was mine; counting a final "and" as a separator lets shorter prose in.
**Would pass:** a sentence holding a contrast or a negation is never shortened. The final "and" / "et" counts as a separator but is never where the cut is made ("between A and B"). A dot followed by a small letter doesn't end a sentence.

## The six points
1. **Same sources as main: yes.** 153 to 219 sources, three sizes of project: identical without reading ahead. With it, the same set; only two records with the same minute can swap. Dates are in order. One prompt line differs, the lengths asked.
2. **Reading ahead: yes.** The window is read once in 15 s, all else at each turn. An answered question is gone 2 s and 9 s later.
3. **Whole sentences: no,** findings 1 and 2. **Private or unchecked text: none.** Everything spoken or shown is checked and cleaned first; the new words are fixed text.
4. **Departures.** (a) Accept: it is main's rule. (b) Accept: those words were spoken on main. (c) Change, finding 2. (d) Note: the spec's section 8 is old; one line saying that step 5 replaces it is enough.
5. **With T5: finding 1 apart, they fit.** The room is 180 less the longest opening, "About Harbor: ", so either opening fits. `later` ends at 120 s on its own timer and stops the lookup. The bar gets `full`.
6. **`voice-call.md`:** text below.

## Not blocking
- A late answer shows what was said, then the rest, so task numbers in the spoken part aren't on the bar. An answer in time keeps them.
- With a very long project name and a first sentence near 380, the desk's 400 limit could still cut.

## `voice-call.md`: resolving the merge
Take the branch's version, then make these changes.

**Replace** "The lookup stops only on its caller's signal; today the command gives that signal at 15 s or for a newer question." with:
> The lookup stops only on its caller's signal: the end of the call, an objection to that question, or the command's 120 s.

**Replace** "`say` is whole sentences within `room` (180)" with:
> `say` is whole sentences within `room` (180 less "About <project>: ")

**Replace**, in "No silence", the last sentence ("A command marked `fallback` would run … nor `later`.") with:
> `ask_project` uses `later`; `pass_to_chat` is the `fallback` command.

**Replace**, in "What moved", "No command uses it yet." with:
> `ask_all_projects` and the partial answer of `ask_project` use it.

**Keep** main's bullets "A slow question", "All projects" and "What no command does" as they are, after the `ask_project` bullet. **Replace** main's last one ("Answers and summaries of a project are spoken in at most 180 characters…") with:
> - Answers and summaries of a project are spoken in at most 180 characters, without task or PR numbers, but for a single longer first sentence, said whole. The bar shows the whole answer.

**Drop** main's older sentences on 400 spoken characters, on a refused draft being "I couldn't look that up", and on only the window being read ahead.

## Brief for @dev (launch as written; the only one)
> **Goal:** no spoken answer stops mid-sentence or loses its "but", with T5 in place.
> **Start from:** `voice-t6-read-less-answer-sooner` at `fa3bb212`, current main merged in. Resolve `voice-call.md` with the text of this review; in the spec keep the branch's step 5 and main's other changes, and add at the top of section 8's T6 brief: "Step 5 replaces what this brief says about a simple reading."
> **Build:**
> 1. `lookup.mjs`: export the sentence rule and the 380 limit. A dot followed by a small letter doesn't end a sentence.
> 2. `shortList`: null when the sentence holds a contrast or a negation, in English or French (but, except, unless, without, not, no, nothing, none, never, "n't", although, however; mais, sauf, sans, pas, rien, aucun, jamais, cependant). The final "and" / "et" counts as a separator; the cut is only at a comma or semicolon.
> 3. `commands.mjs`: `fit` uses that sentence rule. A first sentence longer than the room is kept whole up to 380 characters; beyond that, today's cut. Remove its own copy of the rule.
>
> **Out of bounds:** everything else. No paid script.
> **Done when:** through the real desk and commands, English and French, in time and late: the replies of both tables are spoken whole, or left whole to the bar when they don't fit. A list of 12 plain items still ends in "and more on screen". A summary read by `project_status` follows the same rule.
> **Checks:** all of `src/server/voice/*.test.mjs` with `npm run test:file -- <path>`, then typecheck and the full check once on Freestyle, VM deleted after. Made-up names only.
> **Report:** branch, commit, each point with its test, departures.
> **On return:** the lead checks the table's sentences in the tests and merges if the checks are green and the paid test passed. No third owner look unless something else changed.

The paid test can go on: neither fix changes what the writer is asked. Reading its answers for a "but" lost before "and more on screen" would show how often finding 2 happens.

---

# After the paid test
Same commit, `9710d09c`. The lead ran 20 real questions once each on main, the branch and the branch with `--full`. Only counts and times are repeated here; every example is made up.

**VERDICT: CHANGES. The short reading goes.** Round 1 below said the design holds. It doesn't: my spec's "Read less" picks old text by words, and that can't see what replaced it. The brief here replaces round 1's.

## Causes
### 1. Sentences cut in the middle: CONFIRMED
Round 1's finding 1, now seen in about 9 of 40 real answers. When a sentence is longer than its share of the 180, `bySentences` falls back to cutting between words, with no mark. It happens to the first part and to what is still open. Both of the lead's shapes were reproduced, and one in French.

### 2. Older state said as the current one: mechanism CONFIRMED, not checked on the three real answers
On a busy project the newest 16,000 characters cover only the last hours. From the rest of the 48 hours, passages are taken **by the words of the question, not by time**. A long older record repeating those words wins; the short later message that changed things is left out.

Made-up cases, what the writer received:

| Question | Older state | Later message | Short | Full |
|---|---|---|---|---|
| How much budget is left? | "40 left of the 100" | "You raised the limit to 150, so 72 remain." | older only | both |
| Where does the search feature stand? | "live on the box" | "merged, not installed on the box yet" | older only | both |
| What is waiting for me? | "blue or green tiles?" | "Blue. Go." | older only | both |

So yes for the third: his answer holds none of the question's words, so it isn't picked. It is the likely cause of the choices listed as still waiting.

**Which questions can safely take the short reading? None that I can prove.** "Always include the newest state of what it quotes" needs to know which later message changed it, and only reading them all tells that. It would be safe when the whole 48 hours fit, but then it saves almost nothing. So every question gets the full reading.

### 3. No gain in time
- **Writing, 4.4 s against 3.2 s.** The full reading sends the writer the same sources as main (code compared), so the prompt's size isn't the cause. The longer `detail` is the likely one: the branch allows 1,000 characters and asks for all that is left out; main allows 200, and only for a list that didn't fit.
- **Reading, 1 to 3.5 s on the full path.** Partly the branch's own order: it finishes the short reading, then opens the tasks. Main does both at once.
- **The true "not found", 5.3 s against 2.1 s.** Short, then full: two calls. Gone with the short reading.
- **The 22.5 s answer.** Two calls. The log doesn't say why the first was refused. On main a refused reply is simply "I couldn't look that up".

## Is the lead's version sound?
**Yes: read ahead, speak 180, short reply, full reading always.** I would not cut `detail` below today's yet.

| | A. Today's bar kept (recommended) | B. Strict: no `detail`, reply of about 170 characters |
|---|---|---|
| What the bar shows against main | The same limits and rules: nothing less | See below |
| Lookup, script conditions (main: 4.95 s) | about 4.4 s | about 3.9 s |
| End of words to first sound (main: about 7.6 s) | **about 7.0 s** (6.3 to 7.5) | **about 6.5 s** (5.8 to 7.1) |

**With B he would no longer see:**
- on a list ("what was done today?"), what comes after the first three or four things. Today up to about 240 characters of them, plus 200 when they don't fit;
- on other questions, the second sentence: who, when, why. Today's answer may take 360 characters, against 170.

**Where the numbers come from**
- Choice 1.7 s (log) and first audio 0.9 s (library, 26 Dec), around the lookup: 1.7 + 4.95 + 0.9 = 7.55 s for main.
- Reading ahead: 0.5 s saved, a judgement. Main reads 1.1 s; the search and the opened tasks still wait for the choice, and main already reads the conversations ahead.
- B: 0.5 s more. The branch wrote 1.2 s longer for roughly 500 more characters, so about 0.25 s per 100; B writes about 200 fewer than main. Main's reply length wasn't given: unverified.
- The 11.8 s of the spec comes from real calls on a busier box. There, expect more than these figures.

**So 6.5 s is not reached with A, and only just with B.** The gain between them is under the lead's own noise. Build A, measure both, then ask him only if B is really faster.

## Measuring
1. `answer-eval.mjs --ahead`: starts reading, waits 1.7 s, then asks and counts from there. The script also runs on main's lookup, which has the same functions.
2. The same 20 questions, 3 runs each, main and branch in turn. Compare question by question; estimated median = 1.7 + lookup + 0.9.
3. B is the same run with three constants changed.
4. After release: median `answerMs` over at least 20 real questions, with `times.mjs`. That is the figure that counts.

**Pass:** no answer right on main and wrong, stale or missing on the branch; no cut sentence; median lookup below main's. If it isn't below, only the 180 characters are worth merging.

## Decisions for the user
None now. After the measure, if B is at least half a second faster: "Answers half a second sooner, but the bar shows only what is said, without the rest of long lists?" I recommend no.

## Brief for @dev (launch as written; the only one)
> **Goal:** a project answer as right as main's, said in whole sentences within 180 characters, that never takes longer than main's.
> **Start from:** `voice-t6-read-less-answer-sooner` at `9710d09c`, current main merged in.
> **Read:** "After the paid test" in this review; `lookup.mjs` on the branch **and on main**; `answer-eval.mjs`.
> **Build:**
> 1. **Remove the short reading:** `earliestNamed` and its tables, the `SIMPLE_*` limits, `readFirst`, `readAll`, `--full`, the `mode` log field, the separate `opened` reader. Put back main's `gather`, tracker reader, `windowOf` and `prepare`. Every question is read as on main, in one wait.
> 2. **Reading ahead:** keep the branch's list of reads. The window is used once, within 15 s, as on main. All the other reads start again at each `ahead` call, so nothing he settled in an earlier turn is still "waiting".
> 3. **What the writer writes: main's limits.** `happened` 240, `open` 120, `detail` 200 with main's rule ("almost always empty… only when a list he asked for did not fit"). Add: `happened` starts with one sentence of at most 100 characters that answers by itself, and `open` with one of at most 60. Keep the three limits as constants side by side.
> 4. **What is spoken,** in `forSpeech`, whole sentences only, in this order of priority within `room`: the first sentence of `happened` (date included); the sentences of `open` that fit; more of `happened`. What doesn't fit goes to `detail`. `happened` is still said before `open`.
>    - A sentence too long that is a list after a colon, with at least two separators: the whole items that fit, then ", and more on screen." / ", et d'autres à l'écran." (`text.mjs`).
>    - Any other first sentence longer than `room` is said whole, up to 380 characters. Longer than that, the reply is refused.
>    - A sentence doesn't end at the dot of "M.", "Mr.", "Mrs.", "Dr.", "env.", "p. ex.", a single capital or a short month.
>    - Remove the cut between words from everything spoken.
> 5. **`full`:** `happened`, `open`, `detail`, as now.
> 6. **Calls:** keep 35 s each and three at most. "Not found" is final: everything was read. A refused reply is asked once more with the same sources. Log why, as a code, in `stats.retry`.
> 7. **`answer-eval.mjs`:** `--ahead` as described under Measuring; print the retry's reason and the length of `say`.
> 8. **Docs:** `voice-call.md` for these rules, with round 1's point 7. In the spec, step 5: replace "Read less" by "Every question gets the full reading: passages picked by words miss what came later", the limits in 3.2, the log fields in 3.4, and the expected times with this review's.
>
> **Settled:** the full reading, today's bar, 180 characters, the writer and its effort. All checks before anything is said.
> **Out of bounds:** `desk.mjs`, `commands.mjs`, `chooser.mjs`, `records.mjs`, `window.mjs`. No control or setting. No paid script.
> **Done when:**
> - No spoken answer is cut mid-sentence. Tests in English **and** French, at room 172 and 180: a first sentence of 90 to 115 characters with an `open` of 75 to 105; "Three decisions wait for you: …" with a long `open`; "Merged today: a, b and Nora's …"; the same with an "As of…" date; a list of 12 items; a first sentence of 199; "M. Martin" and "Dr. Omar". Each asserts that every spoken sentence is a whole one of the reply or a list ending in the new words, and that the rest is in `detail` and `full`.
> - The three cases of the table under Causes, with 40 newer long reports: the prompt holds the later message whole, after the older one in date order. These tests fail on `9710d09c`.
> - A question open at one `ahead`, answered, then `ahead` again 2 s and 9 s later: not in the prompt. The window is read once.
> - The sources sent equal main's on one rich fixture (window, search hits, opened tasks, questions).
> - "Not found" makes one call. A refused reply makes two, with the reason logged.
> - The branch's tests on secrets, planted instructions, invented numbers, 35 s and abort still pass. An abort during the reading resolves at once.
>
> **Checks:** tests `lookup`, `window`, `sourcePicking`, `projectQuestions`, `desk`, `french`, `wiring` with `npm run test:file -- <path>`. Then once on Freestyle: `npm ci && npm run typecheck && npm test`, VM deleted after. Made-up names only.
> **Report:** branch, commit, each point with its test, the full check, departures, and the size of `lookup.mjs` against main's.
> **On return:** @tech-lead reviews the diff against main, and the lead reruns the paid test. Both must pass before the merge.

## Merge order
Unchanged: after both pass, T6 can merge to main before T5, but isn't released without it.

---

# Round 1, before the paid test
Its brief, its finding 3, its judgement of departure (a) and "the design holds" are replaced by the section above.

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
