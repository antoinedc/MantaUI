# Fix design: tracker sort/chase format re-measure, and the sorter's missing "close as done" answer (2026-12-16)
Item #10 (dated follow-up of `docs/reviews/2026-12-08-fix-design-tracker-structured-answer.md`). Read: `origin/main` at `d5fec20c`
(`src/server/tracker/batch.mjs`, `engine.mjs` sortBatch / applySortChoice, `rights.mjs`, `ask.mjs`); manta-server journal
2026-12-12 22:12 → 2026-12-16 ~03:00 (journal retention starts there; the validate retry, #1866, shipped 12-09); a read-only copy of the
request store (`item`, `item_event`); `~/.manta/background-budget.jsonl` (`tracker-triage`). Nothing live was written; no model was called.

**Verdict: do not build the tool-call answer path (option A).** Whole replies that fail the format: **0** in ~4 days. The partial failures that
remain (bad entries inside a good list) are well above 5%, but they come from a gap in the answer FORMAT, not from the model's adherence to it,
and a tool call with the same schema would reject the same answers. Build the format fix below instead.

## Measurement (MEASURED unless marked)
| What | Count | Source |
|---|---|---|
| Sort/chase batches discarded "not JSON" / "not a list" | **0** | journal |
| Batches discarded because the model call failed (transport-error 71, prompt-http 4, timeout 3, cleanup-error 2) | ~80 | journal |
| Sort batches with ≥1 entry that didn't match the format | 70 (113 entries) | journal |
| Chase batches with ≥1 such entry | 8 (8 entries) | journal |
| Sort batches that applied ≥1 choice (sorter events grouped per project within 20 s) | ≥247 | request store |
| Chase batches that applied ≥1 choice | ≥113 | request store |
| Sorter entries applied | ~542; chaser ~246 | request store |
| `tracker-triage` model calls booked (sort + chase + recheck + settle + retries) | 472 | budget ledger |

- Sort: **~22–28% of batches** carry at least one bad entry; **~17% of entries** (113 / ~655) are dropped. Chase: ~7% of batches, ~3% of entries.
- Batch count is a lower bound (a batch that applied nothing leaves no event and has no log line); the ratios are therefore upper-bound-ish,
  but even halved the sort rate is far above the 5% bar.

## Root cause of the bad sort entries
- **The sorter has no way to say "this is finished".** Its answer is one of priority / mergeInto / drop / ask (`batch.mjs` sortEntry,
  `additionalProperties:false`; prompt line "For each item answer ONE of…"; `applySortChoice` in `engine.mjs`). CONFIRMED by reading.
- Handlers that finish work they didn't file can't close the item (`rights.mjs`: filer/duty close only their own items), so they
  `tracker_suggest` "Shipped in vX … Please close as done", and `WHY_NOT["set-state"]` tells them the sorter sets state. The sorter HAS the
  `set-state` right (`rights.mjs` TABLE.sorter), but its answer format can't express it.
- Evidence (HYPOTHESIS, strong): of the 113 bad sort entries, **76 (67%)** are items whose last notes say close / done / shipped / already
  fixed; of the ~496 sorter priority choices that were applied, only **23 (4.6%)** are. The model invents a field (`state`, `close`, …), the
  schema rejects the entry, the item's due marker is cleared, and the item sits: of the 84 distinct items, 55 are still active, 10 open;
  the 19 now done were closed by the landed check (9) or Manta (10), never by the sorter. Items repeat as bad up to 3 times.
- The other 37 bad entries (33%) have no common cause visible from the store; the log line names the items but not the failing rule, so
  they can't be grouped. That is the second gap to close.

## Options
| Option | Fixes the 67%? | Cost / fit | Verdict |
|---|---|---|---|
| A. Tool-call answer (`tracker_answer`) | No: the same schema refuses "close"; at best the model retries with a wrong `drop` (state dropped, not done) or a priority | M + a per-pin probe, ~1.5–2× tokens (unverified estimate) | Reject |
| B. Add a `close` answer to the sort format (`{"item":N, "close":{"reason":"…"}}` → state done with that reason), applied through the same `set` path as `drop`; one prompt clause; log the first schema error per bad entry | Yes, on the existing right and path | S, no new right, no new control | **Choose** |
| C. Let handlers close items they worked on | Removes the suggest step, but widens a rights rule the user set (only the filer, the sorter, the lead or the user closes) | Rights change | Not without the user |

## Build brief for @dev (option B)
- `batch.mjs`: `sortEntry.properties.close = { type:"object", additionalProperties:false, required:["reason"], properties:{ reason:{ type:"string", minLength:1, maxLength:200 } } }`.
  Prompt: the "answer ONE of" line gains "close (the work is finished, e.g. a note says it shipped; with a one-line reason)", next to drop.
- `engine.mjs` `applySortChoice`: `close` joins the one-choice kinds; applied as `set(caller, { item, state:"done", reason }, { expectSeq })`,
  exactly like `drop` (stale/closed handling, `need(caller,"set-state")` via `set`). A Manta bookkeeping hold on the item is cleared the same way a
  drop clears it today (check: if `drop` doesn't clear `held`, closing must not leave a hold on a done item — `lapseHolds` already clears holds on
  closed items; confirm with a test, don't add a second path).
- Measurability: `parseBatchReply` keeps, per bad entry, the FIRST ajv error as `{item, rule}` where rule = `instancePath + " " + keyword`
  (e.g. `/state additionalProperties`, `/ask/reason enum`); `reportBadEntries` prints them. Schema words only, never model text.
- Out of bounds: no tool path, no change to the chaser's format or rights, no change to who may close items (option C), no new user-facing
  control, no prompt rewording beyond the one clause.
- Acceptance: (1) a reply `[{item:N, close:{reason:"shipped in v1"}}]` closes N as done with that reason, actor sorter, one event; (2) close +
  priority in one entry → invalid (one choice per item); (3) a stale item → dropped as stale, like drop; (4) a reply with an unknown field logs
  `#N: /<field> additionalProperties`; (5) existing `batch.test.mjs`, `engine.test.mjs`, `trackerAsk.runner.test.mjs` pass. Targeted tests only;
  full check once at the end on a Freestyle VM (`fs-run.sh mantaui <worktree> 'npm ci && npm run typecheck && npm test'`), per the box rules.
- Corpus gate: replay the 113 bad items' current item views through `buildSortPrompt` is not possible without model calls; instead, after
  merge, the live check below.
- Size: S (~25 lines + tests).

## After merge: live check (lead)
Seven days after the box runs the change, from the journal: bad sort entries per batch < 5% of sort batches, and none whose rule is
`additionalProperties` on a close-like field; items whose notes say "please close as done" are closed by the sorter (`state-set` actor sorter,
state done) within one sort pass. If the residual rules cluster on one schema field, spec that next.

## Decisions for the user
- Assumption (no decision asked): the sorter closing an item as **done** uses a right it already has (`set-state`) and that the refusal text given
  to handlers already promises. If you'd rather keep "done" for you, Manta and the landed check only, say so and the build drops `close`
  (the items would then keep waiting on a person).

## Also seen (filed separately, not part of this fix)
- ~80 sort/chase batches (~18% of all) were lost to failed model calls (mostly transport-error), clustered with the server stalls already tracked.
