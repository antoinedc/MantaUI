# Fleet · honest work item counts — decisions (2026-12-09)

Mockup: `mockup.html` (states: Normal, Paused by the budget, All clear, Loading, Work items unreadable; 1280 / 420; light / dark; notes toggle).
Status: proposal, waiting for the user's approval. Nothing is built.

## Problem
Fleet said "34 in progress" across three projects while nothing ran. "In progress" counts every started, open item: waiting on the
background budget (13), approved and waiting for Manta's merge step (8), and items whose last task ended with no next step (~15).
The user needs to see, per project, whether work is actually moving, and if not, why and until when.

## Decisions
0. **The section is called "Work items"** (was "In the tracker"; "tracker" read as unclear). Same word in the empty line
   ("No open work items"), the Quiet line ("Work items: 3 to do"), the budget line and the unreadable line.
1. **Five states from facts, zeros hidden:** running · waiting · Manta's step (named by the project's own marker, e.g. "ready to ship") ·
   no next step · to do. One exception: "Nothing running" is shown when items are open, because that zero is the fact the old line hid.
   It is NOT shown while background work is paused by the budget: the budget line at the top already says nothing runs.
2. **Line on the row, sentences on open.** The counts line is the summary of a native `<details>`; open, one sentence per state says why,
   until when and who acts. Item numbers only for "no next step", at most four then "and N more" (no list that grows, no list screen).
3. **Budget said once, at the top of the page**, with the existing budget words (`pausedCopy`, level-cap) and the existing
   "Background work settings" link. Rows say only "waiting"; the open sentence says "until 11:00" without repeating why.
4. **"No next step", not "stuck".** "Stuck" is already a Needs you reason ("found it stuck", held for the user). These items aren't held and
   don't ask the user; the sentence says Manta picks a next step and nothing is needed from the user.
   **Decided by the user (2026-12-09):** from now on the tracker's automatic sorting picks a next step for items that end with no
   label, so the sentence holds for new work. Older label-less items (~15) stay as they are; the user accepted that.
5. **Project status follows the facts.** "In progress" (blue pulsing dot) only while a task runs; otherwise "Waiting to start" with the
   sidebar's hollow ring ("waits on a clock"). "Waiting on you" unchanged.
6. Dots reuse SessionDot: run (running), halted (waiting), ok (Manta's step), idle (no next step), default (to do / nothing running),
   att (waiting on you). Words always carry the meaning; colour never alone.

## New concepts
| Concept | Asked / proposal | Build needs |
|---|---|---|
| Per-project split of open items (running / waiting + reason + resume / Manta-only label / no next step / to do) | Asked | `fleetView()` adds these counts per project; waiting reason from the dispatch row (budget refusal + `resumesAt`, or one-at-a-time); Manta-only labels from the setup; "no next step" = active item with no label and no hold |
| Box-level budget line on Fleet | Asked | Reuse `useBackgroundStatus` + `summaryLine`/`pausedCopy`; shown only when paused |
| "Waiting to start" project status | Proposal (follows from 1) | Builder status from running tasks, not from open items |
| "No open work items" | Proposal | Needs "this project has work items" (any item ever filed) |
| Box-level "work items unreadable" line | Proposal | Today the line is just omitted |
| Sorting picks a next step for items that end with no label | Decided by the user | The sorter takes active items with no label and no hold, going forward only |

## Open decisions (for the user)
- Item numbers in "no next step" are plain text (no new action). Clicking through to an item would be a new control: not drawn.

## Web platform
`<details>`/`<summary>` (guide `accordion`, `html`), container queries for the two-column → stacked body (`size-aware-styling`),
reduced motion stops the pulse and chevron turn (`accessibility`).
