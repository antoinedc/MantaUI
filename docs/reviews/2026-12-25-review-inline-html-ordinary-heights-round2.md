# Review, round 2: inline HTML height on ordinary pages (#241), cf04b751

**CHANGES REQUESTED.** Both round 1 findings are fixed. The same collapse still happens when the viewport unit is on a box AROUND the list instead of on the list itself.

Chrome 149 headless, frame 520 x 292 to start, a stand-in card that applies the heights as `InlineHtml` does. `anc` is a throwaway copy where the viewport check also looks at the boxes around the list.

| Page (settled height, list height) | main | cf04b751 | `anc` |
|---|---|---|---|
| `docs/screens/start-work/mockup.html` (this repo): `.frame{max-height:70vh}` flex column, `.scroll{flex:1;overflow-y:auto}` | 541, 93 | **388, 0** | 541 |
| `chat80max300`: `height:80vh` flex column, list `flex:1;max-height:300px` | 1238, 300 | **80, 0** | 1238 |
| `chatMax90`: `max-height:90vh`, list `max-height:400px` | 1238, 400 | **80, 0** | 1238 |
| `chatCalc`: `height:calc(100vh - 32px)`, list `max-height:400px` | 1238, 400 | **80, 0** | 1238 |
| `height0idiom`: `height:80vh`, list `flex:1 1 auto;height:0` | 1238, 950 | **41, 0** | 1238 |
| `sideBySide`: `height:80vh` row, pane `max-height:500px` | 1198, 500 | **33, 26** | 1198 |
| `pctChain`: `html,body{height:100%}`, shell `height:90%` | 1238, 400 | **40, 0** | 40 |

1. **Blocking, `src/server/framedHtml.mjs` `hidesContent` / `viewportSized` (lines 79-93).** Only the list's own declarations are read. When a parent is sized by the viewport, the parent squeezes the list, the list's rows are left out, the card shrinks, and the parent with it. Passes when these pages keep their list visible, with a test for a viewport-sized parent. Walking the check up to `<body>` clears all but `pctChain` and keeps #241 (340, 478, 340, 478), the 120 px and 300 px logs, and closed panels as they are now.
2. **Note, same function.** The rules are re-read for every overflowing box on every measurement: 11 ms with 100 logs and 50 rules, 405 ms with 100 logs and 2,000 rules (round 1's build 2 ms). Rare in a snippet; reading the sheets once per measurement would bound it, and matters more if finding 1 is fixed by a walk.

Pages, runner and outputs: `evidence/item-241-review-round2/`.
