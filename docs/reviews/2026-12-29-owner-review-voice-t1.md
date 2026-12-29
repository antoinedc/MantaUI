# Owner review: voice T1, the call never goes silent (2026-12-29)

# Round 2
Reviewed: the fix since `95d473a5`, at `26a04a19` (`desk.mjs` and its test). Main's own changes left out. Names are made up.

**VERDICT: SIGN OFF. No blocking finding. It can merge.**

Method: every changed line read. The real desk was probed on a scratch merge of `26a04a19`, main `cd535878` and T2 `236cf335`; no conflict. Probes not committed. No model was called.
UNVERIFIED: real sound; the full check, which is @dev's report. Typecheck was not run on the scratch merge.

## Finding 1 is fixed
| Probe | Now |
|---|---|
| Stray words, answer ready 20 s later | Said at once, once. Call still open 55 s later |
| The same, 75 s later | Said at once, once. Call still open 55 s later |
| Stray words before the first answer | "Still looking." 9.4 s after Manta's question ended, then a filler every 5.4 s |

## The two choices
- **a. A filler doesn't restart the 8 s: accept.** Restarting would leave 8 s and more between fillers.
- **b. An answer isn't owed once the voice service is done with it: accept.** It is on the bar. Without this, a sentence the service refuses would keep the call open.
- **The known gap: agree, a note.** It needs a reply within about 5 s and a choice slower than 3 s; the median choice is 1.7 s.

## Checked
- **Sending.** After a late answer, "Yes, send it" sends nothing in English or French, even when the model picks the send: Manta asks what to say. After "No" to a card, a later "Yes" sends nothing.
- **Ending.** With nothing owed, the call ends after a minute. After End, no timer was left one second later, and nothing was sent for 200 s.
- **T2.** `wiring.mjs` passes the real records to the call. A command reading them through `ctx.records` got its sentence said and its list on the bar.

## Not blocking
1. **An answer that never settles keeps the call open, silent and billed, to the 55-minute limit.** Probed. No command gives a late answer today, so merging T1 can't cause it. T5 must close it: see the contract.
2. A *first* answer, unlike a late one, doesn't close "Should I send that or not?". If one is said in between, "Yes, send it" still sends. Same as before T1, and those words do answer that question.

## Tests, on the scratch merge
desk 90, news 36, log 6, answers 41, newsShutdown 3, projectQuestions 23, pageNotes 32, french 19, wiring 10, records 22, chooser 14, lookup 19, serviceMeta 14, wire 9: all 338 pass.

## Contract for T5: round 1's holds, with these additions
- **`later` always settles by `LATE_MS`, on T5's own timer.** Don't rely on the lookup or the records obeying an abort. Test: neither ever answers; the closing sentence is said by 120 s and the call ends a minute after it.
- **Records.** `ctx.records` has only `moved` and `one`. Import `sayMoved`, `sayPartial` and `withoutRefs` from `records.mjs`. Both reads take `{ slug, name }` projects.
- An aborted read **rejects**. Inside `later`, turn that into `null`.
- **Partial answer:** `ctx.show(full)`, then `ctx.speak(say, { kind: "partial" })`, then return `{ spoken: true, later }`. `sayPartial` already names the project, opens and closes: put nothing around it. Don't pass `full` as `detail`: it repeats `say`.
- It ends with "I'll tell you the rest.", so it always comes with a `later` that says something, unless the call ends or he objects.
- **All projects:** the same with `sayMoved`, kind `answer`, no `later`.
- After `ctx.show`, sentences spoken later in that turn don't add to the bar. Call `ctx.show` again.
- An unanswered question of Manta's holds fillers and late answers for 8 s; a late answer then closes it. T5 does nothing for this.

## Next
1. The lead merges T1. T2 merges in either order.
2. Live check after wave 2: during a slow answer, say something unclear and ignore Manta's question. The answer must still come.

---

# Round 1
Reviewed: `95d473a5` on `bb47ed54`, against `docs/superpowers/specs/2026-12-29-voice-fluid-calls.md`. Names are made up.

**VERDICT: CHANGES. One blocking finding, about 13 lines in `desk.mjs`. Everything else can merge as it is.**

Method: every changed line read, with its callers. Related tests run on a local merge with main `003115ba`. Temporary probes (not committed) drove the real desk with a voice that takes time. No model was called.
UNVERIFIED: real sound; how often a real call gets an `unclear` (no voice log is readable from here); the full check, which is @dev's report. Typecheck was not run on the merge.

## Blocking

### 1. A late answer is lost, and the call goes silent, when a question of Manta's stays unanswered
Choice (b). `quiet()`, `silent()` and `tick()` in `desk.mjs` all stop on `carry`, which any `unclear` sets and which has no time limit.

It takes one ordinary event: during a wait of up to two minutes, someone talks nearby or he thinks aloud, and it is taken for an unclear request. Manta asks "What should I do?", he ignores it, and then:

| Probe | Result |
|---|---|
| Partial answer, stray words, full answer ready 20 s later | Never said, not on the bar. The call ends "after a minute of silence", logged as undelivered |
| The same, answer ready 75 s later | The call ends within a second or so of the answer arriving. Never said |
| Stray words before the first answer | No filler for the 30 s watched. Nothing would have ended that silence but the answer |

This breaks "never drop a question" and "no gap over 5 s" in the case step 1 is for. The spec shares the fault: it told @dev to reuse the news rule for quiet moments. News that can't be said goes out as a notification; a late answer has nowhere else to go.

**What would pass:** Manta's question keeps the floor for 8 s after it was heard. Then fillers resume and an answer that is ready is said. The call doesn't end while an answer is owed. Saying the late answer drops Manta's question, so a "yes" to the answer can't send an older message.

I tried this in a scratch copy: the answers were said at once in the first two probes, and the filler came 8 s after the question in the third. All related desk-side tests passed except the one that asserts today's rule ("while Manta waits for his answer there is no filler, and a late answer waits too").

## The choices
| Choice | Ruling |
|---|---|
| a. Edited T5's test file | Accept. It follows the 1,200 limit and the fillers; nothing is weakened |
| b. Silence while Manta waits for him | **Change**, finding 1 |
| c. Spoken over: the rest goes on the bar | Accept, it is the spec. A cough also silences the rest; judge it on a real call |
| d. A filler before "stop" is understood | Accept. Only when the choice takes over 3 s; one short line |
| e. No list ever read: wait for one | Accept, not the original complaint. See below |
| f. News has empty times | Accept. News has no "end of his words" |

**(e) in detail.** The call reads the project list before it says it is ready. So his first question already has a list, and a hung read costs 1 s.
- The list comes from the box's own records, but it also counts what waits for him. That count normally comes from memory; after a break in OpenCode's event stream it asks OpenCode.
- Endless fillers therefore need the list to **fail** at the start and then **hang** on the question. Probe: 33 fillers in 3 minutes, no answer. Too rare to block.
- If it is ever seen: give up that first read after 4 s, so he hears "That didn't go through. Say it again."

## Checked and holding
- **Sending.** Nothing went after Don't send, "no", End, or speech still under way at 4 s. The go-ahead is given once; a second request for it is refused. A second card drops the first and only the second went.
- **Two slow questions, an interruption, two cards, then End.** Each question got its partial and its late answer once. Speaking over a late answer stopped it and left it on the bar.
- **After the end.** Nothing was sent to the window or the voice service for 200 s. A project read under way may still finish and make one last choice request, as before this change; nothing comes of it.
- **Today's behaviour.** Commands, news, answers, page notes and French pass their tests. The answer card sends the same message as before.
- **Log.** `sound` lines hold ids, codes and numbers only. No audio anywhere. `turn` keeps his words and Manta's, as before.
- **T3.** The card's kind is `message` or absent, which the merged wire accepts. The same line id replaces the text, and line breaks survive.
- **T2.** `records` is an optional dependency of the call, passed to commands untouched. T2's branch was not available here, so only the name in the spec was checked.
- **Merge.** No conflict with `003115ba`.

## Tests, on the merge with main
| Tests | Result |
|---|---|
| desk 82, news 36, log 6, answers 41, newsShutdown 3 (the T1 brief) | pass |
| projectQuestions 23, pageNotes 32, french 19, wiring 10 | pass |
| wire, chooser, lookup, voice service: 56 | pass |
| Call bar in the window: 39 | pass |

The `ServersCard` timeout @dev saw is in a file this branch doesn't touch.

## Not blocking
1. If the list read **fails** at once, the last good list isn't used and he hears "That didn't go through." Same as before. One line, worth taking with finding 1.
2. For an answer said sentence by sentence, the log keeps only the words up to its first sound; late answers' words aren't kept. That is what the spec asks. Remember it when reading logs after T6.
3. Before this change too: if the list hangs when he presses Talk, the call stays on "connecting". Look at it only if it is seen.

## Contract for T5
**Speaking**
- `ctx.speak(text, { kind, detail })` says a sentence now. `kind` is `answer` (default) or `partial`. Either ends the fillers.
- Sentences of one answer share one line on the bar. For a full text or a list, call `ctx.show(full)` **before** `ctx.speak(say)`, then return `{ spoken: true }`.
- `ctx.show` does nothing for a sentence returned as `say`. There, `detail` is **added** after it: start it with a line break for a list.
- The desk cuts speech at 400 characters. T5 keeps the 180.
- Once he has spoken over an answer or said stop, its other sentences go on the bar only. T5 needn't check.

**Outcome**
- `{ say, detail?, kind?, spoken?, remember?, ask?, later? }`. A returned `say` counts as `answer` unless told otherwise: set `kind: "partial"` for a partial and `kind: "other"` for a failure or "not found".
- `later` resolves to `{ say, detail?, remember? }` or `null`. `say` already holds "About Harbor: …". The desk picks the moment and says it once.
- The desk puts **no time limit** on `later`, and it keeps the call open. It must settle by `LATE_MS`.
- When `ctx.callSignal` aborts, or an objection replaces the lookup, resolve `null`. A rejection is logged as a failure and, in a live call, he hears "I couldn't finish looking that up."
- The desk logs `undelivered` itself, as its own `lookup` line. T5 never does.

**Fallback**
- One command has `fallback: true` and `ack: null`. It gets `{ wanted, project? }`; `wanted` may be null.
- The chooser never offers it to the model, and passes `project` on with `no_such_command`, through both its reading and its checks. `wiring.mjs` gives the chooser every command, so the filter goes in `chooser.mjs`.
- "Which project?" is returned with `ask: true`. On the next turn `ctx.words` is the first words, a space, then the new ones. Keep the first words in `ctx.talk` when asking; use them only if `ctx.words` starts with them, and clear them after. Only those words go on the card and to the chat.

**Card**
- `ctx.hold({ kind: "message", title, text, send })`. `title` is the project's name: the desk uses it in "Check Harbor's chat."
- `send(commit)`: call `commit()` just before the first call that changes anything. False: return `{ outcome: "waiting" }` and do nothing; the desk may call `send` again.
- Return `{ outcome: "sent" | "failed", say, detail? }`. After `SEND_MS`: `failed` with `t.unknownIfSent(name)`. Never retry. If the chat couldn't be opened, nothing went: say that instead.
- An error thrown after `commit()` is said as "I don't know if it went."

**Also there:** `ctx.records` (null when absent), and in `text.mjs`: `aboutLate`, `restMissing`, `couldntFinish`, `passingOn`, `notSentMessage`, `unknownIfSent`, `sentTo`.

## Brief for @dev (launch as written)
> **Goal:** a question of Manta's that he leaves unanswered never costs him an answer he is owed, and never leaves him in silence.
> **Start from:** branch `voice-t1-the-call-never-goes-job_ee7d94a2-e61b-4501-ae2a-d6012d860813` at `95d473a5`, with current main merged in.
> **Read:** finding 1 of `docs/reviews/2026-12-29-owner-review-voice-t1.md`; in `src/server/voice/desk.mjs`: `quiet`, `silent`, `armFill`, `deliverLate`, `tick`.
> **Build:**
> 1. A constant of 8,000 ms, counted from `lastAddressed`. Until then an unanswered question of Manta's (`carry`) holds back fillers and late answers, as now. After it, it doesn't.
> 2. News keeps today's rule: it waits for as long as `carry` is set.
> 3. Saying or showing a late answer clears `carry`. A filler doesn't.
> 4. `tick` wakes what waits once the 8 s are over. An answer that is owed always keeps the call open.
> 5. In `projectList`, a read that fails uses the last list read in this call, if there is one, and logs it.
>
> **Out of bounds:** other files, except `desk.test.mjs`. No new sentence, control or setting. Leave the 60 s silence limit as it is when nothing is owed.
> **Done when, in `desk.test.mjs`:**
> - Partial answer, then an `unclear` he ignores, then the late answer 20 s later: said once, call still open. The same at 75 s.
> - An `unclear` before the first answer: a filler within 10 s of the end of Manta's question, then more until the answer.
> - He answers Manta's question within 8 s: it is understood with the words behind it, and the late answer comes after.
> - "Should I send that or not?", then a late answer after 8 s, then "yes": nothing is sent.
> - With nothing owed, an unanswered question still ends the call after 60 s.
> - News still waits behind an unanswered question.
> - The list fails after one good read: the last list is used.
> - The test "while Manta waits for his answer there is no filler…" is changed to the 8 s rule.
>
> **Checks:** tests `desk`, `news`, `log`, `answers`, `newsShutdown`, `projectQuestions`, `pageNotes`, `french` with `npm run test:file -- <path>`. Then once, on Freestyle: `npm ci && npm run typecheck && npm test`, VM deleted after. Made-up names only.
> **Report:** branch, commit, each point with its test, the full check, departures.
> **On return:** send the branch to @tech-lead for a second look at that diff only.

## Next
1. The lead launches the brief. T5 waits for the merge; the contract above won't change.
2. Second look at the diff, then merge.
3. On the first real call after wave 2: during a slow answer, say something unclear and ignore Manta's question. The answer must still come.
