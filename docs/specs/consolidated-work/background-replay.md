# Background receipts: offline replay and baseline — 2026-12-13

Gate §5 of `2026-12-13-fix-design-background.md`. Reproduce: `node --no-warnings scripts/background/receipt-replay.mjs --read-only --cutoff 1797123706262 --include-recent --out docs/specs/consolidated-work/replay-data` (about 10 s; run on the box that holds the history).

## What was run

* **Extraction** (`scripts/background/receipt-replay.mjs`): read-only SQLite handles (`readOnly` + `PRAGMA query_only`), path from the existing `resolveDbPath()`; prompt origins from `knowledge/state.sqlite` (`prompt_origin`), V2 history by message id and by `(session_id, seq)`, task-result ids from the delegate job store. Rows are copied to memory; both handles are closed before the candidate runs; no write, network, tool or model call; nothing private is written (reports carry ordinals and numbers only, no text, ids or hashes of text).
* **Candidate**: the real `createBackgroundEngine` over an in-memory store, an injected clock and a fake admission (`src/server/background/replay.mjs`). Cancellations are applied at the recorded completion time of the cancelling tool call; each prompt is `accept`ed at its recorded time; a session the box would not classify as led goes through the existing path (`legacy`).
* **Cancellation rule** (verified from history, never from tool text at runtime): a completed `schedule_cancel` call whose input id equals the source reference of an EARLIER schedule prompt of the same session, made inside that prompt's turn, with the affirmative result `Cancelled scheduled task <id>.`, finished before the later prompt's recorded time.
* **Credit rule** (strict): an event the candidate skipped is credited only if its text is byte-identical to the cancelling turn's, its span is complete, priced and ended at `idle`/user input (not a synthetic), and the span did nothing but list or cancel schedules (a shell command, a handoff or creating a schedule may be follow-up work the skipped input owed). Everything else that changed is listed below with the reason it is not credited; its recorded cost stays in the "after" total.

## Result (pinned corpus: epoch ms ≤ 1797123706262)

| origin | events | delivered | lead prompts before → after | recorded cost before → after (credited only) | changed | credited |
|---|---|---|---|---|---|---|
| schedule | 196 | 196 | 196 → 184 | 176.2817596 → 174.5377032 | 12 | 8 |
| tracker | 38 | 23 (15 not found in history) | 23 → 23 | 33.7247522 → 33.7247522 | 0 | 0 |
| job (task results) | 53 | 53 | 53 → 53 | 38.4852601 → 38.4852601 | 0 | 0 |
| plugin | 5 | 5 | 5 → 5 | 0.6858402 → 0.6858402 | 0 | 0 |
| peer | 2 | 2 | 2 → 2 | 1.1645073 → 1.1645073 | 0 | 0 |
| webhook, routine | 0 | — | — | — | — | — |
| **all** | 294 | 279 | **279 → 267** | **250.3421194 → 248.5980630** | 12 | 8 |

* **Gate "strictly lower recorded replay cost and fewer lead turns": PASS** — −1.7440564 (0.70 %) cost, −12 turns, on the credited basis. The unfiltered figure for the same 12 events is −3.367463 (1.91 % of the schedule total; 176.2817596 → 172.9142966), equal to the design's number; the 4 events not credited are explained below. These are stored assistant costs (not invoices) and savings on one corpus, not a claim about all chats. Routing model tokens are 0 for every event (there is no routing model), so the old "≥ 5× per avoided event" test is met by construction: each credited event saves 0.10–0.36 at a routing cost of 0.
* **Gate "every accepted input accounted for": PASS** — 283 inputs processed over both windows: 270 became receipts (final states 258 posted, 12 cancelled, 0 waiting or sending, 0 duplicate admitted ids) and 13, in a subagent's session, went through the existing path. The 15 tracker prompts and 38 task-result ids that are not in the history DB under their recorded id are shown as **missing**, not as savings or losses.
* **Latest slice** (after the cutoff, 4 events at the last run: 2 schedule, 1 tracker, 1 task result; the window grows as the box runs): nothing changes (flat), as it should — no cancellation preceded any of them.
* **Ordinary repeats still run**: 184 of 196 schedule prompts are delivered unchanged; identical ordinary polls are not counted as savings (history already coalesced them, and folding only joins unclaimed waiting ticks).

## Every changed outcome (anonymized; session numbers are per-replay ordinals)

All 12 are schedule prompts whose schedule had been cancelled by an earlier turn of the same session, 8–2001 s before. Each is `schedule-cancelled` in the candidate.

| event | session | cancelled before it (s) | recorded cost | span's tools | credited? |
|---|---|---|---|---|---|
| e0094 | s02 | 13 | 0.2757984 | schedule_list, schedule_cancel | no — span ends at a synthetic (a task result), attribution ambiguous |
| e0108 | s02 | 13 | 0.4576856 | schedule_list, shell, schedule_create | no — it ran a command and created a schedule (possible follow-up work) |
| e0111 | s02 | 170 | 0.3252328 | schedule_list, schedule_cancel | yes |
| e0146 | s02 | 14 | 0.3552434 | schedule_list, schedule_cancel | yes |
| e0220 | s14 | 41 | 0.6152952 | agent_handoff, handoff, schedule_list, schedule_cancel | no — attempted handoffs (follow-up work) |
| e0221 | s18 | 77 | 0.1413738 | schedule_list | yes |
| e0228 | s07 | 8 | 0.1642058 | schedule_list | yes |
| e0265 | s21 | 12 | 0.2746274 | agent_handoff, schedule_list, schedule_cancel | no — attempted handoff, and the span ends at a synthetic |
| e0266 | s18 | 2001 | 0.2056994 | schedule_cancel, schedule_list | yes |
| e0269 | s21 | 431 | 0.2345078 | schedule_list, schedule_cancel | yes |
| e0274 | s18 | 336 | 0.2171586 | schedule_cancel, schedule_list | yes |
| e0281 | s21 | 14 | 0.1006348 | schedule_list | yes |

Downstream actions: the 8 credited spans only listed or re-cancelled schedules (no decision, handoff or message), which is what the skipped input would have done again. The 4 not credited are exactly the ones where the skipped input might have owed work (a handoff, a shell run, a new schedule) or whose attribution is ambiguous; the candidate still skips them (cancelled schedules do not fire), they are simply not counted as savings. The replay cannot say whether a person would have wanted that follow-up; that is the owner's reading, and it is why they are listed in full. Per-event before/after (cost, tokens input/output/reasoning/cache read/write, model, steps, end, tools, retries 0, extra turns 0) for all 298 events is in `replay-data/background-replay.events.csv`; totals and coverage in `replay-data/background-replay.report.json`.

The 8 credited examples (≥ 5 real examples required): e0111, e0146, e0221, e0228, e0266, e0269, e0274, e0281. Together 8 409 322 cache-read, 6 956 cache-write, 58 input and 1 359 output tokens on one model (claude-opus-5-5), no reasoning tokens.

## The old five (phase 4a hidden worker, `phase-4a-replay.txt` on the closed branch)

Five price-gated examples were run with a hidden model; none reached 5× (webhook 3.4×, peer 4.7×, schedule 1.0×, plugin 1.3×, schedule 0.7× cheaper than the chat turn). Replaced explicitly: nothing here claims 5× across actionable work. Every one of those kinds (webhook, peer, plugin, an ordinary schedule) is delivered to the existing lead turn here, unchanged, at its recorded cost.

## Coverage, unsupported and unverified

* **Led status is not reconstructible from history.** Heuristic used: a session with no parent and not inside another agent's own folder is "plausibly led" (285 events); 13 events in a subagent's session are treated as not led and pass through the existing path. Live classification (`agents.classifySession`) was not replayed; if the lead did not lead one of the 8 credited sessions at the time, that credit would not apply.
* **Peer and webhook strata**: 2 peer events (unchanged); 0 webhook and 0 moved-routine events exist in this history, so there is no replay evidence for them (zero strata are not extrapolated); they are covered by the fault tests and the sandbox run instead.
* **Tracker**: 38 prompts, 15 not found in the history DB (missing, not counted). **Task results**: 92 jobs in the store, 54 with a completion message found in history (unchanged), 38 not found.
* **Cache sensitivity (unverified)**: the credited spans were almost all cache reads (8.4 M read vs 7 k written). Skipping a check that was the only thing keeping a conversation's prompt cache warm can make the next turn re-write the prefix (list price 1.25× against 0.1× for a read, i.e. one cold start is worth about a dozen warm checks), so a single skipped check can be fully offset in the worst case. This could not be measured from history (the next-turn gap and cache state depend on what the person does next) and is not credited either way.
* **Not replayed on purpose**: side effects of any skipped or delivered turn; the plugin/tracker/job "owed" bookkeeping (covered by tests); folding of waiting ticks (the stored history only contains what was already sent, so folding changes no recorded cost here).
* The extraction is bounded by `--budget-ms` (default 8 min); this run finished in about 10 s and was not partial.
