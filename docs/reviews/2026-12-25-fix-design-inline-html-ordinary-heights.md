# Fix design: inline HTML height on ordinary pages (2026-12-25, item #241, round 2)

Reviewed: `src/server/framedHtml.mjs`, `src/renderer/work/InlineHtml.tsx` at ec45c1dd; branches `needs-build-inline-html-height-a-10`, `-2-2`, `-a-15`.
Choice: **remove the cause (a box sized from the card's own height) and measure only what the page shows.** Do not merge the older branches.
This replaces the 2026-12-22 notes for #239 and #241.

## Why change approach
- The branches subtract what each card resize added. They came back from review three times (#239, #258, #305), rewrite about 230 lines, still leave late panels cut, and conflict with main.
- They treat the symptom. If the box does not follow the card, there is nothing to subtract.
- The lead has dropped the contrived viewport pages. What is left needs a small change on main.

## Root causes (CONFIRMED, reproduced on main in Electron 31.7.7 and Chrome)
1. **Growth.** A `min-height:100vh` box plus anything else is always taller than the card. Every page change lifts the guard in `send()` (`changed`) and the full height is told again: 48 px per click or key.
2. **Same growth on return.** A card scrolled away and back starts at its remembered height, so it gains another 48 px each time.
3. **Blank space.** `content()` measures a Range, which counts text the page does not show: a closed `details`, a collapsed panel, the rest of a scrolling list. A 120 px scrolling log is told 1214 px (right: 136).

## Options
| Option | Failing and neighbouring cases | Cost | Verdict |
|---|---|---|---|
| A. Merge the older branches | Growth stops; card stays tall after closing; late panels sometimes cut; blank space not fixed | ~230 lines rewritten, conflicts, a fourth review round | No |
| B. Ignore a page change that did not move the content | Typing stops; a panel below still grows | Few lines | No |
| C. Hold `min-height` viewport units at the card's starting size; leave hidden content out | Both causes; the card also shrinks back | ~90 lines added, plus a few in the app | **Yes** |
| D. Same, for every viewport unit | Breaks `height:100vh` app shells, which today grow to show everything | Similar | No |

## Build brief for @dev
Start from current main. Read this note and `evidence/item-241/prototype.diff.txt` (a sketch, not reviewed code).

**Commit 1: the height script (`framedHtml.mjs`)**
- Remember the frame's height at start.
- At the first height-only resize that lands within 2 px of the height last told, the frame is a card that follows the page. Only then, rewrite `min-height` and `min-block-size` values in `vh`/`dvh`/`svh`/`lvh` to `calc(N * var(--manta-vh, 1vh))`, in style rules (nested ones too) and inline styles, keeping `!important`.
- Define the variable on `body > *`, not on `body` or `html`: a centred `body{min-height:100vh}` page must keep following the frame.
- Repeat on later page changes, for styles added late. The script's own edits must not count as a page change; page changes waiting at that moment must still be handled.
- Leave out of the measure: content of a closed `details`; content of a clipped box of height 0; content past the edge of an `auto`/`scroll` box whose own `height` or `max-height` is in px and is not the frame's height. No `computedStyleMap`: skip that last rule.
- Measure runs of siblings with one Range, as in the sketch. One Range per child took 204 ms on 12,000 elements.

**Commit 2: cards that come back (`InlineHtml.tsx`, `PageFrame.tsx`, `inlineHtmlStore.ts`)**
- Remember the frame's first height beside the remembered height. On a later mount give the iframe `name="manta-start:<px>"`; the script then holds from the start.
- No name on a first mount or in the full view.

**Out of bounds:** the older branches; `height:` in viewport units; `%` heights; scripts that read `innerHeight`; the message shape; the claim rules (leave them); the iPhone app's code; any new control.

**Done when**
- Unit tests for each rule above, plus: the full view is untouched; a second hold does nothing; no `computedStyleMap`.
- The pages in `evidence/item-241/`, before and after, Electron 31.7.7 and Chrome in both process modes, report committed. Expected values are in the table below, within 3 px. Every row that moves is explained.
- Plain accordions and the `race`/`busy` pages do not move.
- Independent cases: `typing`, `yInnerText`, `xAccGrid`. None of them triggered this work.
- `perf.mjs`: no worse than the sketch.
- Related tests while iterating; typecheck and full tests once at the end.

**Size:** small to medium, one PR. **On return:** send the branch to @tech-lead for owner review.

## Measured
RESULTS

## Known limits
- `height:100vh` plus padding, and `html,body{height:100%}` chains, still gain 48 px per change, as today. The chat fold (300 px) bounds what is seen.
- A scroll box sized `calc(100vh - N)` now scrolls inside the card at its starting size; today the card grows to show it all.
- A scripted canvas sized from `innerHeight` still grows, as today.
- Fixed-height boxes with `overflow:hidden` still count their hidden text.

## Unverified
- Safari, Firefox and the iPhone app. The iPhone uses the same script, so commit 1 reaches it; commit 2 does not.
- How many real snippets have these shapes: no stored widgets on this machine.
- The app side of commit 2: only simulated in the test host.
