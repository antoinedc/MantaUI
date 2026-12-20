# Tracker pass gate report (2026-12-20)

Spec: `docs/superpowers/specs/2026-12-20-fix-design-tracker-pass-freeze.md` §5 step 3. Script: `scripts/tracker-pass-gate.mjs`.

## How it was run

- Copy of the live request store, taken read-only: `sqlite3 "file:$HOME/.manta/requests/state.sqlite?mode=ro" ".backup /tmp/opencode/gate/state-copy.sqlite"`
  (taken 2026-12-20 14:42; 910 items, 22,249 item events, 2,631 ended dispatches). The live file was never opened for writing; the script works on its own temp copy of the copy.
- Node `/home/dev/manta/runtime/node/bin/node` (v24.19.0, the box's), `node_modules` of the server checkout (`/mnt/HC_Volume_105783934/relocated/bui-server/node_modules`), `nice -n 19`.
- The pass is the engine's `tick()` with every dependency stubbed (no opencode, git, model or jobs), three in a row. The statement times are summed per statement text over the last pass.
- **Before** = `--drop-index` (drops `item_event_item_kind` from the copy) with the engine of `origin/main`. **After** = this branch, the store opened normally (the index is created at open).

## Result

| | Before (no index) | After (index) | Spec target |
|---|---|---|---|
| pass 1 / 2 / 3 | 19,771 / 17,348 / 17,896 ms | 203 / 167 / 131 ms | ≤ 500 ms |
| stranded-ends read (`retryStrandedEnds`) | 16,377 ms | 38.7 ms | ≤ 100 ms |
| landed check (`shipCandidates`) | 970 ms | 22.6 ms | ≤ 50 ms |
| `settleHandlerEnds` read | 348 ms | 11.8 ms | ≤ 50 ms |
| `lastChased` (189 calls) | 72 ms | 7.0 ms | — |

Plans, before: `SEARCH e USING INDEX item_event_kind (kind=?)` for the first three. After: `SEARCH e USING INDEX item_event_item_kind (item_id=? AND kind=?)` for all of them.
Full output: the script prints the eight slowest statements of the last pass with their plans; both runs are summarised above.

## What the run also showed

- `SELECT MAX(at) … WHERE item_id=? AND kind='chased'` (the chase deadline) stayed on `item_event_kind` even with the new index (the planner reads the index backwards for `MAX(at)`). The plan guard of this change caught it, so that statement now names the new index (`INDEXED BY item_event_item_kind`). It runs once per open item per pass: 72 → 7 ms.
- The first pass of the copy wrote some rows into the copy (launches that "weren't started": the stubbed conversation maker); that is expected and why the script never takes the live file.
