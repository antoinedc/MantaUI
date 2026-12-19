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
- Every read starts from an index and is bounded; results are cached per `(read, version)` for at most a minute. Reads are cached against W3's per-project version (`versions.of(project)`); the touch log (`tracker/touchLog.mjs`) also records `item_run` and `request` writes for it. `status` and `facts` come from W3's status snapshot, `lastLooked` from its `project_mark`. Other seams, all optional: `liveLine` (the delegate engine's in-memory activity line), `scheduled`, `agentModels`, `capabilityJobs` (not wired: no in-memory list of capability jobs exists).
- A run the box lost (its record is gone; `item_run.status = lost`) is shown as "stopped", at the moment the box noticed (its `ended_at`), not when it really stopped, which nothing records. Earlier's "and N more" counts tasks, not runs or events. The panel and the activity feed show a landing once: a closing `state-set` right after `shipped` is left out (`followsShipped`).
- `feedPlans.test.mjs` is the query-plan gate for all of it. Real-data replay over a copy of the store: `scripts/work-modes/feed-replay.mjs`.

## Status, counts and Home (W3)

- `statusRule.mjs` — `statusOf(counts)`: the status order (Needs you > Failed > Blocked > On track > Quiet) and the `rule` table the pill shows, from counts only.
- `statusReads.mjs` — `createStatusReads(...)`: ONE snapshot of the box (indexed, bounded statements listed in `SQL`) behind `work:counts` and `work:home`. It is kept until the box's version moves, the Needs-you counts change, the hour turns (the 24-hour strip), a failure leaves its 24 hours, or a minute passes (the registry's project list has no hint).
- `needsMemo.mjs` — ONE shared computation of the Needs-you read per 3 s window (the RPC, the project summaries and the counts share it), dropped by the hints that say it moved.
- `needsCounts.mjs` — the per-project Needs-you counts, from the read the sidebar already pays for (through the memo): asked at most once per 15 s, refreshed on `taskQuestion` / `agentChange` hints and (while a screen watches) on `agentFleet`.
- `versions.mjs` — the per-project version hook and the `work.changed {projects, version}` bus hint (≤ 1 per project per second; no project = everything). The tracker engine's change hook, the run binder, the artifact book and `work:looked` name the projects they touch. W4's reads cache against `versions.of(project)`.
- `projectMark.mjs` / `statusRpc.mjs` — `work:looked {project, at}` (monotonic, ignores a time > 60 s ahead; seeded once from the topics store) and the three channels. Errors are class 1.
- `src/shared/workWords.mjs` — `statusSentence(facts, fmt)`, the sentence built on the client from the facts; `workWords.fixture.json` pins the iOS port.
- Replay over today's real data (read-only): `scripts/work-modes/status-replay.mjs`.
- `../tracker/touchLog.mjs` — which projects a tracker write touched, recorded by TEMP triggers on the tables the reads show (so no write site can forget to name its project); the engine's change hook names them and stays silent when nothing was written.
- `scaleFixture.mjs` / `statusTiming.test.mjs` — the A9.2 timing at ten times today's store (`WORK_TIMING=1`, measured on a Freestyle VM).

## Load gate and real-data coverage (W7)

- `loadWorld.mjs` / `loadGate.test.mjs` — ONE test over every work-modes read channel (`work:counts`, `work:home`, `work:project`, `work:activity`, `work:item`, `artifacts:ready` / `all` / `get`, the `needs:context` read) and every writer (run binding and end, artifact recording, seen, dismiss, `work:looked`), composed as `index.mjs` composes them on the ten-fold store of `scaleFixture.mjs` (157k events, 9k items, 50k runs, 10k artifacts, chase deadlines on every watched item). `WORK_TIMING=1`, on a Freestyle VM only: it prints each read's p95 cold and cached, each write's p95, the event-loop delay while bursts of reads (one tick; eight clients taking turns; plus writes) run, and fails over 10 ms p95 cold, 1 ms cached, 10 ms for a write, or more than 2 hints for 100 writes to one project. Without `WORK_TIMING` only the check that the harness still builds and every channel answers runs.
- A write goes through the tracker engine's `wrote()`, which re-arms the timer with `nextWake()` after EVERY write: that must stay an aggregate, never a read of every watched item (it cost ~100 ms per write at ten times today's items).
- `coverageGate.mjs` / `scripts/work-modes/coverage-gate.mjs` — the real-data check: runs with an item, artifact counts by kind, every project's status and Envie's `work:project`, on a COPY of the live stores (read-only `VACUUM INTO`, the JSON files copied; nothing live is written; `coverageGate.test.mjs` fingerprints the live files). `--strict` exits 1 under 99 % or over the filed-per-day baseline (the A1.11 routine).
