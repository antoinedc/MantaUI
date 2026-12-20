# Run-to-item binding: corpus gate for the lifecycle fix (2026-12-20, tracker #149)

Design: `2026-12-20-fix-design-run-item-binding-lifecycle.md`. Command (read-only copy of the live stores, repair applied to the copy only):
`node scripts/work-modes/coverage-gate.mjs --repair --no-needs --days 7` on the box, 20 Dec ~11:15 UTC (the box's own run table, 3085+ rows).

| Check | Before | After repair (copy) |
|---|---|---|
| rows with `created_at` after now | 43 | 0 |
| backfill rows with no start evidence (`lost`, no start, no end) | 553 | 0 |
| `record-gone` rows whose item has the tracker's `work-ended` for the job | 14 | 0 |
| items whose task panel shows a phantom run | 448 | 0 |
| runs since the backfill with an item (backfill rows excluded) | 481 / 481 (100 %) | 481 / 481 (100 %) |

Repair counts on the copy: `{"phantom":553,"ended":14}` — the numbers of the design.

Not part of this fix, seen while reading the report: the gate's headline "RUNS WITH AN ITEM" (47.9 % over 7 days, 64.4 % over 2) counts every delegate record in the window, including launches that never started (`launchState: never_started`, 13 of the 16 unmatched in the last 2 days). Under the rule "a row stands for a launch that really started" those correctly have no row, so that headline understates coverage; the table's own share (above) is the honest one. The gate's `--strict` would fail on it.
