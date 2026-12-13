# Background receipts: offline replay and gate — 2026-12-13 (fix round 2: accounting reconciled; gate FAIL)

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

## Round 2 (accounting, owner review finding 1): the saving is not proven, and the candidate costs MORE

The previous result (−0.8048 of 250.3421, 279 → 273 turns) counted **historical rows** as the "after": every delivery the candidate does not skip stayed exactly one turn,
however many receipts the candidate would post for it. Re-counting the **posted receipts** of the same run shows 19 schedule deliveries that the candidate posts 58 times
(row 290 alone posts five separate messages). That was an accounting omission, not an invented timeline: the cron firings are the ones the job's own `schedule_create`
call explains, and history coalesced them into ONE message each (`promptDelivery` replaces a waiting item with the same `coalesceKey`), while the candidate folds a new
firing only into the **newest** waiting leader of the chat (`store.insert`), so with another instruction in between each firing is a turn of its own.

**GATE: FAIL.** Reproduce with the command above (exit status 1). Seven checks fail; nothing was relaxed.

| | before (history) | after (candidate, charged) |
|---|---|---|
| pinned cost | 250.3421194 | **289.2560292** (+38.9139) |
| pinned lead turns | 279 | **365** (+86) |
| latest window (8 events) | 15.7364312, 8 turns | 17.3865200, **44** turns |

What moved: credited saving −1.1049 (6 skipped turns) + cache re-write 0.3000 + **41 extra admissions +38.8937** + **51 replacement firings +0.8250** (below).
The earlier optimistic figure is what the ledger reproduces only if every delivery is exactly one turn: it is kept below as an unproven upper bound for the saving, not a result.

### How a turn is counted now (`admissionLedger`, `replacementEffects` in `replay.mjs`)

The ledger is built from the receipts of each run, **not** from historical row totals:

* every **posted leader** is one model turn, and each is attributed to the historical delivery whose firing produced it; history admitted exactly one turn per delivery, so
  a delivery with k posted leaders has k − 1 **extra admissions**, charged at that delivery's own recorded cost (the same rule as the recovery charge);
* a **folded** member rides on its leader's message and is no turn (every folded member must point at a posted leader, else the ledger is unresolved);
* a **retry** re-sends the same message id and is no turn (the ledger counts distinct landed ids, not sends: refusal 416 sends = 286 ids = 282 posted leaders + 4 ids that were
  refused and then cancelled before they landed; swallowed send 380 sends = 287 ids, 3 of them never landed; neither adds a turn);
* the worst of the **ten runs** (four timing variants, six injected faults) decides per delivery: the totals use the largest k of any run (41 extras / 38.8937 against 39 / 36.8052
  in the base run: the base run alone reproduces the review's 58 posts, 39 extras and 36.8052 exactly);
* anything not resolved (an input never accepted, refused at intake, left waiting, a fold under a leader that was not posted, one message id posted twice, an extra with no
  recorded price) is listed in `admissions.unresolved` and fails the gate. **0 are unresolved in this corpus.**

Each extra post is classified from the receipt, not guessed: **coalesced by the old path** = the firing came in while the chat was recorded busy, which is exactly what history
merged into one waiting item; **unexplained** = the chat was idle at that cron minute and history shows no delivery for it (a missed poll, or the old path believing the chat busy).
Both are charged: the replay cannot show that either would not happen again, and "fail closed" means charge or fail.

### Reconciliation of the 19 multi-post rows (and the two rows a worse run adds)

Posts = separately posted receipts. "Explained" splits each row's posts into: the one historical delivery, firings the old path coalesced into it that the candidate now sends
as turns of their own, firings nothing explains, folds, retries. Charged = extra admissions × that delivery's recorded cost.

| row | window | firings the cron explains | posts (base run) | worst run | folded | explained: historical delivery | coalesced by the old path, now separate turns | unexplained (chat idle, no delivery in history) | retries | extra admissions | recorded cost of the turn | charged |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| e0057 | pinned | 2 | 2 | 2 | 0 | 1 | 0 | 1 | 0 | 1 | 1.1052 | 1.1052 |
| e0089 | pinned | 3 | 3 | 3 | 0 | 1 | 1 | 1 | 0 | 2 | 0.0988 | 0.1976 |
| e0090 | pinned | 2 | 2 | 2 | 0 | 1 | 1 | 0 | 0 | 1 | 0.3570 | 0.3570 |
| e0091 | pinned | 2 | 2 | 2 | 0 | 1 | 1 | 0 | 0 | 1 | 0.3687 | 0.3687 |
| e0108 | pinned | 2 | 0 | 2 | 0 | 1 | 1 | 0 | 0 | 1 | 0.4577 | 0.4577 |
| e0229 | pinned | 3 | 3 | 3 | 0 | 1 | 1 | 1 | 0 | 2 | 2.3363 | 4.6726 |
| e0231 | pinned | 3 | 3 | 3 | 0 | 1 | 1 | 1 | 0 | 2 | 2.0700 | 4.1400 |
| e0234 | pinned | 3 | 3 | 3 | 0 | 1 | 2 | 0 | 0 | 2 | 0.4977 | 0.9955 |
| e0235 | pinned | 3 | 3 | 3 | 0 | 1 | 2 | 0 | 0 | 2 | 0.3597 | 0.7193 |
| e0236 | pinned | 3 | 3 | 3 | 0 | 1 | 2 | 0 | 0 | 2 | 0.6475 | 1.2949 |
| e0237 | pinned | 4 | 4 | 4 | 0 | 1 | 3 | 0 | 0 | 3 | 0.1745 | 0.5235 |
| e0246 | pinned | 2 | 1 | 2 | 1 | 1 | 0 | 1 | 0 | 1 | 1.6308 | 1.6308 |
| e0262 | pinned | 2 | 2 | 2 | 0 | 1 | 1 | 0 | 0 | 1 | 2.5556 | 2.5556 |
| e0267 | pinned | 2 | 2 | 2 | 0 | 1 | 1 | 0 | 0 | 1 | 2.9107 | 2.9107 |
| e0273 | pinned | 4 | 4 | 4 | 0 | 1 | 3 | 0 | 0 | 3 | 0.4703 | 1.4110 |
| e0284 | pinned | 2 | 2 | 2 | 0 | 1 | 0 | 1 | 0 | 1 | 0.2332 | 0.2332 |
| e0288 | pinned | 4 | 4 | 4 | 0 | 1 | 3 | 0 | 0 | 3 | 0.4918 | 1.4754 |
| e0289 | pinned | 3 | 3 | 3 | 0 | 1 | 2 | 0 | 0 | 2 | 3.1482 | 6.2963 |
| e0290 | pinned | 5 | 5 | 5 | 0 | 1 | 4 | 0 | 0 | 4 | 1.1290 | 4.5158 |
| e0291 | pinned | 5 | 5 | 5 | 0 | 1 | 4 | 0 | 0 | 4 | 0.5080 | 2.0322 |
| e0293 | pinned | 3 | 3 | 3 | 0 | 1 | 2 | 0 | 0 | 2 | 0.5003 | 1.0006 |
| **21 rows** | | | 59 | 62 | 1 | 21 | 35 | 6 | 0 | 41 | | **38.8937** |

* The 19 rows with more than one post in the **base** run hold exactly 58 posts (39 of them extra). e0108 is cancelled in the base run (its two receipts are skipped as the proven
  schedule-cancelled case) but two other runs post both, so its extra is charged; e0246 has one leader plus one fold in the base run and two leaders in a variant.
* Of 41 extras, **35 (31.4194) are firings the old path coalesced** and **6 (7.4743) are unexplained idle firings**. Even if the candidate coalesced like the old path and only the
  six unexplained ones were charged, the net would be 1.1049 − 0.3000 − 7.4743 = **−6.67**, still not a saving.
* None of the 41 is a retry: retries are measured apart and add no turn in any scenario.

### Replacement firings after skipped cancellations

A turn the candidate skips never makes its tool calls. When one of them cancelled **another** schedule, that schedule stays live in the candidate and keeps firing: turns history
never had (history cancelled it). For every skipped turn (union over the four variants), each affirmative `schedule_cancel` in its span is bounded from the records only:

| row | schedule | bound | firings ≤ cutoff | firings after the cutoff | price per firing |
|---|---|---|---|---|---|
| e0094, e0111, e0265 (j4), e0266 | j1, j2, j4, j6 | **covered**: an earlier cancellation by a turn the candidate runs already ended it | 0 | 0 | |
| e0220 | j3 | **open-ended**: nothing in the records ends it | 42 | 18 | **none** (no recorded delivery: unpriced, **not charged**) |
| e0265 | j5 | **open-ended** | 9 | 18 | 0.0917 (mean of its recorded deliveries) |

Pinned: 51 firings: j5's 9 are charged (0.8250), j3's 42 have no price and are charged **0**, so 0.8250 understates the effect; the 36 firings after the cutoff (1.6501) are in
the latest window. Two schedules with nothing to end them is an **unbounded effect** (it grows with the length of the corpus), and an unpriced schedule cannot be charged: both fail the
gate by name (`no-unbounded-replacement-effects`, `no-unpriced-admission`). Firings are every cron minute after the schedule's last recorded delivery up to the corpus end (latest
recorded event) or a later cancellation by a turn the candidate runs; folding on a busy chat would lower it, so it is an upper bound.

### The gate, per check

| check | result |
|---|---|
| extraction complete, coverage reported | pass |
| admission ledger reconciled (10 runs, 0 unresolved) | pass |
| five real examples; each ≥ 5× its charges (cache + extra + replacement) | pass (the five examples have no extra or replacement charge) |
| ordinary repeats still run; every changed event has a full proof record; no unpriced credit | pass |
| recovery: every scenario, one terminal state each, nothing dangling, no unpriced extra admission | pass |
| **no unpriced admission** (j3) | **FAIL** |
| **no unbounded replacement effects** (j3, j5) | **FAIL** |
| **strictly lower cost** 250.3421 → 289.2560 | **FAIL** |
| **fewer lead turns** 279 → 365 | **FAIL** |
| **latest window complete / no regression** 8 → 44 turns, 15.7364 → 17.3865 | **FAIL** (both) |

### What this means

* The candidate, as it is, **raises** cost and turns on this history; the −0.8048 / 279 → 273 saving is not proven and is withdrawn as a result. It remains only as an **unproven upper
  bound** (it holds if every delivery is one turn, i.e. if the candidate coalesced firings like the old path and no cancellation of another schedule were lost).
* The cause is in the candidate's **fold rule** (a new firing folds only into the newest waiting leader of the chat, and only while unclaimed): in a chat that also receives
  other instructions, a busy chat accumulates one separate turn per firing, the burst `promptDelivery` was written to prevent (2026-09-30). That is a production behaviour and was
  **not** changed in this round (no production suppression change, no relaxed threshold); changing it is the owner's call, and the replay is the way to re-measure it.
* Even with perfect coalescing the six unexplained firings (7.4743) alone exceed the proven saving, so the cost claim stays unproven unless the owner accepts that class.

### Unchanged parts of the earlier reconstruction (kept for the record)

The table below, the five examples and the traces are from the previous round and still hold as reconstructions of **what would be skipped**; only the "after" totals changed.

**Previous result** (kept, withdrawn as the headline): **GATE: PASS — on a thin margin.** Proven, net of every charge: **0.8048 of 250.3421 (0.32 %)**, 6 lead turns of 279.

| origin | events | delivered | cost before → after | lead turns before → after | changed | credited |
|---|---|---|---|---|---|---|
| schedule | 196 | 196 | 176.2817596 → 175.4769368 | 196 → 190 | 11 | 6 (5 examples) |
| tracker | 38 | 23 (15 **N/A**: not in history) | 33.7247522 → 33.7247522 | 23 → 23 | 0 | 0 |
| job (task results) | 53 | 53 | 38.4852601 → 38.4852601 | 53 → 53 | 0 | 0 |
| plugin | 5 | 5 | 0.6858402 → 0.6858402 | 5 → 5 | 0 | 0 |
| peer | 2 | 2 | 1.1645073 → 1.1645073 | 2 → 2 | 0 | 0 |
| webhook, routine | 0 | — | **no history: no evidence, not extrapolated** | | | |
| **all** | 294 | 279 | **250.3421194 → 249.5372966** (before the ledger) | **279 → 273** (before the ledger) | 11 | 6 |

Charged in the current report: schedule 176.2817596 → **215.1956694**, 196 → **282** turns; every other origin unchanged.

* The "Latest window" figure is now 8 events: cost 15.7364312 → 17.3865200 and turns 8 → 44, all of it the 36 firings (1.6501) after the cutoff of the two open-ended schedules above; the 8 events themselves are delivered unchanged (the previous 7 → 7 flat reading counted rows, not receipts).
* **Not available** (kept apart, never counted as saving or loss): 15 tracker prompts and 39 task results whose message is not in the history DB under the recorded id.
* **Conversation led status** over all 302 events: 207 ordinary chats, 71 in an internal session whose routine run had ended before the event, 6 ended task sessions; 12 `unknown` (older than the lead's folder) and 6 `unknown` (a child session whose job record was pruned) go through the existing path.
* **Ordinary repeats still run**: 191 schedule firings are delivered unchanged.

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

* `replay-data/background-replay.events.csv` — one anonymized row per event, **linked**: receipt ordinals (`r…`), leader receipt, states and reasons, proofs' outcome (credited / example / why not), owed verdict, cost, tokens, tools, retries (0), `extra_turns` (extra admissions + replacement firings) and the ledger columns (`posted_leaders`, `folded_members`, `extra_admissions`, `extra_busy_coalesced`, `extra_idle_unexplained`, `extra_charge`, `replacement_firings`, `replacement_charge`, `replacement_open_ended`); `before_turns`/`after_turns` and `after_cost` already include them.
* `replay-data/background-replay.recovery.csv` — the six scenarios (`extra_model_admissions` there is a re-send of an id that had already landed; the posted-leader ledger of all ten runs is in the report's `admissions.runs`).
* `replay-data/background-replay.report.json` — coverage, strata, windows, the examples with their proofs, every changed row with its trace, admissions (per-run ledger, the multi-post rows, replacement effects, unresolved), recovery, cache, rates, assumptions, gate.
* Nothing in them contains text, ids, hashes of text or timestamps (a test pins that).
