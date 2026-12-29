# Manta server load on a busy box: two fixes (2026-12-29)

Read at `dd17fe04` (main). Every file the two fixes change, except `index.mjs` (not compared), is the same as on the live `f0e1ecdd5`; `opencode.mjs` changed only in its model and provider reads.
**P** = proven (live measurement or code), **I** = inferred. No code was run for this spec.

**Choice: (1) pace the search index's re-read of history; (2) stop two request loops that ask OpenCode the same thing again and again.** No new setting, control or step.

## Causes

| # | Cause | Proven | Inferred |
|---|---|---|---|
| 1 | The history re-read never slows down. `syncOnce` (`transcriptIndex.mjs`) uses the 2 s gap whenever a pass indexed or removed anything, and every pass reads both new rows and a history slice | Code; 43 passes in 9 min; writer thread 25% of a core | Its share of the disk reads. A cycle is about 1 h 45: 43 passes covered 7 h 06 of history, the index spans about 84 h, so about 510 passes of 12.6 s |
| 2a | Running command output is read again 250 ms after each answer (`streamInterp.mjs`, `startShellPoll`), also when silent, over the 20,000-character display cap or unwatched. Its timer starts inside the event handler, so it counts as `event-pump` | Code. The 22 Dec review measured 420-709 such reads a minute | It is most of today's 241 a minute: 250 + 312 ms per read is 107 a minute per command, so 2-3 running commands explain it all |
| 2b | Knowledge capture, once the budget refuses, still reads one session record per waiting conversation **every minute**. `captureOnce` (`capture.mjs`) checks exclusion before budget, and a conversation already in catch-up stays "dirty" with no retry time | Code | That this is most of the 140 a minute. The short 121 ms mean fits single-record reads. Live check A settles it |
| 3 | `(none)` is every request made outside a named source: REST routes under `/api` (which include the checks before agent commands) and bare timers. Only pollers, `/rpc`, the event pump, reconnects and a few named sweeps set a name | Code | Which routes dominate |
| 4 | Main thread at 45%, spread thin | Two profiles | Not traced to triggers here. Fix 2 removes some answer handling; the size is unknown |

`provenance-timeout` (25 in 5 h): the list of internal sessions is allowed 3 x 250 ms, which a stalled main thread can miss. The index pass then waits 60 s; a search that hits it returns nothing. Expected to fall with the load. Not fixed separately.

## Fix 1: pace the search index (M)

**Files:** `src/server/transcriptIndex.mjs`, `src/server/knowledge/transcriptSearchIndex.mjs`, their tests.

**Behaviour**
- `sync()` takes `history: true|false`. New rows are read on every pass, history only when asked. This applies to both sources (OpenCode's database and the coordinator's store).
- Once the index is caught up: a pass every **30 s**, with a history slice at most every **2 min**. If the new-row read returned a full batch, the next pass runs after 2 s, without history.
- While not caught up (new index, or the old-file upgrade), keep today's pace. Caught up = an eviction floor exists, or a saved "first cycle finished" mark. A box with neither does one more cycle at today's pace.
- **Replies still being written.** The new-row position moves past a reply when it is created, so its final text is found only by the history re-read. Slowing that alone would make search worse. So keep a list in `index_meta` of replies seen without a completion time and re-read them by id each pass, until complete or 24 h old (at most 500, oldest dropped). The history re-read stays the backstop.
- Deleted rows are still checked on every pass. Raise that batch from 64 to 160 so the rate stays the same at the slower pace.

**Out of bounds:** size cap, eviction, search, schema of the indexed tables, the 500-row batch.

**Tests**
1. Caught up, one new part on every pass: over 10 simulated minutes at most 5-6 history slices and about 20 passes (red today).
2. A new completed message is indexed by the next pass.
3. A reply indexed half-written has its final text after the pass that follows its completion, with no history slice.
4. An old message edited without a new date is corrected within one cycle; a deleted one disappears.
5. A new index reaches the end of history at today's pace; 1,200 new rows are taken without waiting 30 s between batches.
6. Independent case: tests 2-4 against the coordinator's store.

**Expected (I):** writer thread from 25% to about 3-8% of a core. History costs about 3 s every 120 s = 2.5%; the cost of a new-rows-only pass is unmeasured. History reads fall about 10 times. A full cycle becomes about 17 h, so a silent edit to old history can take that long to show.

## Fix 2: stop the two repeat-request loops (S)

**Files:** `src/server/streamInterp.mjs`, `src/server/knowledge/capture.mjs`, `src/server/index.mjs` (label only), their tests, `docs/repo-notes/chat-transcript-ui.md` (states 250 ms).

**Behaviour**
- **Command output:** the first 4 reads stay 250 ms apart, so short commands look the same. After that, 1 s while output arrives and 3 s when the last read was empty or the display cap is reached. New output returns it to 1 s. Final output still comes with the tool result. On long commands, live text arrives about once a second.
- **Capture:** ask the budget before looking the conversation up. If refused and the conversation is already in catch-up, return without any request; it stays queued. The exclusion check still runs before any content is read or sent to a model. A conversation not yet in catch-up behaves as today.
- **Naming:** run each `/api` request under `http:<route>`, ids masked as the `[latency] http` line does. No limit on it. This shows who `(none)` is.

**Out of bounds:** pool sizes, sweep intervals, a general session cache.

**Tests**
1. A command silent for 60 s is read at most 25 times (about 240 today with instant answers); one with steady output at most 65.
2. A 1 s command still streams; no byte is lost or repeated across a change of pace; reading stops when the tool ends.
3. 100 waiting conversations in catch-up and a refusing budget: a tick makes 0 session reads (100 today). When the budget allows again they are captured.
4. An excluded conversation is never read for content, whatever the budget says.
5. Two different `/api` routes are counted under two names.

**Expected (I):** `event-pump` 241 to about 40-105 a minute (18-46 per running command). `knowledge` 140 to under 20, if check A confirms 2b. Together about 255-320 of 750 requests a minute, 34-43%. Shorter queues should shorten the checks before agent commands; by how much is not predictable from this data.

## Order and measuring
Build fix 2 first (small, and it targets what the user feels), then fix 1. They share no code. Compare 30 min before and after each, with a similar number of running tasks:
- `[latency] oc-req` per source, and `[latency] gauge` for `oc-main-queue`.
- `[latency] http` for `command-check` and `tool-set` (medians today 1.6-3.2 s and 1.9-3.5 s).
- CPU of the index writer thread, passes per 10 min, I/O pressure.
- By hand: a new message is found by search within a minute.

If command-check is still over 1 s at the median, use the new route names to choose the next fix.

**Live check A (read-only, before building 2b):**
`node -e 'const {DatabaseSync:D}=require("node:sqlite");console.log(new D(process.env.HOME+"/.manta/knowledge/state.sqlite",{readOnly:true}).prepare("SELECT count(*) dirty, sum(backlog_since IS NOT NULL) in_catchup FROM capture_session WHERE dirty=1").get())'`
About 100 or more `in_catchup` confirms 2b. Under 20 means the knowledge requests come from elsewhere: build the rest of fix 2 and trace that first.

## Rejected
| Option | Why |
|---|---|
| Only raise the 2 s gap | One line, but leaves half-written replies unsearchable for hours |
| Drop the history re-read | Silent edits would never be corrected |
| Index on events | Misses what happens while disconnected; the re-read is still needed |
| Bigger or smaller index | No eviction was seen, so the cap is not the cause |
| Remember session records for all readers | Many callers use them to decide whether something still exists or changed; a stale answer is risky |
| More sockets to OpenCode | OpenCode is already the slow side |
| Slow down `delegate-activity` (61 a minute, 867 ms) | Next candidate; it feeds the task checklist line, so measure after these two |
| Tune the main-thread functions | None exceeds about 5% |

## Libraries considered
| Need | Candidate | Verdict |
|---|---|---|
| Pacing and back-off | `p-queue`, `bottleneck` | Not needed: two timers with a changing delay. From general knowledge, not researched |
| Search index | SQLite FTS5 (in use) | Keep; the engine is not the problem, the schedule is |

## Decisions for the user
None.

## Not verified
- The split of `event-pump` and `knowledge` by call; every expected gain.
- Whether other loops share this fault: only `setInterval` uses in `src/server` were listed, not each one judged.
- Saved data: nothing needs repair. Waiting captures stay queued and the index corrects itself.
