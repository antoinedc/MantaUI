# Area log — backend speed and opencode memory (owner: Tech Lead)

Fix design: `docs/reviews/2026-12-20-fix-design-backend-speed.md` (d3f101b95), briefs B1–B4.

| date | item | cause group | state | note or branch | next step and who |
|---|---|---|---|---|---|
| 2026-12-20 | B3 opencode growth per location boot | plugin retention per location boot | changes requested | `b3-opencode-memory-plugin-load-p` @ 4c1d920ef; review `2026-12-20-owner-review-b3-opencode-memory.md` | @dev round 2 (reader loop leak, census cost, `liveReaders`); then owner review |
| 2026-12-20 | B4 screens from DB (covers B3 option c) | boots from our reads | built, in review | `b4-faster-screens-conversations` @ 95116fefb | owner review queued |

## Cause groups
- **Plugin retention per location boot** (opencode loads each plugin as a fresh module copy per boot; MEASURED in sandbox 2026-12-20):
  - exit listener per copy (claude-max) — fixed on the B3 branch, general (MEASURED flat).
  - event reader per boot on a process-wide stream — partly addressed (per-folder takeover, narrow); the loop adds a per-event leak (round 2); lifetime after eviction unknown → `liveReaders` probe.
- **Boots caused by our reads** — B4 (agent-home lists from the DB).
- **Probe cost**: the heap census costs ~1 s per GB of heap (MEASURED); limited to small heaps in round 2.
