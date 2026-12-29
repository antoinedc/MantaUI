# Owner review: mockups by voice, V1, round 2

29 Dec 2026, @tech-lead. Round 1: `2026-12-29-owner-review-mockups-by-voice-v1.md`.

```
VERDICT: SIGN OFF, V1 may merge to main now. Finding 1 blocks V2's merge, not V1's.
COMMIT: 6ba8e3f6
RAN: Electron check, 25 of 25; notes' Electron check, 90 passed, none failed; 173 page-script tests;
     two pages of my own; V1 + V2 merged: typecheck, 675 server and 361 window tests
```

Both round 1 findings are fixed for every case they named. One case of my own still gets a false "already showing". V1 alone can't reach a user
(nothing on the box asks for a press), so it doesn't hold V1. It must be fixed before the voice command ships.

## Finding 1. Must be fixed before V2 merges: a smooth-scrolling box still gives a false "already"
`press.mjs`, `bring()`. To look for a hidden result the page is scrolled, and boxes that only clip are put back by setting their scroll position. When that box
or page has `scroll-behavior: smooth`, putting it back is an animation. The next look, 50 ms later, still sees the result, says `already`, and nothing is pressed.

| My page (`more.html`) | Now | With the fix |
|---|---|---|
| Carousel that clips and scrolls smoothly, "show slide 2" | `already`, not pressed, slide 2 gone 1.2 s later | pressed, `done`, visible |
| Panel parked beside a smooth-scrolling page that hides sideways overflow | `already`, not pressed, panel not visible | pressed, `done`, visible |

- **Likelihood:** modest. It needs smooth scrolling and a clipped result together. Two of this repo's own HTML pages have smooth scrolling and hidden page overflow.
  None of the voice-ready mockups we have checked is affected.
- **Damage:** Manta says something false and can't open that panel by voice. No data at risk.
- **Fix, one line:** put the box back with `scrollTo({ left | top, behavior: "instant" })`. Tried on a throwaway copy: both cases right, the 25 Electron checks still pass.
  jsdom has no `Element.scrollTo`, so the test "moving to a result scrolls the boxes…" needs a stand-in for it.

No other blocking finding.

## Optional: a press can come long after Manta gave up
With the window hidden and the result folded away, Manta says after 2 s that it doesn't know. The control is then pressed when the window comes back (seen after 4 s).
It opens what was asked for, just when the user goes to look, so it isn't worth its own round. If wanted in the same edit: don't press once 2 s have passed since the request.

## The five "Done when" lines
| # | Result | Evidence |
|---|---|---|
| 1 Dead button, folding panel, drawer, sliding message, scrolling box | Met | Electron |
| 2 Asked again: `already`, not pressed again | Met | Electron |
| 3 Folded panel inside a board dragged away | Met | Electron |
| 4 Full size, result around the boards, zoom unchanged | Met | Electron |
| 5 Earlier checks pass, `pageViewsScript.test.mjs` unedited | Met | No change to that file since `7023ae89` |

My own cases that pass: a carousel moved by a transform, a panel folded by grid rows, a modal dialog, a result already at the top (view not moved).

## The other questions
- **Notes: unchanged.** Reopening a note's screen never takes the new look; the code path is the old one. The notes' own Electron check passes, reopening included.
- **"Boards moved away", 1 then 2: no hidden behaviour.** In that test the result stays out of sight even after a fit, so it is looked for before and after the press.
  Measured: with nothing asked, the view doesn't move; a refused request doesn't move it; `already` on a visible result keeps his zoom.
  One harmless case: the result is folded and its button is missing. The boards are fitted, then the answer is "not on the mockup".
- **Boxes that only clip are never scrolled: agreed**, a person couldn't either. Finding 1 is a slip in doing it, not in the choice.
- **Second refusal check after the first look: agreed.** It closes the gap the first look opens.
- **Time: inside 2 s.** Dead button on a hidden result, the slowest case: 0.8 s normally, 1.0 s with the page blocked 120 ms in every 150, 1.4 s at 300 in every 320.
  A page frozen for longer can pass 2 s; Manta then says it doesn't know, which is true.
- **Merges: clean.** Today's main (`647d5bcd`) is already in the branch. V2 (`f0466b77`) merges without conflict, and the shared message code and the window's code are
  identical in both. V2 sends the press, age and version the window expects, and has a sentence for all nine verdicts.

The plan's section 2.5 step 5 now says the new rule.

## Not checked
A real Mac; the app in dark appearance; the full suite (Dev's report); Electron on V1 + V2 together; a result covered by a dialog (accepted). V2's code beyond the message shapes.

## Next
1. Lead merges V1 (`6ba8e3f6`, with this branch's documents).
2. Add to V2's fix round, as written:
> **To:** @dev. **Goal:** a box that only clips is put back at once, so a hidden result is never seen in passing. **Read:** finding 1 above.
> **Build:** the one-line fix in `bring()`; a stand-in for `scrollTo` in the jsdom test. **Settled:** everything else in `press.mjs`.
> **Done when:** `slide` and `side` of `more.html`, added to `wm-voice-press-electron.cjs`, are pressed, `done`, and still visible 1.2 s later; all its other checks pass.
> **On return:** checked inside V2's owner review; no separate round.
