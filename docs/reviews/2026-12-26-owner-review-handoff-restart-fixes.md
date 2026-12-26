# Owner review: the restart fixes for the one-press handoff

VERDICT: SIGN OFF to merge with `handoff-run-1` off. Not ready to switch on (list below).
COMMIT: `3bff77a7`, compared with main `589fa25c` (which it lacks: one iPhone file; merges cleanly).
CHECKED: every changed line; 577 handoff tests pass; the new tests run on main's engine (the 3 that cover the findings fail there, as they should); duplication gate passes; simulation of the real engine, same seeds on both sides. Dev's full-suite result was not re-run.

| Simulation (random runs) | Main | This head |
|---|---|---|
| Automatic: lost replies + restart (600), 5% of reads never answer (1000), the same + restart (1500), clear (600), delete (600) | 0 flagged | 0 flagged, identical counts |
| Press, no fault (600); lost replies + restart (600); clear (600); delete (600) | 0 | 0 |
| Press + restart + 5% of reads never answer (1500) | 52 flagged, 34 of them a press that reads as running for good (the two findings), some with results held | 19 flagged, none of them a press |
| Press + restart + clear, or delete (600 each) | 1 each | 1 each: the simulated server dies mid-request |
| Busy chat (2,400 presses) | none lost or doubled | identical |

## What was asked
1. **Both findings are fixed.** The limit is re-armed for every handoff that had one, and it now ends a resume that is still at its first read. A late answer changes nothing.
2. **Keeping the written text is right.** One condition. The text is paid for and usable, and the same function already did this for a press waiting again. It also applies to an automatic handoff hit in the instant between text saved and start; no simulated outcome changed.
3. **The 19 don't matter here.** All are automatic suggestion cards (nothing starts by itself) whose own read never answers. Without any press, 158 of 1500 are flagged on this head, on main and on `7b647d6f`, before the one-press work. Effect: that chat refuses Hand off with a visible message until a restart; messages still flow. No real case known. No item.

## Doubt A: real, fix before switching on
After a collision, the idle check has no time limit. Reproduced without a restart too: 3 of 1500 presses at 5% hanging reads, 1 of 1500 with a restart (`evidence/handoff-smaller-b2/stuck.mjs`). OpenCode has to accept a request and never answer it, so rare. Nothing is lost and clear works, but it is worse than reported:
- every later turn end of that chat queues behind the stuck check, so automatic handoffs stop there too;
- the same check, made each minute for a press whose turn end was missed, can block handoff maintenance for the whole box (retries of undelivered background results) until a restart. Reproduced directly, not seen in the random runs.

Only a press reaches either. One time limit fixes both.

## Doubt B: real for clear, fix before switching on
Reproduced on main and on this head: text written, box stops before the start is saved, box comes back, `/clear` before the resume's first read has answered. Clear succeeds, then the resume continues: it creates a new session and sends it the old work. The window shows the fresh chat, so the old work runs unseen. A held result is still delivered. Delete is safe: the deletion itself ends the handoff.

Needs a stop within the instant between two saves and a clear within moments of the restart: very rare, but it does work the user just cancelled. **With `handoff-run-1` off it can't lose or misplace anything:** only a press sets this state and no app sends one (a hand-made API call could).

## Before switching on, complete list
1. The fix below, back to owner review.
2. One live check on a real box, in a throwaway chat, through the box API (`start: true` works with the capability off): a press; a press with a server restart during the writing; a press cleared during the writing. Each ends in one new session with one opening message, or in none after clear; the window shows the right chat.
3. Then the capability line. The app rows (D2, I2) are separate work.

## Brief for @dev
- **Goal:** a stuck idle check can't strand a press, and clear ends a handoff whose text is already written.
- **Start from:** main after this head is merged. Read this note and `src/server/handoff/AGENTS.md`.
- **Build,** in `src/server/handoff/engine.mjs` only:
  1. `quietState`: when the caller gives no signal, read the inbox with `AbortSignal.timeout(...)`, 8 s like the active-sessions read beside it, injectable for tests. A timeout already reads as "unknown", which every caller handles.
  2. `endHandoffs`: also end a `ready` handoff whose `internal.writing` is set (today only one with a run).
- **Tests:** the world's `listInbox` must honour the signal. (a) Collision, idle check never answers: after the limit the next turn end hands off. (b) Press with a missed turn end, check never answers: a later maintenance pass finishes. (c) Text written, restart with the first read pending, clear: cancelled, no session created, held result delivered, a late answer changes nothing.
- **Out of bounds:** time limits on transcript reads, the suggestion cards, any new state, D2/I2/C1, the capability.
- **Done when:** the handoff tests pass, `fuzz.mjs` gives identical counts for automatic handoffs, `stuck.mjs` reports 0 left waiting (give the engine in `sim.mjs` a 1 ms limit: its clock is simulated, the abort is not), one full check at the end.
- **On return:** send the branch to @tech-lead for owner review.

Tried on a throwaway copy (two conditions and one setting): 0 presses left waiting, maintenance finishes, clear ends the handoff, the seven engine test files run pass.
