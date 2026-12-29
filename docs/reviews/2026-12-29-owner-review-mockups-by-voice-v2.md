# Owner review: mockups by voice, V2 (say it, and hear the truth)

29 Dec 2026, @tech-lead. Plan: `docs/superpowers/specs/2026-12-29-mockups-by-voice-technical.md`. Scope: what V2 added after `3142b937`.

```
VERDICT: CHANGES (one finding: ordinary requests are taken for refusals). Everything else is accepted.
COMMIT: f0466b77cd4e83891b0893ce9797999e614c258f
RAN: all box voice tests + the wire test (502 pass); a phrase probe; a probe of every ending (20, two languages), talking and hanging up mid-choice
MERGE: no conflict with today's main. Not before V1's fix is in.
```

Evidence: `evidence/mockups-by-voice-v2-2026-12-29/` (`refusals.mjs`, `paths.test.mjs`).

## Blocking

### 1. "Don't show…" also refuses ordinary requests for an error or an empty screen
`chooser.mjs`, `REFUSES_SHOWING`. 20 of 27 ordinary phrases I tried press nothing, among them:

| Said | Why it is refused |
|---|---|
| "Montre quand le paiement ne passe pas", "Le paiement ne passe pas" | "passe" counts as a showing verb |
| "Show what happens if I don't click", "Montre ce qui se passe si je ne clique pas" | The negation is in the "if" part, not in the order |
| "Pas de réseau", "Pas connecté", "Not connected", "Not found" | Any words that start with "pas" or "not" are refused |

The third row is the worst and @dev hadn't seen it: these are natural answers to "What should the mockup show?", and Manta asks that question again each time.
Error and empty screens are what mockups are mostly switched to, so this will be met early.

**Cause: my plan, 2.2.** It looked for a negated verb anywhere in the words, and for any leading "pas" / "not". @dev built it as written.

**Principle:** only an *order* not to show is refused in code. What describes the screen isn't an order.
**Fix**, three narrowings of the same check, all written and tried in `refusals.mjs` (`order`, `PASSE`, last pattern of `RE`):
1. Read only what comes before the first *when, if, where, who, quand, lorsque, si, où, qui*. "Don't show it when it's open" is still refused.
2. "passe" counts only with a destination after the negation: *à, au, aux, en, sur*. "Ne passe pas en sombre" is still refused; "le paiement ne passe pas" presses.
3. A leading "pas" / "not" counts only alone or before *the, that, this, it, le, la, les, ça, ce, cette, celui…*. "Pas le thème sombre" is still refused; "pas de réseau" presses.

With it, all 27 ordinary phrases press and all 27 refusals tried are still refused.

**What it lets through:** "If you can, don't show the error" now reaches the second choice, which is told that a refusal is `unclear`. At worst a wrong
screen of the mockup shows, and a click undoes it.

## Decisions
- **French "passe": fix now**, but not only by destination: that alone leaves "quand ça ne passe pas en caisse" and every other verb refused. Points 1 and 2 together.
- **"Show what happens if I don't click": fix now**, same fix, point 1.
- **Talking during the second choice doesn't stop the press: leave it.** It is how every voice command works once chosen. A correction ("no, the dark one") was run:
  both are pressed in order, so the last thing asked is what shows. "Never mind" in that second leaves one wrong screen, truthfully announced. Hanging up presses nothing.
- **The path that doesn't record "(about the open mockup)": harmless.** When the stored controls can't be read, what is remembered is the fixed "That didn't work.". The
  error's own text goes to the bar only. Run with a label inside the error, and with damaged controls: nothing reached the next request.

## The six "Done when" lines

| # | Result | Checked by |
|---|---|---|
| 1 Section 5 table; no label reaches the first choice | **Met, except "Don't show…"** (finding 1) | @dev's marker test read; mine runs every ending, then reads the next request: no label, name or version id, in either language |
| 2 Every verdict has its sentence; only `done` / `already` say showing | Met | Sentences compared with 2.6, both languages. The French filler "Ça marche." ("OK") may come first, as for every command: accepted |
| 3 No answer, unknown verdict, failed choice never sound like success | Met | "I don't know if…", "That didn't work.", "That didn't go through." |
| 4 No page, no controls, old app: own sentence, no second request | Met | Tests |
| 5 Log line without word or label | Met | Counts, times, code words. An unknown verdict is logged as "unknown", not copied |
| 6 `voice-call.md` | Met | Delay left "not measured yet" |

## Contracts and the lead's points
- **2.2, 2.3, 2.4, 2.6, 2.7: as written**, finding 1 aside.
- **The second choice** has three tools and gives back a stored option, none or unclear. Other commands' names, two calls, a label or a list as id, damaged input: unclear or
  a failure, never a press. Its reply is never read by the code that runs commands.
- **One entry in the existing voice control.** One line in the command list. The desk only hands it the second choice: no branch, no special case. Same call, exchange, voice and bar.
- **Existing commands.** Every code check added applies to this command only. All commands now share a chooser request with one more command, two rules and one yes/no: whether
  the model still chooses as before is what the paid test answers.
- **Nothing new for the user:** no control, setting or confirmation.

## Not checked
The paid tests and a real call (the lead); the added delay; a real microphone, so what speech recognition does to these phrases; V1's fix together with V2; the full suite again; the
app's window with this box end to end (V1's side was checked in Electron, V2's with a fake window).

## Next brief, to launch as written
> **To:** @dev. **Start from** `f0466b77` plus this review's branch. **Read:** finding 1; `refusals.mjs`; `chooser.mjs` (`REFUSES_SHOWING`).
> **Goal:** only an order not to show is refused; describing an error or empty screen presses.
> **Build:** the three narrowings, as in `refusals.mjs`, in the existing check. Its comment states the principle.
> **Tests** in `chooser.test.mjs`: the PRESS and REFUSE phrases of `refusals.mjs` added to the two lists, today's phrases kept. One in `mockup.test.mjs`: "Not connected" said after "What
> should the mockup show?" reaches the second choice.
> **Paid cases, written, not run:** in `chooser-cases.json`, "Montre quand le paiement ne passe pas", "Show what happens if I don't click", and "Pas de réseau" / "Not connected" as answers to the
> question, all `show_on_mockup`; in `mockup-cases.json`, on the page `shop`, the first
> ("Payment refused") and the last two ("No connection").
> **Settled:** everything else. **Forbidden:** any other file; the desk, the rules sent to the models and the renderer first of all.
> **Done when:** `refusals.mjs` shows no X in either column; `paths.test.mjs` and the box's voice tests pass; the full check once on Freestyle.
> **On return:** the lead runs only the new paid cases (`--only`); the results of today's runs stand, since the models are sent nothing different. Then the branch goes to @tech-lead for this
> finding only.
