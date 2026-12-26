# Owner review: the idle check's time limit, and clear during a resume

VERDICT: SIGN OFF to merge with `handoff-run-1` off. No findings.
COMMIT: `a26ad03a`, compared with main `b6743a2f` (contained in it).
CHECKED: every changed line and every caller of the two changed functions; 580 handoff tests pass, and the 3 new ones fail on main's engine; simulation of the real engine, same seeds on both sides. The full check on the merged commit is the lead's and was not repeated.

| Simulation (random runs) | Main | This head |
|---|---|---|
| Presses left waiting for good, 5% of idle checks never answer: no restart / restart (1500 each) | 3 / 1 | 0 / 0 |
| The same at 20%: left waiting; box maintenance blocked | 7 and 2; 1 and 1 | 0; 0 |
| Automatic, seven settings (5,500 runs: faults, restart, clear, delete) | 0 flagged | 0 flagged, identical counts |
| Press: no fault, lost replies + restart, clear, delete, each of the last two + restart (600 each) | 0, or 1 with the restart | identical (the 1: the simulated server dies mid-request) |
| Busy chat (2,400 presses) | none lost or doubled | identical |
| Box stopped right after the text is saved, then clear (600) | 41 cards left behind, 1 old work continued after the clear | 0 and 0 |
| The same, then delete (600) | 1 late result left held | 0 |

## Seed 67: a simulation artefact
The simulator runs an hour of its own clock in about 25 ms, while the limit was a real timer. Whether it fired before the simulated hour ended depended on the machine: with 1 ms it fired here every time. With a limit deliberately too long (1 s), seed 67 shows as waiting; once that second really passes, the same run settles as a suggestion. With the limit on the simulated clock, at its real 8 s, 0 of 6,000 presses are left waiting. The 4 ms pause was a fair workaround and is no longer needed: `evidence/handoff-smaller-b2/sim.mjs` now does this for every time limit.

## Ending a `ready` handoff that is marked as writing
- **It can't end one that should stay.** Only a press sets the mark. It is removed when the press fails, gives way, becomes a suggestion or starts, so `ready` with the mark means "about to start by itself". Ordinary cards, cards left by a press that gave up, and branch cards don't have it. In the simulation, a press that had become a suggestion before the clear was left alone.
- **It can't lose a held result.** The handoff is ended, what was held goes to the chat in order, and only then does the clear or delete run; if a result can't be delivered yet, the clear or delete is refused. In 1,812 runs stopped at exactly that point (clear and delete, 0% and 20% hanging reads) no accepted result was lost, doubled or left held.
- **A correction to the previous review:** it called delete safe. Main could leave a result held for good when it arrived around the delete (1 of 600). This fix closes that too.

## Side effect, wanted
Every idle check without its own deadline gets the limit, so suggestion cards and a start pressed on a card do too. Hanging automatic cards fall from 158 to 73 of 1500; the rest wait on transcript reads, which stay out of scope. The cost: an idle check slower than 8 s now counts as "couldn't tell", like the active-sessions read beside it. An automatic card then skips that turn; a requested one fails visibly.

## Before switching on
Only the live check from the [previous review](2026-12-26-owner-review-handoff-restart-fixes.md): a press, a press with a server restart during the writing, a press cleared during the writing. Then the capability line. The app work (D2, I2) is separate.
