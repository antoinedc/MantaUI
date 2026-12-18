# Work modes backend (src/server/work/)

Spec `docs/superpowers/specs/2026-12-18-work-modes-backend.md`. This folder holds the run table (W0) and the binder that gives every run of a project an item (W1).

- `schema.mjs` — `item_run`, its indexes, `item_link_ref` and `work_meta`, created in the request store's `CREATE … IF NOT EXISTS` block (additive; schema version stays 4).
- `runItem.mjs` — `createRunBinder({ seam, identify, branchOf })`. `bindRun(job, ctx)` applies R0–R4 (dispatch, named, continues, same code version, same branch, file one from the run's own title) and commits the row, links, `work-started` and open → active in ONE transaction on the tracker engine's `workSeam`. `runEnded(job)` settles the row, writes `work-ended` (not for a tracker dispatch) and applies R6 (active → open when nothing keeps the item going). `sweep(records)` settles live rows and binds records that have no item; `backfill(records)` runs once.
- The delegate engine calls `deps.bindRun` after a record is saved and before the first network call (`startJobV2`, `continueJobRecord`, `resumeJob`, `adoptExistingSession`); a failure never holds the launch: the record gets `itemPending` and the 60 s sweep binds it. A named item that isn't the project's is refused by `agents.mjs` (`namedItemRefusal`) before anything starts.
- `queryPlan.mjs` — the load gate: `planProblems(db, statements, { forbid, allowScan })`. Every statement `runItem.mjs` issues is in `SQL`, and `runItemPlan.test.mjs` fails if one scans a busy table. A part that adds statements adds them to its own list and reuses the helper.
- No label name, step order or agent name is in this code (`tracker/noWorkflowVocabulary.test.mjs` rule).
- Real-data replay of the rules over a read-only copy: `scripts/work-modes/run-item-replay.mjs`.
