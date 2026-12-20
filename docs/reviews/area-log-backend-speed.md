# Area log — backend speed and opencode memory (owner: Tech Lead)

Fix design: `docs/reviews/2026-12-20-fix-design-backend-speed.md` (d3f101b95), briefs B1–B4.

| date | item | cause group | state | note or branch | next step and who |
|---|---|---|---|---|---|
| 2026-12-20 | B3 opencode growth per location boot | plugin retention per location boot | changes requested | `b3-opencode-memory-plugin-load-p` @ 4c1d920ef; review `2026-12-20-owner-review-b3-opencode-memory.md` | @dev round 2 (reader loop leak, census cost, `liveReaders`); then owner review |
| 2026-12-20 | B4 screens from DB (covers B3 option c) | boots from our reads | round 2 merged (#2043) | `b4-faster-screens-conversations` @ 95116fefb → round 2 `6ff09feb` on main (PR #2043); review `2026-12-20-owner-review-b4-faster-screens.md` (parity PASS 47/47, 16 ms vs 1.4 s) | F1 ghost asks of deleted sessions, F2 reconnect trust race, F5 wiring test — all fixed and merged in #2043 (re-checked with reconnect probes, pendingAsks 20/20). Still open: the F4 scope note (box-wide → per-session list changes what Needs you shows; tell the user in the merge note) and the post-deploy live check |

## Cause groups
- **Plugin retention per location boot** (opencode loads each plugin as a fresh module copy per boot; MEASURED in sandbox 2026-12-20):
  - exit listener per copy (claude-max) — fixed on the B3 branch, general (MEASURED flat).
  - event reader per boot on a process-wide stream — partly addressed (per-folder takeover, narrow); the loop adds a per-event leak (round 2); lifetime after eviction unknown → `liveReaders` probe.
- **Boots caused by our reads** — B4 (agent-home lists from the DB; general, parity MEASURED). Open in B4: pending-asks index keeps a deleted session's asks (F1) and can trust a pass begun during a stream gap (F2).
- **Probe cost**: the heap census costs ~1 s per GB of heap (MEASURED); limited to small heaps in round 2.
