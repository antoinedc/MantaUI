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

## Context text (W5a engine, W5b wiring)

- `contextText.mjs` (W5a) — the engine on the `context_text` table: `raiseContext` (one `due` row, in the caller's transaction), the 60 s `pass` (≤ 2 rows, one model call at a time, facts check, redaction, fallback, 60 calls per UTC day), `read` (never a model call), `settleContext`. `contextWiring.mjs` holds the engine and the registry the readers register in.
- `contextKeys.mjs` (W5b) — the keys (`a:<artifactId>`, `q:item:<itemId>:<holdSeq>`, `q:task:<id>`, `q:chat:<id>`, `q:review:<jobId>`) and `createQuestionContext`, the raise/settle sites of stored questions and finished tasks' decisions (a failure is warned, never thrown: the question or the job's end goes on).
- Raise sites, each ONE insert, and never a model call: `artifactBook.record` (for the person, not recorded seen; in the record's own transaction), the tracker's `hold()` when `holdIsForUser`, `handToUser` (the settle check handing a pending hold over), `taskQuestions` `store()` (a stored question: `q:task:` for a job's, `q:chat:` for any other session's), `afterJobEnded` (`isOpenDecision`: `q:review:`). A task/chat question and a review live in other stores (the job file, `.questions.json`), so their insert follows the write instead of sharing its transaction.
- Settle sites: `artifacts:seen` / `dismiss`; the tracker's `clearHeld` (answer, dismissal, lapse, close) and the hold that replaces another; placing an item; `taskQuestions` `hint()` for any question that is no longer `open`; `onReviewed` (Done, opened). A settled row is never written or rewritten; an artifact's panel still reads what was written (`read(key, {settled: true})`), a question's does not.
- `contextGatherers.mjs` — one reader per key prefix. Every source states a task as `#N` and a time as `YYYY-MM-DD HH:MM` (UTC) (`ref`, `stamp`), because the facts check holds the reply to what the sources say. A reader answers `null` when the thing is gone, answered, replaced or seen: the engine settles the row with no model call. Statements are in `SQL` (`contextPlans.test.mjs`).
- `contextRpc.mjs` — `needs:context {key}`; `artifacts:get` fills `context` from the same engine. `agents:needs-you` entries carry `contextKey` (a form nobody captured and a duty conflict have none). `needs.context {key}` is published when a text is written.
- Not raised: a question the user gets back through "undo" (it has no row; its card shows the agent's own words), and a form nobody captured.
