# Owner review, round 2: answering Manta's questions by voice (2026-12-29)
Reviewed: `b018bdb2` on `7cb9117f`. Round 1 is `2026-12-28-owner-review-voice-answers.md`, on its own branch. Names are made up.

**VERDICT: SIGN OFF. No blocking finding. It can merge once the paid command test and the real French call pass.**

COMMIT: `b018bdb2`. UNVERIFIED: how often the model picks the answer command for a question (paid test); how speech is written down, question marks included (real call); the card in the running app.

Method: every changed line read. The real desk, checks and lock were driven with the model's answer forced: about 50 sentences as a first answer, 17 during the 4 seconds, 21 timings of a take-back during the read, 42 option texts in three places. The probes were temporary and are not committed. No model was called.

## The five fixes and the note
| Round 1 | State | Evidence |
|---|---|---|
| 1. French risky words | Fixed | 22 risky phrases need a tap at Ask, in the label, the description and the question; 20 everyday ones never do. With the autonomous settings only the spending ones do |
| 2. A question isn't a choice | Fixed, one gap: see ruling 2 | All the round 1 sentences ask back; plain choices still go |
| 3. Taking it back | Fixed | Everything in the round 1 table drops the answer and the card says so; "Oui" and another command let it go once |
| 4. Old question, other screen | Fixed | After a move to a page with notes, "La deuxième" sends nothing, shows the question again, and the model isn't told of the old one |
| 5. Stop during the read | Fixed | Don't send, "Non", new speech and End all count until the engine is called. Noise only delays |
| Recorded action | Done | No second classification; with no recorded action a tap is still needed |

**Seams checked**
- Showing a question moves the window to Home. That move is reported before the "shown" reply, so it doesn't make the box forget the question it just showed.
- News stays quiet while an answer is held or being read. "Send the second one" on a page still sends note 2 and answers nothing.

## Rulings on what @dev reported
1. **Words said while the card is being prepared: not blocking.**
   - "La deuxième non, attends" in one turn asks back. So does "non, attends" begun before the choice is used.
   - Said later, it still drops the answer if the card is up by the time his words are understood. In the simulation (speech 0.7 s, starting 0.2 s after the choice; understanding 0.6 s) reads up to 1.4 s were safe and reads from 1.6 s let the answer go.
   - A project's question is read from the box's own store, with no outside call. Only a tracker question uses the slower Needs you read (typically 0.7 s, 4.5 s for the slowest call in a typical minute, on 22 Dec 2026, before later speed work; not measured again).
   - Even then the card shows its full 4 seconds with Don't send.
   - Smallest fix if it is ever seen: while an answer is being prepared, remember that later words were neither a clear yes nor another command, and don't put it on hold.
2. **"You recommend that" without a question mark: not blocking; the paid test decides.** The same gap lets "Que recommandes-tu" and "Tu recommandes" through when the question mark is missing. It takes a missing mark and the wrong command from the model, and the card still shows.
   - Add those three, without the mark, to the command test, expecting anything but an answer.
   - If the model answers for any of them, fix it before merging: for `recommended`, ask back when his words start with "que", "tu", "vous" or "you". One condition in `isPlainChoice`; "Prends celle que tu recommandes" and "Go with your recommendation" are unaffected.
3. **English "Okay" drops the answer: accept.** Same rule as for messages; nothing wrong goes.
4. **French patterns matching English "mail", "fusion", "retire"…: accept.** The cost is a tap.
5. **"One second" / "Une seconde" asks which option: accept.** Nothing goes.

## Trial merge with main (`d30c1a5b`)
- No conflict. One file was changed on both sides (`src/server/index.mjs`), in separate places.
- Main's changes since the branch point don't touch the voice code, the lock or the store of questions. Its new mockup boards change the page's pins, not the calls voice uses for notes.
- On both the branch and the merged tree: 548 voice, lock and question tests and 44 window tests pass.

## Notes, not blocking
- "Merci", "Parfait" or "Super, merci" during the 4 seconds drops the answer. This follows the settled rule, but polite people will meet it: watch for it in the real call.
- Some natural choices are asked back: "Mets la deuxième", "Je vais prendre la deuxième", "La deuxième, parfait", "Let's do the second one". Safe; add words later if it annoys.
- "Je me suis trompé" lets the answer go if the model takes it for "show the question" (forced here). Add it to the real call.

## Next
1. The lead runs the paid command test with the three sentences of ruling 2.
2. Then the seven live checks of round 1, adding "Merci" and "Je me suis trompé" during the 4 seconds, and one tracker question taken back straight after choosing.
3. Then merge. No third review; if ruling 2's condition is needed, its test cases are enough.
