# Review: inline HTML height on ordinary pages (#241), fe733fd4

**CHANGES REQUESTED.** #241 itself is fixed; the "scrolling box" rule makes other ordinary pages lose their content.

Pages: `evidence/item-241-review/pages.mjs.txt` (use as `pages.mjs` with the tech check's runners). Electron 31.7.7, frame in its own process; Chrome 159 same-process gives the same settled heights.

| Page: 40 px header, then a scrolling list | main | build |
|---|---|---|
| `short60vh`: about 15 rows, `max-height:60vh` | 338 | **103** (3 rows visible) |
| `max50vh` / `max60vh` / `max70vh`, 60 rows | 1238 | **83 / 103 / 138** |
| `h50vh` | 1238 | **83** |
| `calc60head40`, `calc100head40`: `height:calc(100vh - 60px)` / `- 100px` | 1238 | **40, no row visible** |
| `calc20head40`, three clicks | 1238 to 1298 | 170, 190, 210, 230 |
| `log300append`: `body{margin:0}`, 300 px log, a row added every 400 ms | grows a row at a time | **300, 1218, 300, 1238, 300 ...** |

1. **Blocking, `src/server/framedHtml.mjs` `ownPx`.** `computedStyleMap()` gives computed values, so `60vh` and `calc(100vh - 60px)` arrive in px and pass as the box's own size. The box follows the card, the card follows the box, and shrinking is always told: the card walks down until the list is a strip or gone. Passes when these pages show at least what the starting size shows, and a test covers a viewport-sized scroll box across a resize.
2. **Should, same function.** The exclusion "equal to the frame's height" also matches a real 300 px log once the frame is 300 px, so each page change tells the full height and then 300 again. Passes when `log300append` stays at one height.
