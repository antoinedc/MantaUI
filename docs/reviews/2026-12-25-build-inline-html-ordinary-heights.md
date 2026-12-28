# Build report: inline HTML height on ordinary pages (#241, #668)

Built from main at 404d0849, following `2026-12-25-fix-design-inline-html-ordinary-heights.md` (branch of the tech check). Outputs: `evidence/item-241-build/`. Pages: the tech check's `evidence/item-241/`.

## Measured (main → this build)
| Page | main | build |
|---|---|---|
| `item` (#241), six clicks | 198, 550, 598 … 790 | 198, 550, 198, 550 … 198 |
| `typing` | 198, 198, 246 … 390 | 198 throughout |
| `min95p40` | 223, 582, 633, 682, 728 | 223, 582, 223, 582, 223 |
| `yRemount` | 198, 246, 294, 342 | 198 throughout |
| `xDetails` / `xDetailsText`, closed | 130 / 270 | 112 / 72 |
| `xAccGrid`, collapsed | 135 | 118 |
| `yInnerText` | 1214 | 136 |
| `yLog300` | 1214 | 336 |
| `plain`, `plainAnim` | 118, 518 | same |
| Electron `race*`, `irace*`, `busy*` | 315-316 open | same |

Electron 31.7.7 (frame in its own process, 255 pages) and Chrome for Testing 161 (both process modes).

## Rows that move
- **Growth stops:** `item*`, `typing*`, `min*`, `calcFoot`, `centered*`, `nested`, `footer`, `below*`, `tabs`, `clock*`, `x*Style`, `xMedia`, `yRemount`, `b_hero*`, `b_minFoot*`, `b_landing`, `b_repeatRealInstant` and similar: a `min-height` box no longer follows the card.
- **Blank space gone:** `xDetails*`, `xAcc*`, `yInner*`, `yLog300`. The `(cut N)` marks on them count the content the page hides.
- **`yShellCalc` 1258 → 150, scrolls inside:** the accepted limit in the design.
- **`itemFast`:** clicks faster than the animation, so values are mid-transition; ends at 198 (main 626).
- **`b_vh*`, `b_uSib*`, `b_z*`, `b_y*` (vh-sized panels, #258):** vary run to run on main and on the build. `repeat.txt`: five runs of `uSib30/40/50` show no consistent loss.
- **`crace26`-`crace29`:** a second transition cut short at 183-219 px. It happens on main too (`repeat.txt`: main 3 to 4 of 5 runs in the same process, `crace29` 3 of 5 in a separate one). In the single Electron run main showed 1 cut, the build 2.
- **`b_load*`, `b_lateScript`, `b_script*`:** `height:` in viewport units, not held; the first value varies run to run on both. `b_loadAll` (a `min-height`) is now a steady 382.

## Time per measurement (`perf.mjs`, 12,000 elements, one closed `details`, two runs)
main 8 / 13 ms median, sketch 51 / 61 ms, build 48 / 57 ms. Full view hero: 500, 720, 640 on all three.

## Checks
`npm run typecheck` and `npm test` pass on the VM (run before the last README commit). `wm-inline-electron.cjs`: all checks pass.

Not run: Safari, Firefox, iPhone.

## Round 2: viewport-sized scrolling boxes (after the review on 64f7dda0)

The scrolling-box rule read computed values, where `60vh` is already px. Now the declarations decide: a box is kept measured when a matching rule, or its own style, sizes it in viewport units, written or held by a `var()`. The "height equals the frame's height" exclusion is gone. The same check covers boxes the frame leaves 0 px tall.

| Page (main → first build → now), Chrome 149 | main | first build | now |
|---|---|---|---|
| `short60vh` | 338 | 102 | 338 |
| `max60vh`, `h50vh`, `calc100head40` | 1238 | 102, 81, 40 | 1238 |
| `log300append` (300 px log, rows added) | grows a row at a time | 300 ↔ 1218 | 300 |
| `zeroAtStart`, `calc(100vh - 300px)` | 1238 | 40 | 1238 |
| `varPxLog`, a 120 px log sized by a variable | 1214 | 136 | 136 |
| `item241`, five clicks | 288, 478, 526 … 670 | 288, 478, 288 | 288, 478, 288 |

Every page in the review's set now matches main except the two 300 px logs. Outputs for Chrome and Electron (frame in its own process): `evidence/item-241-build-round2/`.

Limits:
- A box sized from the viewport by the page's own script (`style.maxHeight = innerHeight * .6 + "px"`) still looks like a fixed height.
- A box whose rules use viewport units in any state is always measured, as on main (the cascade is not worked out).
- Not re-run this round: the tech check's 255 pages, the timing on a 12,000-element page, Safari, Firefox, iPhone.

## Round 3: a box around the list sized by the viewport (after the review of cf04b751)

The declaration check reads only the list's own CSS. It is kept, and two observations are added:
- a scrolling box whose height changes when the card's does (same width, same `scrollHeight`) is measured from then on;
- a scrolling box 0 px tall counts as a closed panel only when it is declared 0 tall (`height` or `max-height` 0), so one squeezed shut from the start is measured.

Both only ever measure more than cf04b751 did. Walking the declarations up to `<body>` was not used: it left `pctChain` broken.

| Page, Chromium (Playwright build 1228), 520 × 292 | main | cf04b751 | now |
|---|---|---|---|
| `start-work/mockup.html` (card, list) | 541, 93 | 388, 0 | 579, 119 |
| `chat80max300`, `chatMax90`, `chatMax90h`, `chatCalc` | 1238 | 80, list 0 | 1238 |
| `height0idiom`, `sideBySide`, `short80` | 1238, 1198, 278 | 41, 33, 41 | as main |
| `pctChain` | 1238 | 40 | 1238 |
| `jsVh` (sized by the page's script, a limit last round) | 1238 | 104 | 1238 |
| `item241`, logs | | | as cf04b751 |

Outputs: `evidence/item-241-build-round3/` (the review's pages and every `.html` under `docs/`).

Limits:
- A page that exactly fills the starting card (`chat100max400`, `chatCalcBody`, `modalFixed`, `gridShell`) stays that size and scrolls inside, as in cf04b751; main grows it.
- A box found to follow the card stays measured, also after a class change gives it a fixed height (`toggleBig`), as on main.
- A closed panel with `overflow: auto` and no declared 0 height (none in these pages) is measured, as on main.
- `settings/mockup.html` read 1124 once (main 708); 18 further runs read 708 on all three builds.
- The review's performance note (rules re-read per overflowing box) is not addressed.
- Not run: Electron, the tech check's 255 pages, timing, Safari, Firefox, iPhone.
