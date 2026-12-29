# Owner review: answering Manta's questions by voice (2026-12-28)
Reviewed: `7cb9117f` against `c6767b82`. Names are made up.

**VERDICT: CHANGES. Merge after five fixes. The design holds; keep it.**
It merges cleanly with main at `2cc6fce3` (trial merge, no conflict).

Method: every changed line read; the real desk, chooser checks and lock driven with a chosen model answer. No model was called, so what follows shows what the code *lets through*, not how often the model picks it. Run here and green: `answers`, `chooser`, `desk`, `settle` (140 tests) and the window's voice tests (32). The full suite was not repeated.

## Blocking

### 1. French risky words don't ask for a tap
`tracker/settle.mjs` `ACTION_NAMES`. With the box's balanced settings, a question classed "product" and "Attendre" recommended, all nine went without a tap: Supprimer les anciennes données, Payer, Acheter, Publier, Envoyer, Fusionner, Mettre en ligne, Mettre en production, Déployer.

**Fix:** in `spokenPick`, take the accents off the words first (`normalize("NFD").replace(/\p{M}/gu, "")`). Then `\b` works. Test the English pattern or the French one, per kind:

```js
merge: /\b(fusionn(er|e|es|ez|ons|ent|ant|ee|ees)|fusions?)\b/i
deploy: /\b((re)?deplo(y(er|e|es|ez|ons|ant|ee|ees)|ie|ies|ient|iements?)|livre[rz]|en prod(uction)?|(re)?(mettre|mets|met|mettez|mettons|mettent|mise?s?|passer|passe|passez)( \S+){0,5}? en ligne)\b/i
publish: /\b((re)?publi(er|e|es|ez|ons|ent|ant|ee|ees|cations?)|poster|diffuser|rend(re|s|ez|ons)( \S+){0,5}? publi(c|cs|que|ques))\b/i
send_external: /\b(envo(y(er|e|es|ez|ons|ant|ee|ees)|is?|ie|ies|ient)|renvoye[rz]|transm(ettre|ets|et|ettez|ettons|ettent|is|ise|ises)|mails?|courriels?)\b/i
delete_data: /\b(supprim(er|e|es|ez|ons|ent|ant|ee|ees)|suppressions?|effac(er|e|es|ez|ons|ent|ant|ee|ees)|efface(ons|ant|ments?)|retir(er|e|es|ez|ons|ent|ant|ee|ees)|enlev(er|e|es|ez|ons|ent|ant|ee|ees)|detrui(re|s|t|te|ts|tes|sez|sons|sent)|ecras(er|e|es|ez|ons|ent|ant|ee|ees)|vide[rz])\b/i
spend: /\b(pay(er|e|es|ez|ons|ent|ant|ants|ante|antes|ee|ees)|pai(e|es|ent|ements?)|achet(er|e|es|ez|ons|ent|ant|ee|ees)|achats?|depens(er|e|es|ez|ons|ent|ant|ee|ees))\b/i
```

**Must not match:** vide, livre, livraison, boutique en ligne, grand public, page publique, régler, règle, commande, poste de travail, "le lien renvoie vers", écran, paix, envol, confusion, "mettre le titre à gauche".

**Tried here:** 31 French phrases caught, 24 everyday ones left alone.

**Passes when:** the nine phrases, and one conjugated or accented form per kind ("C'est déployé", "Données effacées", "Achète-le", "L’envoyer"), need a tap at Ask and none at Auto, in the label, the description and the question. The must-not-match list needs none. English results don't change.

### 2. A question about an option is taken as choosing it
`voice/chooser.mjs` `checkAnswer` looks only for a number or a "recommend" word. If the model picks the answer command, these all go through:
- **Recommended:** "What do you recommend?", "Tu recommandes laquelle ?", "Qu'est-ce que tu me conseilles ?", "Pourquoi tu recommandes celle-là ?"
- **A number:** "The first one is wrong", "La première est nulle", "C'est quoi la deuxième ?", "Explique-moi la deuxième option", "La deuxième question"
- **A number in a description:** "Celle avec deux colonnes", "Dans deux semaines"
- **With a stop:** "La deuxième, attends", "The second one, wait"

No command explains an option, so the answer command is the nearest one for the model. The code check exists for exactly this case, and notes already have it (`isPlainSend`).

Already safe: "pas la deuxième", "oui", "d'accord", "envoie-la", "tout sauf la deuxième", two options named together. "La dernière" sends the last option, as it should.

**Fix:** the same rule as for notes. Every one of his newest words must be a plain choosing word (take, go with, prends, je préfère, option, celle, please…) or the number. "Recommend" words, with "you / your / que tu / ta", are plain only when the option is `recommended`. A question mark, or any other word, asks "Which one?". Don't reuse `PLAIN_SEND` as it is: it holds stop and negation words.

**Passes when:** all the sentences above send nothing with the model's answer forced, and these still go: "La deuxième", "La première option", "Je prends la deuxième", "Option deux", "On part sur la troisième", "C'est la dernière", "Go with your recommendation", "Prends celle que tu recommandes", "Vas-y avec ta recommandation". A small list tried here separates the two groups; "sur" had to be added.

### 3. Taking it back during the 4 seconds can still send it
`voice/desk.mjs` `act`, `stopsHold`. Only a short list of words stops the answer. The model isn't told an answer is waiting, and three of its results let it go. Reproduced, all **sent**:

| He says | Model's result |
|---|---|
| "Hold on", "Attend" (how "attends" may be written), "Une seconde", "Oups", "Je me suis trompé", "Wrong one" | not for Manta |
| "Je veux changer ma réponse" | no such command: Manta says it can't, then sends |
| "Reviens en arrière" | go back |
| "Tais-toi" | stop talking |

**Fix:** turn the rule round instead of adding words. After words are heard, the answer goes on only if they are a clear yes ("oui", "vas-y", "c'est bon") or ask for another command, except `go_back` and `stop_talking`. Everything else drops it, `not_for_manta` and `no_such_command` included. Noise without words still only delays it. Decide this when the words are used (`act`), so an answer put on hold meanwhile is covered too.

This changes @dev's "Pizza tonight" test on purpose: talk with someone else now drops the answer. The card says so, and he can answer again; a wrong answer can't be recalled.

**Passes when:** every line of the table sends nothing and the card says "Not sent". "Oui" and "What's new?" still let it go, once.

### 4. An old question can be answered from another screen
`talk.shown` lasts the whole call. Reproduced: Harbor's question shown, then he opens a Lantern page with three notes and says "La deuxième". With the model choosing the answer command, Harbor's question got option 2. The model is still told of the old question, so the mix-up is invited. "Envoie-la" can't do this.

**Fix:** forget the shown question once the window reports another view, project or page than the one it was shown on. Compare those three only: opening a note is not a move. An answer already on hold is not affected. The existing path then shows the question again and asks which one.

**Passes when:** after a move to another project, another page or a conversation, "La deuxième" sends nothing and the model is not told of the old question. Without a move it still answers.

### 5. Don't send does nothing while the box checks the question
At 4 s the desk forgets the held answer, then reads whether the question is still open (`sendHeld`, `sendAnswer`). The card still shows its button. Reproduced with a 0.8 s read: Don't send pressed at 4.1 s was ignored and the answer went. For a tracker question that read is the whole Needs you list. Its real time on the box is not measured.

**Fix:** keep the answer stoppable until the engine is called. Don't send, a stop, or speech that starts during the read must count; words are understood first, as before.

**Passes when:** with a slow read, Don't send and "non" during it send nothing, and the card says "Not sent".

## Your questions, answered
| Probe | Result |
|---|---|
| 1. Newest words only | Yes, older words never choose. But see 2 |
| 2. Old question | See 4 |
| 3. The 4 seconds | See 3 and 5. Right: Don't send, "non", "stop", "attends", another answer, noise, "bye", End, a closed connection, a restart, answered elsewhere, sent at most once |
| 4. Taps | Hold for several questions, several answers, unknown classification, unreadable settings, permissions, chat questions, failure and duty questions. Every answer passes the engines' lock and clients can't use the box's own word for it. Only the words are incomplete: see 1 |
| 5. No recorded action: always a tap | Acceptable, the safe side |
| 5. Tracker option descriptions | Nothing is lost. Tracker questions store only labels, and the lock reads them with the question. Only failure questions show descriptions, and they always need a tap |
| 6. Privacy | Question, options and result sentences are cleaned before speech and before the model. If they can't be checked, they are left out. The full answer goes only to the window |
| 7. News | Waits during the hold, then is said after "Answered". News and note rules unchanged |
| 8. Card | Drawn inside the bar, so it is wherever the bar is: main area, Settings, side panels. It is a real button, first in the bar, and the screen reader hears the answer. Read in code and tests, not seen in the app |
| Flag off | No call starts, so no card, command or classification. Nothing new runs |

## Notes, not blocking
- **Fast answers may need a tap for no reason.** Each show runs the classification again, and an answer before it ends needs a tap, even when the action is already recorded. Use the recorded one when there is one. Worth doing in this round.
- **An English question isn't translated in a French call**, though the voice is told to speak French. News and summaries are translated. Listen for it in the live check.
- "Answered" is said when the box has accepted the answer, as with a press. If delivery then fails, the question returns on Home, but voice calls it already answered.
- When a tap is needed, the card first says "Goes in 4 seconds". Nothing goes.
- From another part of the window, the keyboard may not reach Don't send in 4 s. Voice still stops it.
- A network that dies silently within the 4 s doesn't stop the answer. Rare.

## Brief for @dev
- **Goal:** no answer goes that he didn't clearly choose, or that he took back.
- **Read first:** this note, `docs/repo-notes/voice-call.md`, spec section 6.
- **Build:** fixes 1 to 5 and the first note, new commits on the same branch. Tests first, with the sentences above and the model's answer forced; they must fail before the fix.
- **Allowed now:** `src/server/tracker/settle.mjs`, only `ACTION_NAMES` and its use in `spokenPick`.
- **Also:** add the sentences of 2 to `scripts/voice/chooser-cases.json` (expected: anything but an answer). Update spec section 6 and the repo note for fixes 3 and 4.
- **Out of bounds:** new controls, settings or steps; the iPhone's own voice rule; the engines; paid calls.
- **Settled:** 4 seconds, the card, a tap when settings ask first, dropping on unclear words.
- **Done when:** each "passes when" is a test, the related tests pass, and one full check is green at the end.
- **On return:** send the branch to @tech-lead for owner review, round 2.

## Live checks, one real French call on a throwaway project
First the paid chooser test, with the new sentences: no wrong answer sent. Then:
1. "Montre-moi la question", then "La deuxième": the card shows the right project and answer, and it goes once. Note whether a quick answer needs a tap, and how the question sounds in French.
2. "Tu recommandes laquelle ?": nothing goes.
3. "La deuxième", then "Attends", then again with "Je me suis trompé", then with Don't send at the last second: nothing goes.
4. An option "Supprimer les anciennes données", with delete at Ask: a tap is needed, nothing goes.
5. Show a question, open another project's page with notes, say "La deuxième": the old question stays open.
6. End the call during the 4 seconds: the question stays open.
7. In Settings and in a side panel, the card is visible and Don't send works.
