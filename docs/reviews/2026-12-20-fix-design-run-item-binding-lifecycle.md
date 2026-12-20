# Fix design: run-to-item binding records launches that never ran (2026-12-20)

Trigger: tracker #149, the day-2 report of the #1965 7-day check (routine `feb14686`, run `f124bb1391`).
Reviewed: `src/server/work/runItem.mjs`, `src/server/delegate.mjs`, `src/server/tracker/engine.mjs` at `796e0a099` (origin/main; the box runs `4ebba6d7`+, same binder code), read-only queries on `~/.manta/requests/state.sqlite` (20 Dec ~09:55 UTC, 3085 `item_run` rows), the server journal for 20 Dec.

**Choice:** one rule for the run table — *a row stands for a launch that really started, and follows that launch's id to its real end* — applied at the three places that break it (the sweep, a rolled-back launch, the one-time backfill), plus a one-time repair of the rows already written. Build it; no spec round is needed.

## Triage: the four findings of the routine, by cause

| Routine finding | Rows | Real cause | Verdict |
|---|---|---|---|
| "170 runs since go-live marked lost" | 155 backfill + 14 dispatch + 1 named | 155 are backfill rows (below). **All 14 dispatch rows ended `done`**: the tracker's own `work-ended … status:"done"` event exists for each. The named one was a rolled-back launch. | Defect B |
| "rows dated 21 Dec, after today" | 43 | Backfill took an ended dispatch's *scheduling* time (`next_at`, pushed into the future by back-off) as the run's start, for a job id that never launched. | Defect A |
| "Untitled task" filed items | 3 (#133, #142 MantaUI; #262 Envie) | The 60 s sweep bound a **request reservation** record (no title, no agent: it exists only to hold ids before the launch) and filed an item for it; the real launch then found the row taken and kept that item. | Defect C |
| "'backfill' kind not in the spec" | 155 | It is in the spec (§1.4: `how … |backfill|`, backfill paragraph). The routine prompt just didn't list it. | Not a defect; the routine should exclude `backfill` from "since go-live" counts |

Real coverage since go-live, backfill excluded: 464 runs, 100 % with an item. Real lost runs: at most 1 of 464 (the named one, itself a rolled-back attempt), not 170.

General cause, one sentence: **the binder writes a run row for things that were never a started run — a reservation, an attempt the box rolled back, a dispatch id that never launched — and once such a row is settled, the real run under the same id can no longer update it.**

### A. Backfill invents runs and times — CONFIRMED
- `runItem.mjs:300-320`: every ended dispatch and every job link becomes a row; with no record and no `work-ended` it is `lost`; `createdAt = job.createdAt || started.at || dispatch.next_at || now` (`:314`).
- Data: 553 backfill rows have no start evidence at all (`status='lost' AND started_at IS NULL`): 441 ended dispatches whose current job id never launched (the tracker re-mints a job id on relaunch, `engine.mjs:1357/1429`, then the label closed) and 112 job links with neither record nor event. 155 of them carry an invented time: 112 = the backfill's own clock (19 Dec 10:39), 43 = a future `next_at` (21 Dec 22:02–22:11).
- Consequences today: 448 items show a phantom "stopped" run in their task panel; the "a later run picked this failure up" test (`n.created_at > r.ended_at` in the Failed status and the failure ping) is satisfied by a phantom row, hiding 6 failed runs; every "since go-live" window counts them (the routine's 619 / 170).

### B. A rolled-back launch that is retried stays "lost" forever — CONFIRMED
- The delegate binds right after the record is saved (`bindRunFor`, `delegate.mjs:3792`). When the launch is then proven not admitted, the record is removed (`rollbackLaunch` → `removeJobRecord`, `delegate.mjs:5394/6999`) and the tracker puts the dispatch back to waiting **with the same job id** (`engine.mjs:1283`).
- The next sweep finds a live row with no record → `lost`, `record-gone` (`runItem.mjs:274-281`). The retry calls `bindRun`; the row is already bound, so only `refreshRun` runs, which only touches `queued`/`running` rows (`:24`) — no-op. `runEnded` has the same guard (`:218`). The real run's start and end never reach the row.
- Evidence: Ronda #131 review, 20 Dec 08:41:30 journal "wasn't started (attempt 1, tried again in 60s): Couldn't attach ronda's notes"; row lost 08:41:53; the run then started 08:42:47 and ended `done` 08:55:51 (item events). Same pattern on all 14 dispatch rows (attempts 2–73). Independent case (not the tracker): MantaUI named run `job_e64b…` (20 Dec 05:04, "Session not found" in the journal), rolled back and relaunched by the request reconciler under a new id.

### C. The sweep binds a reservation — CONFIRMED (code path + data shape)
- A request-bound launch first saves a reservation record (`delegate.mjs:6592-6601`: `origin:"delegate"`, `status:"running"`, `launchState:"request-reserved"`, no title, no agent, no item reference). It then builds the worktree and session, and only then saves the real record and binds it.
- The sweep (`runItem.mjs:247-262`) skips ended, paused, bound and pre-backfill records, but not a reservation; it files R4 with title "Untitled task", key `run:<job id>`, agent "agent". The real launch then reuses the same job id, `bindRun` sees the row bound (`:189`) and keeps the Untitled item — the item the launch named is lost.
- Data: all 3 rows have `agent NULL`, `model NULL` at bind, a `requestId`, and the Untitled title — exactly the reservation's fields; two belong to the request whose first attempt (`job_e64b…`) named item "15 job worktree placement".

## Options

| Option | Right on the failing + neighbouring cases | Cost | Fit | Verdict |
|---|---|---|---|---|
| 1. Patch the readers (exclude `backfill`/`lost` from counts, clamp future times in queries) | Hides A in some reads, leaves B and C wrong; every new reader must remember | 0 | Spreads one rule across many queries | No |
| 2. **Make the writer honest: no row until a launch is real; a rolled-back launch takes its row back; a re-bind of the same id revives a `record-gone` row; backfill only writes rows with start evidence and only observed times; one-time repair** | Fixes all three classes, for tracker, request-bound and plain launches alike | One delete or update per rollback (rare: ~15/day today); repair is one bounded pass at boot | Uses the existing seams (`bindRun`, `sweep`, `backfill`, marker in `work_meta`) | **Chosen** |
| 3. Grace period before `settleGone` (e.g. 10 min) | Hides B only when the retry comes within the grace; tracker back-off reaches hours (attempts up to 73) | 0 | Timer tuned to today's back-off | No |

## Build brief for @dev

Read `src/server/work/README.md` and `src/server/requests/AGENTS.md`-area notes first. Run only related tests while iterating (`node --import ./scripts/testSandbox.mjs --test src/server/work/runItem*.test.mjs src/server/delegate*.test.mjs` and the tracker tests you touch); heavy runs (full suite, typecheck) go to a Freestyle VM via `~/.local/bin/fs-run.sh`, once, at the end. No user-facing control or workflow step is added by this work.

- **C — the sweep never binds a reservation.** In `sweep`, skip a record whose `launchState` is `request-reserved` (the launch binds its own record moments later; an abandoned one is taken back by `settleLeftoverReservation`, never a run). Same guard in `bindRun` itself, returning `{ skip: "not-started" }` without writing, so no future caller repeats it.
- **B1 — a rolled-back launch takes its row back.** Add `unbindRun(jobId)` to the binder: in one transaction, delete the `item_run` row (and its `item_link` job link) only while the row is `queued`/`running`, then apply R6 (`settleItem`) to its item. Call it wherever a record is removed because its launch was proven not admitted or never started (`rollbackLaunch` / `rollbackDelegateLaunch` / `rollbackContinuation`'s record removal, `cancelQueuedJob`, `settleLeftoverReservation`). Failure is warned, never thrown (spec principle 5).
- **B2 — safety net for a crash between the two.** In `bindRun`, an existing row with `status='lost' AND end_reason='record-gone'` for a record that is live again is revived: status from the record, `ended_at`/`end_reason` cleared, item re-activated, in one transaction. A row lost for any other reason, or ended, is never revived.
- **A — backfill only writes runs it can prove started.** A candidate needs a kept record, or a `work-started` event for that job id; otherwise no row. `created_at` = the record's `createdAt` or the `work-started` time — never `dispatch.next_at`, never the backfill clock. (Changes `BACKFILL_SQL`/`backfill`; the marker keeps it from re-running, so this only protects new boxes and the tests.)
- **Repair (once, marker `work_meta.item_run_repair_1`, at boot next to the backfill, off the request path):**
  1. delete `how='backfill'` rows with `started_at IS NULL AND ended_at IS NULL` that have no kept record (553 today) — rows only; the `item_link` job links and item events they were built from pre-existed and stay;
  2. for rows `status='lost' AND end_reason='record-gone'` whose item has a `work-ended` event naming that job id, set `status` and `ended_at` from that event (14 today);
  3. R6 for every item touched. Log the three counts once.
  The statements go in the binder's `SQL`/`BACKFILL_SQL` lists so `runItemPlan.test.mjs` covers them (the repair, like the backfill, may scan once at boot).
- **Out of bounds:** no change to R0–R4 matching or to dedupe; no reading of the launching message; no grace timer; no change to the routine (the lead updates its prompt, below); the 3 existing "Untitled task" items are not touched by code.
- **Settled:** deleting phantom rows (not relabelling them) — they never were runs, the spec says a dispatch that has not launched is not a run, and the item link that produced them stays. A run lost because its record vanished while running for real (no rollback) stays `lost`; that is honest.
- **Acceptance (tests, each red before the fix):**
  1. A reservation record in the sweep's input gets no row and no item; the real launch under the same id then binds to the item it names (`named`).
  2. Tracker dispatch: bind → rollback → sweep → retry with the same job id → run ends `done` ⇒ one row, `status='done'`, correct `ended_at`; no `lost` in between when the rollback ran; the item's events show one start and one end.
  3. Independent case: a request-bound named launch rolled back and relaunched under a **new** job id ⇒ the first id has no row, the second binds to the named item.
  4. B2: a `record-gone` row whose record comes back is revived; a `done` row is not.
  5. Backfill on a fixture with an ended dispatch that never launched (future `next_at`) and a job link with no record/event ⇒ no row for either; a link with a `work-started` event ⇒ a row at that time.
  6. Repair on a fixture: phantom rows gone, the 14-shaped rows `done`, second boot no-op; no row anywhere with `created_at` > now.
- **Corpus gate (real data):** run `scripts/work-modes/coverage-gate.mjs` (it works on a read-only copy) with the repair applied to the copy, and report before/after: rows with `created_at` > now (43 → 0), backfill rows with no start (553 → 0), `record-gone` rows with a `done` end event (14 → 0), share of post-go-live runs with an item (must stay ≥ 99 %, backfill excluded), items whose task panel shows a phantom run (448 → 0). Commit the report under `docs/reviews/`.
- **Size:** M (binder + three delegate call sites + repair + tests). One branch.

**On return:** when @dev returns the branch, send it to @tech-lead for review.

**After merge (live check the lead runs, read-only, after the box has the release):** in `~/.manta/requests/state.sqlite`: `SELECT COUNT(*) FROM item_run WHERE created_at > strftime('%s','now')*1000` = 0; `work_meta` has `item_run_repair_1`; no new `Untitled task` item filed by `launch` in 3 days; `lost` rows among non-backfill runs since the release ≤ 1 % and none of them has a `work-ended` event of its job id.

## Decisions for the user (recommendation first)
1. **Delete the 553 phantom rows rather than keep them labelled** — recommended: they are not runs, and every reader would otherwise need an exception. Derived data; the job links and item events they came from stay.
2. **Filed-item volume** (separate item filed): Envie filed 26 items on 19 Dec, over the spec's 24/day finding threshold. The cause is not this defect: a lead running design → build → review → fix → delta-review launches each step from the main branch without naming the item, so each step files its own item (Envie "Brief B": 7 items, #254–#260). The spec already parks "close auto-filed items" for the 7-day verdict; recommended: decide it then, with these numbers.

## For the lead (no code)
- The routine `feb14686` prompt should count "since go-live" on `how <> 'backfill'` and list `backfill` as a known kind; otherwise its remaining 5 reports repeat findings 1 and 4. (Editing a routine is the lead's call.)
- The 3 "Untitled task" items (#133, #142 MantaUI, #262 Envie) can be closed or retitled by the lead.

## Unverified
- Which exact relaunch path produced `job_f1bc…` after `job_e64b…` (records are pruned): the request reconciler is the HYPOTHESIS; acceptance test 3 covers the behaviour either way.
