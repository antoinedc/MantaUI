# Background receipts: offline replay and gate — 2026-12-13 (fix round, replaces the first replay)

Gate §5 of `2026-12-13-fix-design-background.md`. Reproduce (about 30–90 s, on the box that holds the history):

```
node --no-warnings scripts/background/receipt-replay.mjs --read-only --cutoff 1797123706262 --include-recent \
  --out docs/specs/consolidated-work/replay-data
```

The script exits 0 only when **every** gate check below passes (1 otherwise, the report is still written). The checks live in `evaluateGate`
(`src/server/background/replay.mjs`); none of them is a threshold the replay can tune.

## Why the first replay was not proof, and what replaced it

The first replay credited 8 of 12 changed rows (1.744 of cost, 279 → 267 turns) on a **heuristic**: "plausibly led", a simulated generation
(`createdAt: 1`), claim timing assumed immediate, retries fixed at zero, and a PASS that looked only at totals. The owner review (finding 1)
was right: none of that was reconstructed from the records.

| What | First replay | Now |
|---|---|---|
| Who led the chat | heuristic ("no parent, not in an agent's folder") | the rules of `agents.classify` applied to the records of that moment: session row, internal marker + routine run (ended before the event?), job record (live at the event?), agents folder, lead folder created before the event. A fact that is pruned is `unknown`: the input passes through the existing path and earns nothing. |
| Schedule generation | simulated | the `schedule_create` call that made the job (its cron, creation time, conversation); the firings that explain each delivery are the cron minutes after the previous delivery up to this one |
| Claim / cancel timing | every input drained at once | the **real engine** is fed the firings, the conversation's recorded busy intervals (inputs up to their idle marker, minus turns the candidate itself skips) and the cancellation at the instant its tool call completed. The poll instant inside a due minute (0 / 30 s) and the idle boundary (0 / −2 s) are varied: a skip counts only if the engine cancels it in all four variants. A cancellation made by a turn the candidate does not run never happens. |
| Cancellation target | tool text matched | completed + affirmative call, inside an earlier turn of the same job in the same conversation; every `schedule_cancel` in a credited span must also name **that** job |
| Retries / extra admissions | hard-coded 0 | measured under six injected faults, extra admissions charged at the recorded price of the turn they would duplicate (below) |
| Next-turn cache | unverified | exact from recorded times and token counts, priced with the per-token rates fitted from this history's own costs |
| Owed work | kept the price but dropped the turn | a skip that cannot be vouched for keeps **both** its price and its lead turn, and is traced (below) |
| Gate | totals only | all §5 conditions incl. five individually proven examples, the latest window and recovery |

## Result (pinned corpus: epoch ms ≤ 1797123706262)

**GATE: PASS — on a thin margin.** Proven, net of every charge: **0.8048 of 250.3421 (0.32 %)**, 6 lead turns of 279. The first replay's
1.744 / 12 turns is gone: 5 of its 8 credits did not survive reconstruction.

| origin | events | delivered | cost before → after | lead turns before → after | changed | credited |
|---|---|---|---|---|---|---|
| schedule | 196 | 196 | 176.2817596 → 175.4769368 | 196 → 190 | 11 | 6 (5 examples) |
| tracker | 38 | 23 (15 **N/A**: not in history) | 33.7247522 → 33.7247522 | 23 → 23 | 0 | 0 |
| job (task results) | 53 | 53 | 38.4852601 → 38.4852601 | 53 → 53 | 0 | 0 |
| plugin | 5 | 5 | 0.6858402 → 0.6858402 | 5 → 5 | 0 | 0 |
| peer | 2 | 2 | 1.1645073 → 1.1645073 | 2 → 2 | 0 | 0 |
| webhook, routine | 0 | — | **no history: no evidence, not extrapolated** | | | |
| **all** | 294 | 279 | **250.3421194 → 249.5372966** | **279 → 273** | 11 | 6 |

Worst-scenario recovery charge added to the "after" total: 0 (no extra model admission in any scenario). Routing model tokens: 0 (there is no routing model).

* **Latest window** (after the cutoff, grows as the box runs): 7 events (5 schedule, 1 task result, 1 tracker; one more arrived while this round ran), cost 13.5747818 → 13.5747818, turns 7 → 7. Flat, as it should be: nothing in it follows a cancellation. Complete, not partial.
* **Not available** (kept apart, never counted as saving or loss): 15 tracker prompts and 39 task results whose message is not in the history DB under the recorded id (the design counted 38; one more job has finished since; 35 of the 39 finished at or before the cutoff).
* **Conversation led status** over all 300 events: 205 ordinary chats, 71 in an internal session whose routine run had ended before the event (led, per `classify`), 6 ended task sessions; 12 `unknown` (the event is older than the lead's folder) and 6 `unknown` (a child session whose job record was pruned) go through the existing path.
* **Ordinary repeats still run**: 189 schedule firings are delivered unchanged. Identical ordinary polls are not savings.

### The five examples (and the sixth credit)

Each is a real input whose schedule had been cancelled by an earlier turn of the same job, reconstructed as above. "Margin" is how long before the
chat went idle (when the receipt would have been claimed) the cancellation committed; "—" means the job fired again *after* the cancellation, which
the durable cancellation prevents. `Re-cancel`: the span itself cancelled the same id again and was told "Cancelled", i.e. the job still existed
after the first cancellation (the failure being fixed).

| row | recorded cost | cancelled before the firing | margin | re-cancel | span did | credited net |
|---|---|---|---|---|---|---|
| e0094 | 0.2757984 | 13 s | 10 s | yes | list + cancel same job; ends at a synthetic created 199 ms **after** the last step finished | 0.2757984 |
| e0221 | 0.1413738 | 78 s | 10 s | no | list | 0.1413738 |
| e0228 | 0.1642058 | 8 s | 4 s | no | list | 0.1642058 |
| e0266 | 0.2056994 | 2004 s | — (both firings after the cancel) | yes | cancel + list | 0.2056994 |
| e0274 | 0.2171586 | 336 s | 11 s | yes | cancel + list | 0.2171586 |
| e0281 (not an example) | 0.1006348 | 14 s | 10 s | no | list | **−0.1994**: skipping it cools the cache; the next step re-writes 0.3000 |

Each example: tokens (cache read ≈ 0.67–1.3 M, cache write ≤ 1.7 k, input ≤ 8, output ≤ 140), one model (claude-opus-5-5), 2–3 steps, a user-visible text of ≤ 180 characters
(the stale "an old copy fired, nothing to do" message). Saving ≥ 5× its charges (routing 0, recovery 0, cache 0).

## Every changed outcome

All 11 are schedule inputs the engine cancels in all four variants. e0146, which the first replay credited, is **not** among them any more: its firing found the chat
idle and would have been claimed before the cancellation committed (an accepted claim is never recalled).

| row | recorded cost | verdict | why |
|---|---|---|---|
| e0094, e0221, e0228, e0266, e0274 | see above | credited, example | all proofs |
| e0281 | 0.1006348 | credited, net loss | all proofs; cache re-write 0.3000 outweighs it |
| e0108 | 0.4576856 | **not credited, price + turn kept** | owed work, unproven (below) |
| e0111 | 0.3252328 | not credited | its schedule was created inside e0108's skipped span: in the candidate world it never exists |
| e0220 | 0.6152952 | not credited, price + turn kept | owed work: moves to a replacement turn (below); also a 635-character message to the person |
| e0265 | 0.2746274 | not credited, price + turn kept | owed work: moves to a replacement turn (below) |
| e0269 | 0.2345078 | not credited, price + turn kept | the span also cancelled another schedule (that one keeps firing in the candidate): unproven |

### Owed actions traced (rows 94, 108, 220, 265)

Nothing but counts leaves the tracer. "Replacement" = a schedule the cancelling turn created for the same work.

* **e0094** (synthetic boundary): list ×1, cancel of the *same* job ×1 (answered "Cancelled": the job still existed). No handoff, command or new schedule; the cancelling turn had already created the successor. The turn that follows is a synthetic task result created 199 ms after this span's last step completed (no step of the span can answer it), and no idle marker sits between because queued inputs start back to back. Inert → **credited**, with the synthetic's own turn unchanged (it follows 39 s after the cancelling turn's idle, no cache effect).
* **e0108** (shell / new schedule): list ×1, shell ×1 (cannot be shown read-only), schedule_create ×1 that **duplicates** one of the cancelling turn's two replacements (same cron and label); the span's own message says its replacement "had disappeared, so I recreated it". The candidate serialises schedule writes, but this replay cannot show that the replacement would not have vanished → unproven, **price and lead turn kept**; e0111 (the schedule it created) is excluded with it.
* **e0220** (handoffs): 2 handoffs started (both reviews are named in the replacement schedule the cancelling turn created, so the work runs there, one firing later), 1 conversation handoff, 1 cancel of a *different* schedule (the replacement itself). Work moves to the replacement turn → price and lead turn kept; not a saving.
* **e0265** (handoffs, overlaps): 2 handoffs started (both in the replacement), cancel of the same job and of another schedule (the replacement). Same: moves to the replacement; kept. The overlap: skipping it drops its cancel of the replacement, so that schedule stays alive in the candidate and fires again (e0270 is one such firing, delivered in both worlds; any later firings are not modelled and could only add cost). e0269, in the same conversation, is the same job's later firing and is excluded for its own cancel of another schedule.

A skip we cannot vouch for is **charged as if its turn still ran** (its recorded price and its lead turn): the work it did is paid for and no cache change is assumed for it. The product still skips these inputs (the receipt is cancelled); what the replay refuses is to book a saving it cannot prove, and it says here what the skipped turn did. Whether a person would have wanted e0108's duplicate schedule recreated, or e0220's handoffs a firing earlier, is the owner's reading.

## Recovery: retries and extra model admissions, measured apart

The same timeline is replayed under six injected faults at the admission boundary (a delivery then runs when the candidate manages it, not when history says). An **extra model admission** is a
send of an id that had already landed; it is charged at the recorded price of the turn it would duplicate, and an unpriced one fails the gate.

| scenario | accepted | sends | distinct ids | retries | extra admissions | charge | dangling | failed (visible) | restarts |
|---|---|---|---|---|---|---|---|---|---|
| refusal (every 3rd first send refused 400, every 5th network error) | 314 | 413 | 284 | 129 | 0 | 0 | 0 | 0 | 0 |
| lost response (message lands, the answer is lost) | 314 | 294 | 294 | 0 | 0 | 0 | 0 | 0 | 0 |
| swallowed send (success claimed, nothing landed) | 314 | 377 | 285 | 92 | 0 | 0 | 0 | 0 | 0 |
| concurrent intake (every input accepted twice at once, two drainers per chain) | 314 | 302 | 302 | 0 | 0 | 0 | 0 | 0 | 0 |
| restart (engine rebuilt over the same store every 11 steps) | 314 | 302 | 302 | 0 | 0 | 0 | 0 | 0 | 70 |
| crash (lost response **and** the process dies after every step) | 314 | 294 | 294 | 0 | 0 | 0 | 0 | 0 | 814 |

Retries re-send under the same id once the id is definitely absent; a lost response is found by id, not re-sent. In every scenario `posted + folded + cancelled + failed = accepted` and nothing
is left waiting or sending. The longest a receipt waited to settle (including the chat's own busy time) was about 55 minutes, below the one-hour failure line.

## Cache (next-turn effect), bounded

Exact from the recorded gaps: a skipped turn that was the only activity keeping the prompt cache warm makes the next step re-write its prefix (price of a write instead of a read, fitted per model from this
history's own recorded costs: claude-opus-5-5 input 4.0, output 20.0, cache read 0.2, cache write 5.0 per million; fit error 1e-7). At a **5-minute TTL** (the shorter one, assumed): one cold step among the six proven skips, charge **0.3000**
(e0281). At a **1-hour TTL**: none. A model whose price cannot be fitted blocks the credit (the gpt models are unpriced in this history; none of the proven skips is on one).

## Assumptions, and what is not verified

* A firing is in the minute of the delivery it caused or earlier; the cron minutes are the ones of the `schedule_create` call. A delivery that no cron minute explains, or whose create call is not in the history, passes through unchanged.
* The chat's busy intervals are the recorded ones (inputs to their idle marker). If the real busy flag cleared earlier than the recorded idle marker, a waiting receipt would be claimed earlier: the −2 s variant covers that (the thinnest margin is 4 s, e0228).
* The stale firings after a cancellation (e0266, e0274's second, e0111) are skipped because the candidate's cancellation is durable; history cannot show that independently (the cancellations in history returned "Cancelled" and the job fired again). That is the fix under test; it is covered by the engine's fault tests and the sandbox run, not by this replay.
* The lead's folder birth (2026-11-23) stands for "the lead existed"; 12 older events are `unknown`.
* Cache TTL assumed 5 minutes; the box's configured TTL was not read (a longer one only helps).
* No side effects were replayed. Skipped turns' *messages to the person* are skipped too (all credited ones say only "an old copy fired, nothing to do").
* Zero-history strata (webhook, routine) have no evidence here; they are covered by the fault tests and the sandbox run only.

## The old five (phase 4a, hidden worker)

Five price-gated examples from the closed phase-4a replay (a webhook 3.4×, a peer 4.7×, a schedule 1.0×, a plugin 1.3×, a schedule 0.7× cheaper than the chat turn) were printed without ids, so they **cannot be matched** to a row of this history. They are replaced explicitly, not repeated: nothing here claims 5× across actionable work. Every one of those kinds is delivered to the lead unchanged (webhook 0, peer 2, plugin 5, schedule 189 in this history); none is skipped or credited. The 5× test is applied per credited example to its charges (routing 0 + recovery 0 + cache re-write) and each of the five passes.

## Files

* `replay-data/background-replay.events.csv` — one anonymized row per event, **linked**: receipt ordinals (`r…`), leader receipt, states and reasons, proofs' outcome (credited / example / why not), owed verdict, cost, tokens, tools, retries and extra turns (0 in the base run).
* `replay-data/background-replay.recovery.csv` — the six scenarios.
* `replay-data/background-replay.report.json` — coverage, strata, windows, the examples with their proofs, every changed row with its trace, recovery, cache, rates, assumptions, gate.
* Nothing in them contains text, ids, hashes of text or timestamps (a test pins that).
