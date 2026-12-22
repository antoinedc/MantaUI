# Fix design: server freezes and slow screens (2026-12-22)

Reviewed: `f253e163` (the live checkout), box logs and 437 freeze profiles from 22 Dec 00:00 to 11:38, cross-checked on 21 Dec 12:00 to 22 Dec 11:38.
Choice: **three small pull requests that stop repeated work. No worker, no new store, no new cache layer.** No production code was changed.

## 1. What costs the most

Freezes of 2 s or more: **37.6 an hour, 99 s an hour**. Each sample of each profile is given to one cause, scaled to the length of its freeze
(`evidence/freezes-2026-12-22/causes.mjs`).

| Cause | s/h | share | longer window |
|---|---|---|---|
| Request tracking rebuilds the chat's request list once per finished answer | 56.0 | 57% | 60% |
| 30-day usage summary rebuilt every minute | 14.9 | 15% | 12% |
| Model matching when routing background work | 7.7 | 8% | 10% |
| Request tracking parses every launch record ever made (3,119 records, 20 MB) to find 3 open ones | 6.2 | 6% | 5% |
| Job and other JSON stores | 3.5 | 4% | 4% |
| Other usage aggregation | 2.5 | 2% | 2% |
| Garbage collection outside the above | 2.8 | 3% | 3% |
| Everything else | 5.1 | 5% | 5% |

Limit of the method: a profile starts 1.5 s into a freeze, so 476 s of the 1,148 s frozen were sampled. The unsampled part is assumed to have the same mix.

**The profiler's own start is a real stall on top.** It runs on the main thread: 68 s an hour for the logged freezes, about 1.8 s each. The freeze count leaves it out.
It is also paid for pauses of 1.5-2 s, which are not logged: in the hours that raised the profiler's own warning, the total was 180-224 s an hour. A 2.6 s freeze is felt as about 4.4 s.
It is paid per pause, so it falls with the pauses.

**Host pressure is not the main cause.** With our code perfect, at most 8% of the seconds would remain (garbage collection and "everything else").
- The main thread waited for a CPU 11% of the time it wanted to run, which stretches everything a little.
- It was not swapped out.
- The worst case replays offline at 2.7 s, all of it CPU time.

## 2. What the user feels

| Action | Calls in 11.6 h | Typical | Slowest call in a typical minute | Waits on |
|---|---|---|---|---|
| Home, first load after a restart | 6 of 6 restarts | **26-92 s** | | the wrong start-up signal (#271, cause found below) |
| Context and cache meters when a chat opens | 103 | **4.4-5.4 s** (1 in 10 minutes: over 60 s) | 7-8 s | reading the whole conversation (#270) |
| Chat messages | 135 | 2.6 s | 4.6 s | opencode; slow in calm minutes too |
| Fleet tasks | 835 | 1.1 s | 5.1 s | mostly opencode |
| Needs you | 853 | 0.7 s | 4.5 s | both |
| Conversation list | 980 | 0.5 s | 2.1 s | both |
| Agents' tracker calls | 2,767 | 0.8-1.6 s | 1.1-2.5 s | both |

Freezes hit whatever is clicked at that moment. They matter less for the typical wait. Minutes with a pause of 3 s or more against minutes under 1.5 s:

| | frozen minute | calm minute |
|---|---|---|
| Conversation list, typical | 299 ms | 237 ms |
| Fleet tasks, typical | 1,140 ms | 801 ms |
| Conversation list, slowest | 2.0 s | 1.4 s |

So brief 1 removes stalls, and **brief 3 is the one whose effect is visible on every restart and every chat opened**.

## 3. Ranked candidates

| # | Fix | Expected gain | Size | Risk | Verdict |
|---|---|---|---|---|---|
| 1 | Tracking: build the request list once per pass, and only the fields used | 56 → ~3 s/h. Worst chat 2.7 s → 0.07 s per event (MEASURED) | ~20 lines, 2 files | low: same answers on 224 of 224 comparisons | **Build (B1)** |
| 2 | Tracking: let the database pick the open launch records | 6 → ~1 s/h. 0.8-2.3 s → 0.1 s per pass (MEASURED) | ~15 lines, 1 file | low: same rows on today's store | **Build (B1)** |
| 3 | Keep the usage summary 10 min instead of 1 | 15 → ~1.5 s/h, plus the builds under 2 s that are not logged | 1 constant + comments | low: figures up to 10 min old | **Build (B2)** |
| 4 | Model matching: index ids and token classes once per catalogue | 8 → under 1 s/h. ~5 ms → 0.13 ms per lookup (MEASURED) | ~10 lines, 1 file | low: 0 differences on 3,670 ids | **Build (B2)** |
| 5 | #271: Home waits for the project list only, not the knowledge warm-up | 26-92 s off Home's first load after a restart | ~10 lines, 1 file | low: the signal exists and is used elsewhere | **Build (B3)** |
| 6 | #270: meters read the newest page first | ~5 s typical and 60 s bad cases → one page | ~20 lines, 3 files | low, one trap (B3) | **Build (B3)** |
| 7 | Reuse prepared statements (the original lead) | 15% on the tracking pass alone, little after fix 1 | ~5 lines | low | **Reject**: preparing was not the cost |
| 8 | Cheaper profiler start | most of its cost goes with fixes 1-4 | a second, always-running profiler to keep warm | medium | **Reject now**, re-measure after B1 and B2 |
| 9 | Jobs file (6.7 MB): split it or move it to a database | at most 3.5 s/h | large, migration | high | **Reject** |
| 10 | Move tracking, usage or routing to a worker | nothing beyond fixes 1-4 | large | high | **Reject** |
| 11 | "[pending-asks] couldn't read" lines | none: opencode dropped or timed out the read and the last known answer is kept | | | **No fix**: 3-10 lines an hour, harmless |

Freezes of 2 s or more, recomputed freeze by freeze (the table's fixes 1, 2, 3, 4 in order):

| After | 22 Dec | longer window |
|---|---|---|
| today | 37.6/h, 99 s/h | 29.9/h, 77 s/h |
| fix 1 | 14.9/h, 46 s/h | 10.7/h |
| fixes 1-2 (B1) | 12.4/h, 41 s/h | 9.2/h |
| fixes 1-3 | 5.6/h, 27 s/h | 4.9/h |
| fixes 1-4 (B1 + B2) | **2.1/h, 20 s/h** | **1.2/h** |

The target is under 5 an hour. It needs B1 and B2 together. These are estimates: shorter pauses can add up, and work we don't sample stays unknown.

## 4. Root causes

**Tracking (CONFIRMED, reproduced offline).** Every finished step in a tracked chat runs `attribute` (`requests/engine.mjs:124`). Its second loop goes through up to
100 finished answers. For each one it calls `candidateRows` (`:77`), which builds the full Fleet view of up to 20 requests (`store.mjs` `readList` → `wireRow`): answers, attempts, work.
Attribution uses four of those fields. Then it finds the answer was done long ago and moves on. In the worst chat that is 14,730 statements and 2.7 s in one block.
The cost grows as answers × requests.

| One event, copy of the live store | worst chat | all 113 chats |
|---|---|---|
| today | 2.7 s, 14,730 statements | 22.6-23.2 s |
| prepared statements reused only | 2.8 s | 19.8 s |
| list built once per pass | 0.12 s | 5.6 s |
| and only the fields used | **0.07 s, 704 statements** | **1.3 s** |

**Launch records (CONFIRMED).** `delivery.mjs:68` `rows("dispatch")` reads and parses every record. It runs each minute (`reconcile`, `:713`) and at each turn of a lead (`settledNeverStarted`, `:617`).

**Usage summary (CONFIRMED in profiles).** `optimizer/summary.mjs:27` keeps the answer 60 s, and a poller plus the optimizer plugin ask at least every minute. In 500 of 694 minutes a policy request waited 1.5 s or more.
Most callers want one value from it, the cache lifetime. Usage snapshots behind its gauges arrive only about every 10 min.

**Model matching (CONFIRMED).** `shared/modelCatalog.mjs` `lookupOne` normalises all 734 catalogue ids on every lookup, and `layer4Match` splits and classifies them all again.

**#271 (CONFIRMED in code; timing fits 6 of 6 restarts, not timed directly).** Home, its counts and the project page share one snapshot, which waits for `knowledgeEngine.ready()`
(`index.mjs:3546`). `ready()` also waits for the page index and every briefing to be rebuilt (`knowledge/engine.mjs:246`). The project list is usable before that, and the
engine already says so: `registryOpened()` (`:281`), today used only by task questions.

| Restart | Home's wait ended about | knowledge engine's first work after warm-up |
|---|---|---|
| 09:43:41 | 09:45:15 | 09:45:19 |
| 10:58:34 | 10:59:48 | 11:00:02 |
| 11:36:23 | 11:37:36 | 11:37:44 |

The last restart ran on the checkout with #2113 and Home still took 70 s, so the database queue is not the cause.

**#270 (CONFIRMED).** `rpc.mjs:1037` and `:1741`, and `handoff/wiring.mjs:120`, read the whole conversation 200 records at a time to use its last answer.

## 5. Briefs

Each merges on its own, in any order. **B1 first: it is over half the gain.** Common rules:
- No screen, setting or control changes. The CPU profiler is untouched.
- Related tests only while iterating. One full run at the end, on Freestyle:
  `~/.local/bin/fs-run.sh mantaui <worktree> '[ -d node_modules/yaml ] || npm ci --ignore-scripts --no-audit --no-fund; <cmd>' dev-manta-base`.
- Report: branch, commit, results, before/after figures, deviations, cases left unhandled.
- On return: the lead sends the branch to @tech-lead for owner review.

### B1. Request tracking stops redoing finished work
To: @dev. Goal: an event in a tracked chat costs tens of milliseconds, whatever the chat's history, with the same tracking results.

- Read first: this note §4, `src/server/requests/README*`, `engine.mjs:77-155`, `store.mjs` (`readList`, `wireRow`, `row`, `requestSpans`), `delivery.mjs:44-72, 617-630, 713-720`.
- Build, commit 1:
  - The store gets a light read for attribution: request, revision, objective, source spans, source time, and whether there are more than 20. Same order and same limit as `readList`. `candidateRows` uses it.
  - `attribute` keeps that list for the pass and rebuilds it only when the store's revision (`meta.revision`) has moved. Use it in both loops.
- Build, commit 2:
  - `reconcile` asks the database for launch records with no reply or a `START_UNKNOWN` one, for both `dispatch` and `resume`.
  - `settledNeverStarted` starts from the `dispatch-refusal` rows (65 today) and fetches each record with the existing `dispatchOfOperation`.
- Settled: don't skip finished answers by id. A file registered later changes what is asked, and must still be attributed. The revision check keeps that. No statement cache. No schema change.
- Out of bounds: `readList` and `wireRow` for Fleet, the 20-request limit (filed separately), the store's file format.
- Tests:
  - 60 finished answers and 15 requests, all attributed: one more event makes the same number of list builds as with 5 answers (count builds, not time).
  - A request revised, and one added, in the middle of a pass: the next answer sees it.
  - A file registered after its answer was attributed is still attributed.
  - The light read equals the old mapping on a store with clarifications, revisions and more than 20 requests.
  - `reconcile` and `settledNeverStarted` give the same records as before with replied, unanswered, unknown and refused launches.
- Before/after: `evidence/freezes-2026-12-22/attribute-bench.mjs` on a copy of the store. Before: worst 2.7 s, total 22.6 s. After: worst under 150 ms, total under 3 s. Delete the copy: it holds the user's messages.
- Size: small.

### B2. Background upkeep stops recomputing
To: @dev. Goal: the usage summary and model matching stop freezing the server, with the same answers.

- Read first: this note §4, `src/server/optimizer/summary.mjs:27, 268-306`, `src/shared/modelCatalog.mjs:75-120, 275-300, 345-390`.
- Build, commit 1: keep the summary 10 minutes (`TTL_MS`). Correct the comments that say 60 s for this memo. `optimizer:series` and prices keep their own 60 s.
- Build, commit 2: in `createModelIndex`, a map from normalised id to entry (the first entry wins, as today). Each entry's token classes are computed once and reused by `layer4Match` and `collapseAliases`.
- Settled: no refresh in the background, no worker, no split of the summary. The gauges and savings figures may be 10 minutes old.
- Out of bounds: the matching rules, the router, the ledger cache.
- Tests:
  - Two asks 9 minutes apart build once; 11 minutes apart build twice.
  - Matching gives identical answers to the base for every id of a catalogue fixture and its variants: bare name, `-fast`, a date tail, display name, with and without endpoint facts. Include two entries that normalise to the same id.
- Before/after: matching an unknown id on the box's catalogue: ~5 ms before, under 0.5 ms after.
- Size: small.

### B3. Home after a restart, and the chat meters
To: @dev. Goal: Home answers within seconds of a restart, and the meters of a long chat appear after one page is read. Closes #271 and #270.

- Read first: this note §4, `knowledge/engine.mjs:240-290`, `questionProject.mjs:11`, `index.mjs:3299-3365, 3492, 3540-3552`, `rpc.mjs:1037, 1741-1765`, `handoff/wiring.mjs:120`, `rpc.cacheTtl.test.mjs`.
- Build, commit 1 (#271): one small helper in `index.mjs` that waits for `registryOpened()` and returns the registry. Use it where the code waits for `ready()` only to read the registry: `list`, `lookup`, `get` and `identify` at the lines above.
  Leave `ready: () => knowledgeEngine.ready?.()` (`:3503`) and the knowledge engine alone.
- Build, commit 2 (#270): one shared read of the newest 50 messages. If it lacks what the caller needs and older messages exist, read everything as today. Use it in the three places.
- Settled, the trap in #270: for background work with no chosen cache lifetime, the cache meter needs to know whether the conversation **ever** paused for more than 5 minutes. When the newest
  messages show no pause, that case must still read everything. Ordinary chats and an explicit choice never need it.
- Out of bounds: `listMessages` itself, how a chat loads its messages, any change to what the meters show.
- Tests:
  - With the knowledge warm-up held open, `work:home`, `work:counts` and `work:project` answer. When the registry can't open, they answer as today and don't hang.
  - Meters on a conversation of 3,000 records: one page read. With no billed answer in the newest 50: same result as the full read.
  - A paused background task whose pause is older than the newest 50: still 1 hour. The existing cache-lifetime tests pass unchanged.
- Before/after: `work:home` slowest in the first two minutes after a restart (26-92 s) and `opencode:context` / `opencode:cache` typical (5.4 / 4.4 s).
- Size: small.

## 6. Live check after release
Add to the existing daily routine "Backend speed fixes: live check after release":

| After | Look at | Today | Must show |
|---|---|---|---|
| B1 | profiles led by `attribute`, per hour | 22 | under 1 |
| B1 | freezes of 2 s or more, per hour | 38 | about 12 |
| B1 + B2 | the same | 38 | under 5 |
| B1 + B2 | profiler start cost, s/h | 68 logged, up to 224 in all | under 20 logged; if not, reopen candidate 8 |
| B3 | Home, slowest in the 2 min after a restart | 26-92 s | under 10 s |
| B3 | context and cache meters, typical | 4-5 s | under 1.5 s |

## 7. Decisions for the user
None needed to start. For information: usage gauges and savings figures can be up to 10 minutes old (B2).

## 8. Unverified
- The hourly gains are computed from profiles, not from a running fix.
- The true length of a summary build on the box. A synthetic 300,000-row ledger took 0.9 s; the box's profiles suggest about 2 s.
- The conversation list reaching its 300 ms target: calm minutes show 237 ms, so it is likely, not proven.
- Whether chats load faster once the meters stop reading everything beside them (HYPOTHESIS).
- What makes Fleet tasks take 0.8 s in calm minutes. Not covered here; it is the next thing to look at.
