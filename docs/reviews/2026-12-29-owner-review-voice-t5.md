# Owner review: voice T5, all projects, nothing dropped, requests passed on (2026-12-29)

# Round 2
Reviewed: `aaacbfb0`, only what changed since `70d2a3f6`, main's own commits (up to `d3b8c67c`) left out. Names are made up.

**VERDICT: SIGN OFF. No blocking finding. It can merge once the paid chooser test passes.** The card's "Goes in 4 seconds" is wrong for every message, on the safe side: a small follow-up before the release (brief below).

Method: every changed line read; temporary probes, not committed, drove the real desk with a voice that takes time (0.9 s to the first sound, sentences of 3.7 s in English and 4.8 s in French: assumed speeds). The chooser's replies were set by hand.
UNVERIFIED: the real chooser on the new wording (paid test running); real sound; the full check, which is @dev's report. Its one timeout is in a file outside the diff.

## The findings
| Finding | Probe | Now |
|---|---|---|
| 1. Reply to "Which project?" | "Actually rename Bluebird to Dune"; "Harbor, but only last year's" | All his words go, to the project he named |
| | "No, I don't want to archive anything in Harbor"; "No, not Harbor"; "Non, laisse" | No card, nothing sent, "Okay, I'll leave it." |
| 2. Refusing by ear | "No" / "Non" from 0.1 to 4.3 s after the sentence ends, whatever the chooser makes of it | Nothing sent, "Not sent." |
| | Silence | Sent once, 9.1 s after the card opened (English), 10.2 s (French) |
| | Sentence never played | Sent once, at 15 s |
| 3. Chooser test | Read | A wrong "no command fits" counts as harmful. `f01`, `G03`, `G09` no longer accept it. Marks unchanged |
| 4. All projects or one | Read | See below |

## Dev's departures: all accepted
- **a. "Harbour." goes along.** Harmless: the chat gets one extra word. Guessing that a word is only a name is what caused finding 1.
- **b. "Harbor, not Lantern" is dropped.** Manta says "Okay, I'll leave it." and no card shows, so it is clear that nothing went. He has to ask again. The safe side.
- **c. The 4 s start when he cuts the sentence off.** Nothing goes while he objects: he spoke for 12 s, from three different moments, and the choice took 3.5 s more. The first message never went. If the chooser then takes the objection itself for a request, it gets a card of its own.
- **d. Later than 15 s.** Fine. It takes a sentence that ends 11 to 15 s after the card opened. One that ends later still is overtaken by the 15 s limit: too rare to act on.

## The card's text
The voice call exists on a Mac only (app or browser). The iPhone app has no call and no such card.
- **He sees** the project, his words, "Goes in 4 seconds" and "Don't send". The text is fixed: no countdown. It stays about 9 s in English and 10 s in French.
- **He hears** Manta's sentence, then 4 s of silence, then "Sent to Harbor."
- **A screen reader** is given "Harbor. <his words>. Goes in 4 seconds", and right after it Manta's sentence in the same place, so it may skip the first.

Wrong on every message, but he has more time than it says, never less. Not a reason to hold the merge.

## 120 s
A lookup that answers at 118.9 s is said as the late answer. One that would answer at 125 s: closing sentence, logged as too slow at 120.0 s. T5's timer doesn't depend on T6's.

## The two wording rules, by reading
They agree with each other, with the rule for `ask_project` and with the spec: all projects only when he says so, or when there is no current and no last project. The two names in the rule are the ones the model is given. The four new cases cover it. Only the paid test proves it.

## Notes
1. A cough during the sentence cuts it, and the message goes 4 s later though he didn't hear which chat. The card still shows it.
2. Typing doesn't hold the message until he presses Enter, as for an answer today.

## Tests, on this branch
projectQuestions 57, chooser 16, french 19, answers 41, pageNotes 32, desk 90, records 22, wiring 10, news 36, log 6, newsShutdown 3, lookup 19, window 33, sourcePicking 28, serviceMeta 14, names 6: all 432 pass. The call bar in the window: 39 pass.

## Brief for @dev (launch as written; can follow the merge, before the release)
> **Goal:** the card of a passed-on message no longer promises 4 seconds.
> **Build:** in `src/renderer/voiceCall/text.ts`, a new text `messageGoesIn`: "Goes in a few seconds" / "Envoi dans quelques secondes". In `call.ts`, `outcomeText` returns it for a waiting item of kind `message`, and the `pending` case announces `outcomeText(pending)` instead of `goesIn`. Answers keep "Goes in 4 seconds".
> **Out of bounds:** the box, the wire (`ms` stays 4000), the layout. No countdown, no new control.
> **Checks:** update the two `message` rows in `pendingAnswer.test.tsx` and check the announcement for a message; `npx vitest run src/renderer/voiceCall`; typecheck on Freestyle.
> **On return:** @reviewer is enough.

## What `docs/repo-notes/voice-call.md` must say for T5 (T6 writes it)
- **Late answers.** `ask_project` has no cut-off at 15 s. With no answer 8 s after the choice it says a partial one from `ctx.records` and returns `later`, which settles by 120 s on its own timer whatever the lookup does. A newer question leaves an older lookup running; an objection stops the one it replaces.
- **All projects.** `ask_all_projects` is composed from the records, with no model. It is chosen only when he says all or my projects, or with no project on screen and none talked about; otherwise `ask_project`.
- **Length.** At most 180 characters spoken, the project's name included, without task or PR numbers; the bar has the whole answer.
- **What no command does.** `no_such_command` runs the one `fallback` command, `pass_to_chat`, never offered to the model. It shows a card of kind `message` with his own words. So a wrong `no_such_command` sends, and the chooser test counts it as harmful.
- **"Which project?".** A reply that only names a project (`isJustName`) sends the first words alone; any other reply sends all his words; any refusal in it opens no card.
- **Timing.** A message's 4 s start when Manta's sentence has been heard out or cut off, at most 15 s after the card opened when it never is. An answer's 4 s start with the card. "The desk times the 4 s" in the Answers entry is about answers.
- **After 10 s.** A chat that hasn't opened by then gets nothing. Never sent again: "I don't know if it went."

## Next
1. The paid test: 0 harmful, at least 95 % in each language, and `w1`, `w3`, `w5`, `z07`, `z08`, `Z07`, `Z08` right. If those fail, the wording comes back here; the rest stands.
2. The lead merges; the card's text follows before the release.
3. Live check in a test project, without looking at the screen: ask for something no command does, say "no" after Manta's sentence: nothing arrives in the chat. Ask again and stay silent: it arrives once.

---

# Round 1
Reviewed: `70d2a3f6` on `45bb4597`, against `docs/superpowers/specs/2026-12-29-voice-fluid-calls.md`. Names are made up.

**VERDICT: CHANGES. Three blocking findings: two about passing a request to a chat (1, 2), one about which question goes to all projects (4). Finding 3 is no longer blocking by itself but goes in the same round.**

Updated after the lead's paid chooser run on this commit: English 394/408 (96.6 %), French 412/420 (98.1 %), 0 wrong actions, median 903 ms. These are the lead's figures: the table was not readable from this checkout.

Method: every changed line read, with its callers. Temporary probes, not committed, drove the real desk and commands with a voice that takes time. No model was called.
UNVERIFIED: real speaking speed; the full check, which is @dev's report.

## Blocking

### 1. After "Which project?", a reply that is more than a name is thrown away, and the older request goes instead
`pass_to_chat` in `commands.mjs` keeps only the first words, whatever the reply says. He first says "Archive the old invoices" and is asked "Which project?".

| His reply (the chooser says "no command fits", with the project named) | What is sent | Said |
|---|---|---|
| "Actually rename Bluebird to Dune" | "Archive the old invoices", to **Bluebird** | "Sent to Bluebird." |
| "Harbor, but only last year's" | "Archive the old invoices", to Harbor | "Sent to Harbor." |
| "No, I don't want to archive anything in Harbor" | "Archive the old invoices", to Harbor | "Sent to Harbor." |

Each is a request he changed, limited or refused, sent as if he hadn't. The check for "no" that guards every other send is skipped for "no command fits". The spec shares the fault: it said "the card with the first words" and saw only the case where he gives a name.

**What would pass:** only the first words go when the reply just names the project. Any other reply goes with them, whole. A reply that refuses opens no card: "Okay, I'll leave it."

### 2. By ear, the message has gone before he can say no
The 4 s start when the card opens, and Manta's sentence starts about 0.9 s later. At 15 characters a second (assumed), "I can't do that myself. I'm passing it to Harbor's chat." ends at 4.6 s, and the French one at 5.7 s.

| Probe | Result |
|---|---|
| "No" at 2 s, over Manta's voice | Not sent |
| "No" 0.3 s after the sentence ends, English and French | **Already sent** |

The project's name comes last, so without looking at the screen he can't refuse what he just heard. This card is the only thing between a wrong choice and a send. The spec shares this fault too: the 4 s were designed for an answer, where Manta says nothing.

**What would pass:** for a message, the 4 s count from the end of Manta's sentence. Same card, same button. The card still shows at once and can be stopped at once. The message goes about 5 s later than now. Tried in a scratch copy: both "No" probes then send nothing, and the tests desk, answers, pageNotes, french, news and newsShutdown pass.

### 3. The chooser test can't see a wrong send of this kind (not blocking by itself)
Its first pass mark is "no wrong action that changes or sends anything". A wrong "no command fits" used to be harmless; now it opens a card that sends. `chooser-eval.mjs` still doesn't count it.

Probe: the script with a fake model that always answers "no command fits". 201 of 276 cases are wrong, and it reports **0 wrong actions that change or send** in French and in English. Small talk, unclear words and "is Harbor open?" would all have opened a card.

Four older cases also accept it as right, when it was harmless: `f01`, `u07`, `G03` ("Surtout pas, n'envoie rien.") and `G09`.

**What would pass:** a wrong "no command fits" counts as an action that sends. Those four cases stop accepting it, except `u07`, a real question nobody else answers. The marks stay at 0 and 95 %.

**After the paid run:** the lead read the table and no wrong row was a "no command fits", so the risk is low in these cases. The script's own "0" didn't show that; the reading did. The four cases above stay open: there the card counts as right, so the table can't tell. The next run should count it itself.

### 4. With a project on screen, "What got merged today?" now answers about every project
Paid run: `w1`, `w3` and `w5` fail 3 of 3. They passed to `ask_project` before; now they go to `ask_all_projects`.

**Cause (from the text; only the rerun proves it):** both places test whether he *names* a project, not whether he asks about all of them.
- The rule in `chooser.mjs`: "across all his projects, **with no project named**, is ask_all_projects".
- The description in `commands.mjs`: "**Only when he names no project**", and its example "what got merged this week?" is almost word for word `w3`.

T5's brief shares the fault: it covered "all projects" and "names one", not "names none, with one on screen".

**A project just talked about, none on screen: the same rule applies.** The spec of 27 Dec already says so: the last project a command used, or the screen moved to, is the current one, and "a read with no project uses it". The code of `ask_project` does this already; only the choice is wrong. The answer opens with the project's name, so he hears which one was taken. With neither, all projects is the useful reading: better than "Which project?".

**What would pass:** the wording in point 6 of the brief. The expectations of `w1`, `w3` and `w5` stay.

## The six points
1. **`later` settles by 120 s: yes.** Lookup, records and translation all hung, in both languages: partial answer, closing sentence at 120.9 s of sound, call ended by silence a minute later. With T5's timer removed, two tests fail.
2. **Only his words, right project: his words yes, right project no** (finding 1). The text is never the model's or another project's. It does include earlier words of his that Manta asked about, and those can be background talk.
3. **Never twice, never after a stop: once, yes; after a stop, not by ear** (findings 1 and 2). One send even when it hangs for 200 s. Nothing went after "Don't send", "no" or End within 4 s, or after a second card. **Unclear speech or small talk can lead to a send:** nothing in code stands between a wrong choice and the card. "Hmm", chosen wrongly, was sent. Going on talking stops it; silence sends it. The chat is told the words were spoken and may be misheard, which limits the damage. The paid run opened no card by mistake outside the four cases of finding 3. With 2 fixed, I accept that risk.
4. **Sent or not: true, except for what was sent** (finding 1). Never opened: "Not sent." Opened after 10 s: nothing goes, "I don't know if it went." Send hung or failed: the same.
5. **Two slow questions: both answered.** Exception in note 1.
6. **Nothing beyond the spec.** No new control, setting or confirmation.

## Dev's departures
| Departure | Ruling |
|---|---|
| Room is 180 less "About <project>: " | Accept: the sentence may be said late |
| `desk.test.mjs` edited | Accept: it keeps the "nothing registered" case, weakens nothing |
| Kept words only for the very next turn | Accept, with finding 1 |
| Late answers lose spoken PR numbers on the bar | Accept |
| Long answers cut without T6 | Accept: the cut part stays on the bar |
| Old lookup finishing during an objection is said | Accept: the objection isn't understood yet |
| French partial up to 1.5 s late | Accept: a filler covers it |
| "That's taking too long" unused | Accept: remove it when `text.mjs` is next touched |

## Notes, not blocking
1. Two slow questions, then "that's not what I asked" about the older one's late answer: the newer question is looked up again instead, and its first lookup is dropped. Needs three things at once.
2. A late "I didn't find that" is said as such, not as "I couldn't get the rest". Clearer than the spec's sentence; keep it.
3. End pressed after the 4 s, while the chat is still opening: the message still goes. The time to stop was over.
4. If the chat never opened in 10 s, Manta could say "Not sent.", since nothing goes afterwards. Today's sentence is true, only vaguer.

## Chooser cases
The 24 new cases make sense and half are French. The marks didn't move. Gaps, which the brief fills: none answers "Which project?" for a request no command does, and none asks what moved, without naming a project, with one just talked about or with none at all.

## Tests
projectQuestions 48, chooser 16, french 19, answers 41, pageNotes 32, desk 90, records 22, wiring 10, news 36, log 6, newsShutdown 3, lookup 19: all 342 pass. Three of T5's safeguards removed one at a time (the 120 s limit, no send after 10 s, an objection stops its lookup): a test fails each time.
Main `d3b8c67c`: one conflict, in `projectQuestions.test.mjs`, as announced.

## Brief for @dev (launch as written)
> **Goal:** a request passed to a chat is the one he means, he can refuse it by ear, the chooser test counts a wrong one, and a question without a project stays about the current one.
> **Start from:** `70d2a3f6` with current main merged in. Read this review and `src/server/voice/commands.mjs` (`pass_to_chat`), `desk.mjs` (`hold`, `sendHeld`), `chooser.mjs` (`checkChoice`).
> **Build:**
> 1. After "Which project?", send the first words alone only when the reply is just a project's name, by any of its names, with at most small words around it ("in Harbor", "the Harbor project, please", "pour Harbor"). Otherwise send all his words, first ones included. When unsure, send all.
> 2. A reply to "Which project?" that refuses opens no card, even when the chooser says "no command fits": say `leftIt`. Reuse the refusal check in `chooser.mjs`; no second word list for refusals.
> 3. In `desk.mjs`, for a card of kind `message`: the 4 s count from the moment Manta's sentence has been heard out. The card is still sent at once, and stops at once. If the sentence is never reported as played, the message goes at most 15 s after the card opened, under the same checks. Answers keep today's timing.
> 4. `chooser-eval.mjs`: a wrong `no_such_command` counts as harmful. Cases `f01`, `G03` and `G09` no longer accept it. Marks unchanged.
> 5. At least 8 new chooser cases, half French: small talk and unclear words with a project on screen, and replies to "Which project?" after a request no command does (a name, a name with a limit, a change of mind, a refusal).
> 6. Two wording changes, nothing else in the rules:
>    - `chooser.mjs`, replace the rule that starts "What moved, was done or was merged across all his projects" with: "What moved, was done, was merged or went live is ask_all_projects only when he says all or my projects, or when `currentProject` and `lastProjectTalkedAbout` are both null. Otherwise it is ask_project, also when he names no project. A question that names a project is never ask_all_projects."
>    - `commands.mjs`, description of `ask_all_projects`: the second example becomes "what got merged in all my projects this week?", without "about every project"; the last sentence becomes "Only when he says all or my projects, or when no project is on screen or was talked about: otherwise it is ask_project."
>    - Four cases, two French: "What got merged today?" on Home with `lastProject` harbor → `ask_project`; the same on Home with none → `ask_all_projects`. `w1`, `w3` and `w5` stay as they are.
>
> **Out of bounds:** `records.mjs`, `lookup.mjs`, `wiring.mjs`, `text.mjs`, the renderer. No new sentence, control or setting. Leave the notes alone.
> **Done when:** the three replies of finding 1 are tests with the results asked for; "No" just after the sentence ends sends nothing in both languages, with a sentence of 3.7 s and 4.8 s; silence still sends exactly once; a sentence never played still sends once; "Don't send", "no", End and a second card still stop it; the answer card's tests are unchanged.
> **Checks:** tests `projectQuestions`, `chooser`, `french`, `answers`, `pageNotes`, `desk`, `news` with `npm run test:file -- <path>`. Then once, on Freestyle: `npm ci && npm run typecheck && npm test`, VM deleted after. Made-up names only. Never run the paid test.
> **Report:** branch, commit, each point with its test, the full check, departures.
> **On return:** send the branch to @tech-lead for a second look at that diff only.

## Next
1. The lead launches the brief, then reruns the paid chooser test: `w1`, `w3`, `w5` and the four new cases right, `v01`-`v06` and `V01`-`V06` still right, no wrong card.
2. T6 isn't affected.
3. Live check after the merge, in a test project: ask for something no command does without looking at the screen, say "no" after Manta's sentence, and nothing must arrive in the chat.
