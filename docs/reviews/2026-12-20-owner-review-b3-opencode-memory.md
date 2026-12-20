# Owner review — B3: opencode memory (plugin-load probe + load-safe plugins)

Spec: `docs/reviews/2026-12-20-fix-design-backend-speed.md` §3 and brief B3 (commit d3f101b95).
Branch `b3-opencode-memory-plugin-load-p`, pinned at **4c1d920ef** (probe alone: fcc13da8b), base origin/main 1ace8519a.
Reviewer: Tech Lead (owner). Read-only: nothing on the branch was edited.

```
VERDICT: CHANGES  (lead: FIX FIRST — do not merge as is)
COMMIT: 4c1d920ef
CORPUS: real-opencode sandbox run (OpenCode 2.0.30, plugins installed exactly as on a box, 15 location boots,
        main vs branch) + heapStats timing inside the opencode binary + Promise.race retention in Node and in
        the opencode binary's own Bun. Unit tests and mutations re-run on Freestyle (results below).
UNVERIFIED: live event rate on the plugin stream (no read access to the live opencode event stream from this job);
            whether opencode ends a plugin's event stream when it evicts the location (needs a >60 min run).
```

## What was checked, and what it showed

| Claim / question | How checked | Result |
|---|---|---|
| Plugins are loaded as fresh module copies per boot (spec premise) | Sandbox, real binary, 15 boots | **MEASURED, confirmed**: `moduleGen` = 1 on all 48 probe lines and on the spy plugin; `loadSeq` 1…16 per plugin |
| Exit listeners grew per boot on main and are flat on the branch | Same sandbox, main vs branch | **MEASURED**: main 2→17 (+1 per boot), branch flat at 2 (the probe's first line shows 1 before claude-max loaded) |
| Cross-plugin dynamic import works in the real install layout | Same sandbox (`$XDG_CONFIG_HOME/opencode/plugins/<name>/`, what the release installs) | **MEASURED, works**: all three plugins write lines; no `plugin_load_probe_error` in the server log |
| `bun:jsc` heapStats works in the compiled binary | Same sandbox | MEASURED: first manta line carries `heap` |
| Cost of heapStats on a big heap | Spy plugin inside the real binary, heap grown in steps | **MEASURED**: 76 ms at 117 MB heap / 1.2 M objects; 730 ms at 0.74 GB; 1.2 s at 1.3 GB; **2.7 s at 2.7 GB; 4.6 s at 4.8 GB (RSS 6.3 GB)**. Synchronous: the whole opencode process stops meanwhile |
| Event stream scope | Spy plugin: one reader per setup, counts events by folder | **MEASURED**: the plugin stream is process-wide. 15 readers alive, each received events of every folder (119 of 120 events seen were another folder's); none ended while their locations lived |
| Per-event cost of the new reader loop | `Promise.race([iterator.next(), consumer.stopping])` against a never-settling `stopping`, 1 M events in Node 26, 300 k in the opencode binary's Bun | **MEASURED**: retained after full GC, **392 B/event (V8), 128 B/event (Bun)**; plain `iterator.next()`: 0 |
| Location identity in opencode | opencode 2.0.30 binary: the eviction code | MEASURED (code): a location is keyed by folder + workspace id, evicted after 60 min idle and only when no session in it is active; Manta never sets a workspace id |
| B4 covers point 3 (option c) | Diff of `b4-faster-screens-conversations` (95116fefb) | Yes: agent-home conversation lists come from the DB in one read, needs-you from the event-fed index; the folder-scoped list stays only as the fallback when the DB is unreadable. B4's live check counts agent-home boots/day |
| Tests green, mutations red | Freestyle, see "Test runs" | see below |

## Findings

1. **Blocking — the new event reader leaks per event, faster than the leak it fixes.** `manta/lib/briefing.ts:397`
   (MEASURED cost, INFERRED total). Every event the reader takes races against `consumer.stopping`, a promise that
   only settles when the reader is replaced. Each race leaves a reaction on that promise for good: 128 bytes per event
   per reader in the opencode binary's runtime (392 B in Node). The stream is process-wide, so every live reader pays
   for every event in the process. At an assumed 300–3,000 plugin-stream events a minute (unverified; streaming parts
   make it high) that is ~55–550 MB a day for each live reader, and today 24–36 locations are live at once (the axiom
   copy count from earlier today). The bug being fixed is ~4.6 GB a day (866 boots × 5.3 MB).
   **What would pass:** no per-event allocation tied to a long-lived promise. E.g. a plain `await iterator.next()` loop
   that checks `consumer.stopped` after each event, with `stop()` itself calling `iterator.return?.()` (caught and
   logged). Test: feed one reader 200 k events and assert the retained heap after a forced GC grows by less than ~1 MB
   (the same harness shows 0 for the plain loop); run it once with the current code to see it red.

2. **Blocking — the heap census freezes opencode for seconds.** `manta/lib/loadProbe.ts:23,111` (MEASURED). My spec
   asked for "at most every 10 minutes"; the measurement shows that was wrong: 2.7 s at a 2.7 GB heap, 4.6 s at 4.8 GB,
   during which every running session stops streaming. With ~866 boots a day nearly every 10-minute window has a boot,
   so a late-lifetime process would freeze ~144 times a day for several seconds. That is a new user-visible stall.
   **What would pass:** the census runs only while it is cheap, where it is also most informative (module records
   piling up per boot show early): sample only when the heap is under ~1 GB (≈ 1 s or less, measured), at most once an
   hour, plus opt-in for any later sample through an env var (`MANTA_PLUGIN_PROBE_HEAP=1`). Every other field of the
   line stays on every load. Test: with a stubbed heap size above the limit, no census is taken.

3. **Should — the reader of a folder that is never booted again lives forever, and the probe can't see it.**
   `manta/lib/briefing.ts:339–356` (MEASURED: readers are process-wide and none ended while their location lived;
   INFERRED: nothing ends them at eviction). The takeover only fires when the same folder boots again. 657 of 866
   boots a day are job or session worktrees, mostly booted once, so this bounds retained readers to one per folder
   ever seen (474 a day), not to the live locations. Each one keeps its setup (lead, tool scope, briefing caches,
   `ctx`) reachable and decodes every event of the process. My spec allowed exactly this ("a map keyed by directory
   that a new setup for the same directory replaces"), so this is the spec's gap, not @dev's deviation.
   **What would pass (this round, small):** the probe line gains `liveReaders`, a process-wide count of readers
   started minus ended, so the live box answers within a day whether readers pile up. **Next round, if they do:** the
   reader holds its setup only weakly (a `WeakRef` to the object carrying the handlers, which the setup's registered
   hooks keep strongly) and returns the iterator at the first event after that object is collected, so its life
   follows opencode's own hold on the location, whatever opencode does with the stream.

4. **Answered, not a finding — releasing an older reader can't silence a live session.** INFERRED from opencode's
   code plus the plugin code. A second setup for the same folder only happens after opencode evicted the first, and
   it evicts only when no session there is active. The new reader gets every event (the stream is process-wide), so
   nothing is lost for new requests. The one window is a request already running on the evicted location. Its lead
   brief and tool scope could then miss a compaction or deletion event and keep a stale cached answer until the next
   compaction. The briefing falls back to its no-stream path, as designed. Lead posts and tool calls don't come from
   the stream (the stream only does prefetch and cache resets), so they are unaffected.

5. **Nit — the claude-max and optimizer probe error isn't deduplicated.** `manta-claude-max/index.ts:60`,
   `manta-optimizer/index.ts:34`. If the shared file is ever missing, both log one line per boot (~1,700 a day). Use
   the probe's own once-per-message rule (a tiny local `lastError`). Not seen in the real layout.

Also noted, accepted: the fingerprint log's `gen` now stays 1 for the life of the process, so the token audit's
"restart / reload" label (`scripts/audit/tokens/fingerprint-join.mjs:104`) now means restart only. The comment in
`fingerprint.ts` says so; a session's previous request now survives a location boot, which is more accurate.

## Spec check (B3)

| Part | State |
|---|---|
| Step 1 probe: fields, size cap, never throws, no restart needed | Met. Rate of the heap census: met as written, wrong as specced (finding 2) |
| Step 2 claude-max: one recorder, one exit hook, nothing holds `ctx` | Met. MEASURED in real opencode (exit listeners flat); GC test covers `ctx` |
| Step 2 "all three plugins, same rule" | manta: event reader per folder (finding 1 must be fixed; finding 3 is the remaining gap). optimizer: no process-wide registration found (grep for `process.on`, `setInterval`, `globalThis`, listeners) |
| Point 3, stop booting locations to read lists | In B4, as the spec placed it (option c). Confirmed |
| Acceptance: 50 fresh copies → 0 extra exit listeners, one recorder | Met (test + mutation, see below) |

## Did the fix address the cause?
Partly. The cause I inferred (every module copy pinned by its own exit listener, with its setup's context) is real and
fixed: measured +1 listener per boot on main, 0 on the branch. The sandbox also showed a second retainer my spec
underweighted: one event reader per boot on a process-wide stream, never ended while the process lives. The branch's
takeover only helps for folders that boot again, and its loop adds a per-event leak (finding 1). Whether readers
outlive eviction is the open question; finding 3's counter answers it on the live box. RSS in the sandbox grew ~11–12 MB
per boot on both main and branch, but all 15 locations were live (no eviction in a short run), so that number doesn't
say anything about retention. The live check below does.

## Test runs (Freestyle, dev-manta-base)
- Sandbox experiment: `docs/reviews/evidence/b3/` (script, spy plugin, output; review-only, not on @dev's branch), exit 0.
- `scripts/opencode-v2/*.test.mjs`: 770 tests, 770 pass, 0 fail.
- Mutation 1 (claude-max makes a recorder per setup again): the load-safe test goes red (1 fail). Mutation 2 (no takeover): the per-folder reader test goes red (1 fail). @dev's "mutations turn the tests red" holds.
- Typecheck (`tsc` ×3 + eslint): exit 0.
- Not covered by any test: per-event retention of the reader (finding 1) and the census cost (finding 2).

## NEXT — brief for @dev (round 2)
To: @dev. Goal: B3's plugins hold nothing per event and nothing that freezes opencode, and the probe says whether readers pile up.
Read first: this review; `manta/lib/briefing.ts` reader loop; `manta/lib/loadProbe.ts`.
Settled: the per-folder takeover stays; the claude-max singleton stays as built; no change to opencode or its config; no restart.
Build:
1. Reader loop without `Promise.race` against a long-lived promise (finding 1); `stop()` returns the iterator. Retention test as in finding 1, shown red on the current code.
2. Heap census only while the heap is under ~1 GB and at most hourly; later samples only with `MANTA_PLUGIN_PROBE_HEAP=1` (finding 2). Test for the limit.
3. `liveReaders` on every probe line (finding 3), incremented when a reader starts, decremented when it ends, on the process-wide state.
4. Deduplicate the two plugins' probe-import error log (finding 5).
Out of bounds: the weak-reader redesign of finding 3 (next round, only if `liveReaders` climbs past the number of live locations).
Done when: related tests (`scripts/opencode-v2/*.test.mjs`) green, the two new tests seen red first, typecheck green, Freestyle only; report with commit and test output.
On return: send the branch to @tech-lead for owner review.

## After merge — live check (lead)
Within a day of the next opencode location boots (no restart needed), `~/.manta/plugin-loads.jsonl` must show:
`moduleGen` = 1 throughout; `exitListeners` flat; `liveReaders` roughly tracking live locations (≲ 40), not `loadSeq`;
heap census lines only early in the process. Then the slope of `rss` against `loadSeq` must fall from the baseline
5.3 MB/boot to < 1 MB/boot (spec target), and RSS at 24 h must sit well under today's 7.5–8.3 GB. If `liveReaders` keeps rising
with `loadSeq`, the weak-reader round (finding 3) goes ahead.
