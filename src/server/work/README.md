# Work modes backend (src/server/work/)

Spec `docs/superpowers/specs/2026-12-18-work-modes-backend.md`. This folder holds the run table (W0) and the binder that gives every run of a project an item (W1).

- `schema.mjs` — `item_run`, its indexes, `item_link_ref` and `work_meta`, created in the request store's `CREATE … IF NOT EXISTS` block (additive; schema version stays 4).
- `runItem.mjs` — `createRunBinder({ seam, identify, branchOf })`. `bindRun(job, ctx)` applies R0–R4 (dispatch, named, continues, same code version, same branch, file one from the run's own title) and commits the row, links, `work-started` and open → active in ONE transaction on the tracker engine's `workSeam`. `runEnded(job)` settles the row, writes `work-ended` (not for a tracker dispatch) and applies R6 (active → open when nothing keeps the item going). `sweep(records)` settles live rows and binds records that have no item; `backfill(records)` runs once.
- The delegate engine calls `deps.bindRun` after a record is saved and before the first network call (`startJobV2`, `continueJobRecord`, `resumeJob`, `adoptExistingSession`); a failure never holds the launch: the record gets `itemPending` and the 60 s sweep binds it. A named item that isn't the project's is refused by `agents.mjs` (`namedItemRefusal`) before anything starts.
- `queryPlan.mjs` — the load gate: `planProblems(db, statements, { forbid, allowScan })`. Every statement `runItem.mjs` issues is in `SQL`, and `runItemPlan.test.mjs` fails if one scans a busy table. A part that adds statements adds them to its own list and reuses the helper.
- No label name, step order or agent name is in this code (`tracker/noWorkflowVocabulary.test.mjs` rule).
- Real-data replay of the rules over a read-only copy: `scripts/work-modes/run-item-replay.mjs`.

## The project feed (W4)

- `feed.mjs` — `createWorkFeed(...)`: `project` (`work:project`: Earlier / Now / Next), `activity` (`work:activity`: a keyset page of the merged feed, a window of at most 7 days) and `item` (`work:item`: the task panel). `feedSql.mjs` lists every statement (and every shape of the activity merge); `feedRpc.mjs` registers the three channels; `feedWiring.mjs` builds the box's feed from the engines' readers.
- Earlier is a count per kind since the last look (capped 7 days back, else 24 h), never a model. A row's agent and model come from `item_run` (a queued row falls back to the agent's configured model, else null = Auto).
- Every read starts from an index and is bounded; results are cached per `(read, version)` for at most a minute. `versionOf` is a seam: until W3's per-project hook lands it is the store's `total_changes()`. Other seams, all optional: `lastLooked` (W3's `project_mark`), `statusBlock` (W3's status rule and sentence facts), `liveLine` (the delegate engine's in-memory activity line), `scheduled`, `agentModels`, `capabilityJobs` (not wired: no in-memory list of capability jobs exists).
- `feedPlans.test.mjs` is the query-plan gate for all of it. Real-data replay over a copy of the store: `scripts/work-modes/feed-replay.mjs`.
