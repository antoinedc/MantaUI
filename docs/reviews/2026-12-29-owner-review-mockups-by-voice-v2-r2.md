# Owner review: mockups by voice, V2, round 2

29 Dec 2026, @tech-lead. Round 1: `2026-12-29-owner-review-mockups-by-voice-v2.md`. Scope: the last three fixes and the test setting.

```
VERDICT: SIGN OFF. No blocking finding.
COMMIT: 8f684503
RAN: 171 box tests + 4 round 1 probes; 55 round 1 phrases and 38 new ones; request compared with main's; Electron check 27 of 27 + 2 cases of my own
UNVERIFIED: the paid voice tests (the lead)
```

| | Result | Evidence |
|---|---|---|
| A. Refusals | Met, one small gap below | All 55 round 1 phrases right, and the four in the brief |
| B. Command sent only with a page open | Met | With no page, the request is byte for byte main's (`647d5bcd`) in 1,600 combinations of view, project, language, question, history and open question. With a page open the command and both rules are sent: controls, no controls, or an app that doesn't send `shown` |
| C. Clipping box put back at once | Met | `slide` and `side` are pressed, `done`, still visible 1.2 s later. With the old line put back, both fail. Mine: a smooth-scrolling box that scrolls down but clips sideways, and a result far down a smooth page. Both still scroll to the result and it stays |
| D. vitest skips `docs/reviews/evidence/` | Right | These are probes run by hand, some for node:test. The only file it drops is `paths.test.mjs`, which passes with its own runner; no product test lives there |

B also means "show me the dark theme" with no page open is answered as on main, not with "There's no page open.". That sentence remains for a page closed while Manta is choosing.

## Not blocking, worth one word now: "Pas l'erreur" isn't refused
The pattern I gave in round 1 can't match `l'` or `c'` followed by a space (`\b` fails after an apostrophe). "Pas la limite", "Not the error" and "Ne montre pas l'erreur" are refused; "Pas l'erreur" alone goes on
to the second choice, which is told that a refusal is `unclear`. At worst a wrong screen shows and a click undoes it.
**Fix**, `chooser.mjs`, last pattern of `REFUSES_SHOWING`: `…|celles)\\b|$)` becomes `…|celles)(?= |$)|$)`. Tried on a throwaway copy: refused, all 55 phrases still right, chooser and mockup tests pass.
This sign-off covers that exact edit, with "Pas l'erreur" added to `REFUSALS` in `chooser.test.mjs`. The models are sent nothing different, so no paid test is repeated for it.

Left alone: a description with its own subject ("Le client ne clique pas", "Users do not see the banner") is still taken for a refusal, and Manta asks again. Rare, harmless, and starting with "quand" or "when" works.

## Not checked
Paid tests and a real call; a real microphone; a real Mac; the full suite, typecheck and lint (Dev's report); anything accepted earlier.

## Next
Lead merges once the paid tests pass, page-open cases included. Live check: on an open mockup, "montre quand le paiement ne passe pas" shows that screen and says so; "ne montre pas l'erreur" changes nothing.
