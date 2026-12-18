# Work modes backend (src/server/work/)

Spec `docs/superpowers/specs/2026-12-18-work-modes-backend.md`. This folder holds the run table (W0) and the binder that gives every run of a project an item (W1).

- `schema.mjs` — `item_run`, its indexes, `item_link_ref` and `work_meta`, created in the request store's `CREATE … IF NOT EXISTS` block (additive; schema version stays 4).
- `runItem.mjs` — `createRunBinder({ seam, identify, branchOf })`. `bindRun(job, ctx)` applies R0–R4 (dispatch, named, continues, same code version, same branch, file one from the run's own title) and commits the row, links, `work-started` and open → active in ONE transaction on the tracker engine's `workSeam`. `runEnded(job)` settles the row, writes `work-ended` (not for a tracker dispatch) and applies R6 (active → open when nothing keeps the item going). `sweep(records)` settles live rows and binds records that have no item; `backfill(records)` runs once.
- The delegate engine calls `deps.bindRun` after a record is saved and before the first network call (`startJobV2`, `continueJobRecord`, `resumeJob`, `adoptExistingSession`); a failure never holds the launch: the record gets `itemPending` and the 60 s sweep binds it. A named item that isn't the project's is refused by `agents.mjs` (`namedItemRefusal`) before anything starts.
- `queryPlan.mjs` — the load gate: `planProblems(db, statements, { forbid, allowScan })`. Every statement `runItem.mjs` issues is in `SQL`, and `runItemPlan.test.mjs` fails if one scans a busy table. A part that adds statements adds them to its own list and reuses the helper.
- No label name, step order or agent name is in this code (`tracker/noWorkflowVocabulary.test.mjs` rule).
- Real-data replay of the rules over a read-only copy: `scripts/work-modes/run-item-replay.mjs`.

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
