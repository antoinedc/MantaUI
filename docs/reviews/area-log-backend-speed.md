# Area log — backend speed and opencode memory (owner: Tech Lead)

Fix design: `docs/reviews/2026-12-20-fix-design-backend-speed.md` (d3f101b95), briefs B1–B4.

| date | item | cause group | state | note or branch | next step and who |
|---|---|---|---|---|---|
| 2026-12-20 | B3 opencode growth per location boot | plugin retention per location boot | changes requested | `b3-opencode-memory-plugin-load-p` @ 4c1d920ef; review `2026-12-20-owner-review-b3-opencode-memory.md` | @dev round 2 (reader loop leak, census cost, `liveReaders`); then owner review |
| 2026-12-20 | B4 screens from DB (covers B3 option c) | boots from our reads | changes requested | `b4-faster-screens-conversations` @ 95116fefb; review `2026-12-20-owner-review-b4-faster-screens.md` (parity PASS 47/47, 16 ms vs 1.4 s) | @dev round 2: F1 ghost asks of deleted sessions, F2 reconnect trust race, F5 wiring test; then owner review |
| 2026-12-20 | B2 spawn counter + spawn helper (+B2c identity 4→3 git runs) | process starts from a 1–2 GB server | changes requested | `b2-spawn-counter-spawn-helper` @ 36563f89f; review `2026-12-20-owner-review-b2-spawn-helper.md` (bench 54 ms → 0.2 ms MEASURED; 72/72 tests) | @dev round 2: F1 children SIGKILLed on server exit (stale index.lock), F2 hung helper never detected, F3 connect-refused → direct, F4 back-pressure, F5 caller labels; then owner review |
| 2026-12-20 | B3 round 2 | plugin retention per location boot | merged | @ 4cd95f21b, signed off (`2026-12-20-owner-review-b3-opencode-memory-round-2.md`), merged #2044 | live check by the daily routine → live verified/unverified |
| 2026-12-20 | B4 round 2 | boots from our reads | merged | merged #2043 (6ff09feb); review `2026-12-20-owner-review-b4-faster-screens.md`; F1 ghost asks of deleted sessions, F2 reconnect trust race, F5 wiring test — all fixed, re-checked with reconnect probes (pendingAsks 20/20); follow-up #182 | open: F4 scope note (box-wide → per-session Needs-you list changes what the screen shows — say so in the merge note) and the post-deploy live check by the daily routine |
| 2026-12-20 | B2 round 2 | process starts from a 1–2 GB server | changes requested | `b2-spawn-counter-spawn-helper` @ f6b4625df; review `2026-12-20-owner-review-b2-spawn-helper-round-2.md` (round-1 F1–F6 closed, MEASURED; real systemd `KillMode=process` restart: no index.lock, helpers coexist) | @dev round 3: F1 a server freeze condemns a healthy helper (blocking), F2 kill grace vs a slow-to-die child; then owner review round 3 |
| 2026-12-20 | B2 round 3 | process starts from a 1–2 GB server | changes requested | `b2-spawn-counter-spawn-helper` @ 23e9b7ddd; review `2026-12-20-owner-review-b2-spawn-helper-round-3.md` (F1 closed MEASURED 6/6; hang, server-dies, connect-race green; 81/81 ×3) | Blocking R3-1: an acknowledged kill now waits for the output pipe, so a timed-out command whose own child keeps the pipe never ends (20 s vs 0.5 s direct; was 2.5 s). Lead/user: revert the F2 wait (recommended) or a 4th round |
| 2026-12-20 | B2 round 4 | process starts from a 1–2 GB server | merged | option 1 taken (F2 wait reverted), merged #2045 (ff3f7b418); F2+R3-1 filed as #188 | live check by the daily routine (helper not live on this box as of 2026-12-21: no `ready` line) |
| 2026-12-21 | #188 killed command reported ended before it exits (F2/R3-1) | process starts from a 1–2 GB server | specced | `2026-12-21-fix-design-spawn-helper-killed-command-end.md`; base probes `evidence/b2/item-188/` (lock never removed through the helper, MEASURED) | lead launches @dev brief; on return @tech-lead owner review |
| 2026-12-22 | Projects can't be opened for minutes after a restart | user reads queued behind background scans | specced | `2026-12-22-fix-design-db-read-lane.md`; probes `evidence/db-read-lane/` (P1, P2 red on 67e716102) | lead launches the @dev brief; on return @tech-lead owner review |
| 2026-12-22 | Freezes ≥2 s (37.6/h) and slow screens, #270, #271 | finished work redone on every event; reads waiting on the wrong start-up signal | specced | `2026-12-22-fix-design-freezes-and-slow-screens.md`; evidence `evidence/freezes-2026-12-22/` (worst event 2.7 s → 0.07 s MEASURED on a prototype) | lead launches @dev B1, then B2 and B3; each branch back to @tech-lead for owner review |
| 2026-12-22 | OpenCode CPU, memory and step delay grow through the day | finished folders stay loaded | specced | `2026-12-22-tech-review-opencode-performance.md` briefs 1 (unload idle folders) and 2 (upgrade to 2.6.7); bench `2026-12-22-engine-bench/` | lead launches brief 1; on return @tech-lead owner review; brief 2 after brief 1's live check |
| 2026-12-22 | manta-server main thread load (0.55 core at 10 in flight, was thought 0.85-0.95) | whole-file reads repeated by every look-up | specced | `2026-12-22-tech-review-server-load.md`, briefs 1 (task file) and 2 (task list for the apps) | @dev brief 1, then owner review; live check: full reads ≤ rewrites + 2 a minute |

## Cause groups
- **Process starts from a 1–2 GB server** (fork copies page tables on the main thread; 56% of sampled freeze time): spawn helper — general (every
  caller, MEASURED 54 → 0.2 ms); counter-driven volume cuts — identity 4 → 3 runs (narrow, by design); tmux polling pending the counter's data.
  Spec correction: "kill the children when the server dies" was wrong for a `KillMode=process` box (MEASURED stale index.lock); round 2 lets them finish (MEASURED).
  Spec correction 2: the hung-helper clock must start when the request is sent, not at the call (MEASURED false condemnation on a server freeze).
  End of a killed call: round 3 (wait for the pipe) overfit, reverted; round 4 (end at the 2 s grace) narrow — reports a dying command ended with a
  signal it never died of, and the abandon escalation then SIGKILLs its cleanup (lock left for good, MEASURED 2026-12-21). #188 specs the general
  fix: report the command's exit separately from its pipes' close, as Node does.
- **Test runner cancellations (not this area's cause, filed):** an awaited never-answering stub with only an unref'd timer → node:test cancels the rest of the file on Node 22 (14–16 tests, main too).
- **Plugin retention per location boot** (opencode loads each plugin as a fresh module copy per boot; MEASURED in sandbox 2026-12-20):
  - exit listener per copy (claude-max) — fixed on the B3 branch, general (MEASURED flat).
  - event reader per boot on a process-wide stream — partly addressed (per-folder takeover, narrow); the loop adds a per-event leak (round 2); lifetime after eviction unknown → `liveReaders` probe.
- **Boots caused by our reads** — B4 (agent-home lists from the DB; general, parity MEASURED). Open in B4: pending-asks index keeps a deleted session's asks (F1) and can trust a pass begun during a stream gap (F2).
- **Probe cost**: the heap census costs ~1 s per GB of heap (MEASURED); limited to small heaps in round 2.
- **User reads queued behind background scans** (1 item): the database workers are one queue for 10 ms reads and 240 s scans (MEASURED: wait = scan length). #2040 and #2043 moved
  user reads onto it; the B4 sign-off checked the query's cost and missed the shared queue. Review rule: when a read moves to a shared worker, check what else can hold that worker.
- **Finished work redone on every event or minute** (4 items: tracking list 57% of freeze time, launch records 6%, usage summary 15%, model matching 8%): B1 and B2, general (cost no longer grows with history).
  Review rule: a loop over history that calls a full view read must build that view once, and a store read must ask for what it uses.
- **Reads waiting on the wrong start-up signal** (#271): Home waits for the knowledge warm-up instead of the project list. B3 covers every registry-only read in `index.mjs`, not Home alone.
- **Finished folders stay loaded** (opencode keeps a folder 60 min; on 2.0.30 every event visits every loaded folder; MEASURED 0 → 110 idle folders = 0.27 → 0.88 core for the same 10 sessions). Brief 1 is general: it unloads by
  use, whatever loaded the folder. Earlier view corrected: the cost per folder is mostly CPU per event, not only memory per load, and our request volume is under 1% of a core.
- **A store parsed again by every look-up** (task file 61-73 parses a minute for 3-6 changes, MEASURED 2026-12-22; progress file once per task per list): the shared copy existed, but the default loader did not use it.
  Review rule: the default loader of a big store is the shared copy; count file opens on the live box (inotify) before and after.
