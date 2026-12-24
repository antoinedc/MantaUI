# Idle event-loop block on the real store (#294 fix round, round-2 evidence)

Run: `pass-block.mjs` (from the owner-review branch) against a copy of the LIVE request store
(~/.manta/requests/state.sqlite, 2026-12-24), on the fix branch 9658af34.

Reading: for each chat, one "first" catch-up pass then three "idle" passes; "longest block" is the
longest single event-loop stall during the pass.

Result:
- **Idle passes: longest block 4–14 ms on every chat except one 78 ms outlier** (130-request chat,
  one of three idle passes). Steady-state idle is well under the 50 ms target.
- **First catch-up pass: ~0.9–1.4 s blocks** on the big chats. This is the one-time backlog drain,
  not steady idle. Per the dev report, the scripted model answers instantly, so nothing yields
  between answers; a real model call lets other work run between answers (the fix's "pause between
  answers" mechanism). Not reproduced with a real model here (no live model in the harness).

Raw output below.

```
```
