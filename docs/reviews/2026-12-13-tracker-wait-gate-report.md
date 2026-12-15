# Corpus gate: labelled tracker work never picked up (counts only)

Run 13 Dec 2026 on COPIES of the live request store, `background-budget.jsonl` and `delegate-jobs.json` (`node scripts/tracker-wait-gate.mjs`; read-only, nothing launched, no titles or text printed). Design: `docs/reviews/2026-12-13-fix-design-tracker-labelled-work-never-picked-up.md` (branch `why-labelled-tracker-work-in-eth`).

## 1. Budget replay: the log's refusals for the tracker's work types, through the real gate (counts are refusals)

The log does not tell a tracker launch from a real Architect trial (both were `agent-trial`), so the "before" side over-counts the tracker's own.

| Before (old work type) | After (`tracker-task` / `tracker-triage`) |
|---|---|
| refused for `level-cap`: 10,552 | admitted 10,463; still refused 89 (64 `window-busy`, 25 `projected-high`: the plan's own busy rules, which `level-cap` used to hide) |
| refused for `exhausted`: 10,029 (codex 100 %, 11 Dec 12:00 → 12 Dec 04:22 included) | still refused 10,029 |
| refused for `window-busy` / `projected-high`: 51 | still refused 51 |

The replay builds each window from the record's own numbers (pct, projection, bg share, cap), so a few rows it cannot rebuild exactly (892 refusals) read as admitted both before and after.

## 2. Queued launches on a copy of the store (13 Dec), gate state = the log's latest windows

Queued launches per project: ethernal 6, envie 27, mantaui 11, ronda 7, leasebot 5 (56).

| Window | Would start under the old work type | Would start under the new |
|---|---|---|
| `claude:weekly` (background share 62.09 % of a 5 % cap) | 0 | 55 (envie 27, ethernal 6, mantaui 11, ronda 6, leasebot 5) |
| `codex:session` (a 7-day window; share 5.35 % of a 5 % cap) | 0 | 55 (same split) |

The one ronda row left did not launch for a reason other than the budget (the stub gate admits it); I did not look into which (the one-at-a-time rule of its item is the likely one). Independent case (envie, mantaui, ronda, leasebot): none stays waiting for `level-cap`.

## 3. Silent deaths on a copy, one pass of the new engine

Ended failed, label still open, nothing running: ethernal 6, envie 23, ronda 6, leasebot 3, mantaui 8 (46; the copy is newer than the first run). Judged by what the history proves (re-run after owner review of #1912):

| History | Rows | After one pass |
|---|---|---|
| verified: the task's record shows it did nothing (0 tokens, no result, or a cut-off end reason) | 14 | retried (waiting again with a 15-minute delay): ethernal 3, envie 5, ronda 2, leasebot 1, mantaui 3 |
| unknown: the task's record is gone (kept a week) | 32 | NOT launched again; one note to Manta each (ethernal 3, envie 18, ronda 4, leasebot 2, mantaui 5); items unchanged |
| worked or ended another way | 0 | left as they were |

Before the fix all 46 were retried: the 32 with no record were judged "quick" from their events (under two minutes), which a task that used tokens and returned a result can also be. None is put to the user yet (that happens only after three retries).
