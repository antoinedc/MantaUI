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
