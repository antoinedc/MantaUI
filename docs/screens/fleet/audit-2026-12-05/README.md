# Fleet audit, 2026-12-05 (synthetic box, no live data)

Captures from `scripts/visual/fleet-audit.mjs` on the invented fixture `src/renderer/agents/fleetAudit.fixture.mjs` (10 projects, 2 decisions, N requests over 4 scopes, 12 of the newest 20 in the Box scope). before = commit 13d7571c (main + audit seam), after = this branch. Images: `before-50-*` / `after-50-*`, wide (1440 window) and narrow (700 window), light and dark; `before-50-narrow-light-full.png` is the whole old page. The after page for 500 asks is byte-identical to the one for 50.

| build | asks | view | project blocks | request blocks | outcome sentences | decisions card top (px) | first project top (px) | page height (px) | ask text visible |
|---|---|---|---|---|---|---|---|---|---|
| before | 50 | wide | 3 | 20 | 0 | None | 5324 | 6707 | True |
| before | 50 | narrow | 3 | 20 | 0 | None | 5332 | 7115 | True |
| before | 500 | wide | 3 | 20 | 0 | None | 5324 | 6707 | True |
| before | 500 | narrow | 3 | 20 | 0 | None | 5332 | 7115 | True |
| after | 50 | wide | 3 | 0 | 2 | 24 | 232 | 1388 | False |
| after | 50 | narrow | 3 | 0 | 2 | 24 | 270 | 2198 | False |
| after | 500 | wide | 3 | 0 | 2 | 24 | 232 | 1388 | False |
| after | 500 | narrow | 3 | 0 | 2 | 24 | 270 | 2198 | False |

Reading it:

- **Before**: the page opens with a "Requests" section of 20 cards (12 of them the Box scope's), one block per ask, whatever the number of asks (the page size caps it at 20; the page is 6707 px tall). The first project block starts 5324 px down and the decisions sit inside the project blocks: a person has to scroll past every card to learn that two decisions are waiting. 12 of the first 20 asks are the Box scope's, which has no work running and no block of its own.
- **After**: the decisions card is first (top 24 px), then the three projects with work or a decision (first at 232 px), then Quiet. No request block, no request text anywhere. Two projects carry one outcome sentence each (Alder with an Open mockup link, Birch); Cedar's only candidates repeat its own summary, and the Box scope's asks appear nowhere. 50 and 500 asks give the same metrics, and `after-50-*.png` equals `after-500-*.png` byte for byte (the box answers the newest 50 either way).
- The old cards print "Reported 1116 days ago" only because the old page reads the real clock while the demo fixture is anchored to the demo's pinned clock; it is a capture artefact, not a layout difference.
- Regenerate: `npm run build && node scripts/visual/fleet-audit.mjs --out .visual-out/fleet-audit --label after [--requests 500]`.
