# Review, round 3: inline HTML height on ordinary pages (#241), 9f580702

**APPROVE WITH NOTES.** Round 2's collapse is fixed and #241 no longer climbs, measured in the shipped Electron 31.7.7 (frame in its own process, 520 x 292). Pages, outputs and the two guards tried: `evidence/item-241-review-round3/`.

| Page (card height) | main | cf04b751 | 9f580702 |
|---|---|---|---|
| `chat80max300`, `chatMax90`, `chatMax90h`, `chatCalc`, `pctChain`, `jsVh`, `height0idiom` | 1238 | collapsed | 1238 |
| `sideBySide` / `short80` | 1198 / 278 | collapsed | 1198 / 278 |
| `start-work/mockup.html` | 593 | 388 | 639 |
| #241, with the card scrolled away and back | 340, 478, 526 ... 670 | 340, 478, 340 | 340, 478, 340 |

1. **Should, `src/server/framedHtml.mjs:97` `followsFrame`.** A px-sized scrolling panel that opens with a height transition is taken for one that follows the card: its height and the card's change together. The card jumps to the panel's full text (30 → 1228 where 230 is right) and stays there after closing (`m_accPxScroll`, `m_accPxHeight`, `m_growLog`). No worse than main (1228 always); cf04b751 was right. Skipping boxes with a running animation (`!e.getAnimations().length`) fixes all three.
2. **Should, same function.** "Follows" is remembered per element and per load. In a viewport-sized shell with a px-capped list, a page that redraws the list, or a card scrolled away and back, shrinks step by step and jumps back: 1238, 991, 793, 635, 508, 407, 1238. A page that redraws every second does it without end (`m_rerenderTick`); main holds 1238. Remembering it for the whole page stops the redraw case, not the return.
3. **Should, `src/server/framedHtmlHeight.test.mjs`.** Removing `now.h !== was.h` from `followsFrame` leaves all 78 tests green. Missing: a log that a click makes taller while the card's height is unchanged stays left out.

With both guards of 1 and 2 in a throwaway copy, all 43 pages of the earlier reviews read the same as 9f580702.

Typecheck passes. `npm test`: the first full run failed two tests and a later server-only run a third, all in files this change doesn't touch (`spawnHelper`, `worker/runner`, `machines/account`); each then passed three times alone, and a second full run passed (7682 and 16173).
