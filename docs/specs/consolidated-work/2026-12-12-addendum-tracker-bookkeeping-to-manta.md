# Addendum to the 2026-12-12 fix design (waiting topic + Needs you): the tracker's own holds go to Manta

Parent: `2026-12-12-fix-design-waiting-topic-and-needs-you.md` (branch `envie-waiting-topic-unclear-floo`), decision 2.
User's answer (12 Dec): **yes**: the tracker's bookkeeping holds leave Needs you and go to Manta; real asks stay. Decisions 1 and 3: no change.
Reviewed against main `c391c0a7`; real data: a copy of `~/.manta/requests/state.sqlite` taken 12 Dec 15:50 UTC (read-only).

## What counts as what

The rule: **a hold is bookkeeping when it can be settled by picking the item's next step (re-label, drop, mark done, merge), which the
project's sorter is already allowed to do; it is a real ask when only the user's authority can settle it.**

| Hold reason (placed by) | Kind | Why |
|---|---|---|
| `label-repeat` (box: same label a 3rd time, `engine.mjs:387`) | bookkeeping → Manta | the next step is a choice the sorter can make |
| `no-next-label` (box: handler ended without naming next, `:1144`) | bookkeeping → Manta | the hold carries the handler's last report; the code comment already says "whoever resolves it picks the next label from it" |
| `stuck` (chaser: chased twice, no progress, `:1339`) | bookkeeping → Manta | re-label, hand on, or drop |
| `no-handler` (box: nobody can take the label, `:394`) | bookkeeping → Manta | the sorter can pick another label or drop; if nothing fits it asks the user |
| `scope`, `priority`, `user-visible` (an agent's / sorter's / chaser's ask, a declined launch `:903`, merging waits for your OK `:401`, `:938`) | **real ask, stays** | spending, a visible change, what a thing should cover |
| `no-project`, `duty-conflict` | **stays** | only the user can place an item or choose who sorts (`set-project`, `set-duty` are the user's rights), and both already went to Manta's chat first for a day before reaching Needs you |

## What Manta does with one

"Manta" here is the project's **sorter duty** (Manta unless the user gave sorting to an agent, `dutyAgent(project,"sort")`); no new duty,
no new agent, no new control.

1. When a bookkeeping hold is placed, the item stays held (nothing launches, the chaser leaves it alone, exactly as today) and is woken
   for the sorter (`sort_due_at`). The hold records `manta: { since }`.
2. The sorter's next batch for that project includes it, with the hold's own sentence (and, for `no-next-label`, the handler's last
   report) as context. Its answer is one of the choices it already has:
   - **priority (+ labels / owner)**: the label the hold is about is closed (if still open), the hold is cleared (`answered`, by the
     sorter), the new labels are added: work resumes.
   - **drop / mergeInto**: as today (a dropped/merged item has no hold).
   - **ask** (scope / priority / user-visible + its own sentence): the bookkeeping hold is replaced by that real ask, which is in Needs
     you in the sorter's words.
   - no entry for the item: nothing changes; it stays with Manta (see 3).
3. **The user still hears about one that truly needs them**, in Needs you, worded as today plus "Manta couldn't settle this on its own":
   - the sorter answers `ask` (above);
   - the sorter settled the item's previous bookkeeping hold and it is held for a bookkeeping reason again **with no work in between**
     (no `work-started`, `work-ended`, `code-version` or `handler-report` event since the sorter's answer): it goes straight to the user
     (stops the loop "sorter re-adds the same label → 4th time");
   - a bookkeeping hold not settled within **24 h** of reaching Manta (budget paused, model replies discarded, no entry): it goes to the
     user. 24 h is the same rule the tracker already uses for an unplaced item and an unresolved duty conflict.
   Going to the user stores `manta.escalatedAt` on the hold (one `held-escalated` event); the hold's reason and `since` are kept.
4. Nothing is said in chat when the sorter settles one: it is ordinary sorting, visible in the item's history.

Screens follow from the one source: Needs you, the Fleet project decision card and the sidebar/Needs-you count all come from
`fleetView().waits` (`agents.mjs:7177`, `:7400-7430`, `shared/fleetProjects.mjs:51`), so filtering there moves all of them together.
The project work split counts a held-with-Manta item under `noNext`/`noNextSorting` ("the sorter will pick a next step"), not `you`.

## Real data today (copy of the request store, 15:50 UTC)

14 open held items. **9 move to Manta, 5 stay.**

| Project | Item | Reason | Age | Result |
|---|---|---|---|---|
| envie | #19, #24, #34 | label-repeat ("needs build" a third time) | 0.5–0.9 d | → Manta |
| ronda | #23 | no-next-label (report: "Next: ready to ship") | 0.5 d | → Manta |
| envie | #61 | no-next-label (report: no blocking issue) | 0.4 d | → Manta |
| ronda #3, mantaui #2, envie #4, envie #21 | | stuck | 0.2–0.7 d | → Manta |
| envie | #69 | scope (OK to spend ~$0.02 on Haiku…) | 1.6 d | stays |
| envie | #26 | scope (delete a dev D1 row…) | 1.2 d | stays |
| ethernal | #13 | user-visible (proof-of-work step) | 0.9 d | stays |
| ethernal | #24 | user-visible (Demo plan expiry ~13 Dec) | 0.7 d | stays |
| ethernal | #30 | user-visible (26 private Pro users) | 0.2 d | stays |

Existing holds: the first sweep after the upgrade routes the 9 (`manta.since` = that moment, so the 24 h clock starts then, not at the
hold's original time).

## Not changed
User-facing controls, workflow steps, the user's own rights (the user can still clear or answer any hold by telling Manta), the chaser,
the dispatcher, holds' reasons, the topic waiting rules (topics read no tracker holds today; if they ever do, only `waits` items count).

## Decisions for the user
None new. One assumption to confirm only if you disagree: `no-project` and `duty-conflict` stay in Needs you (they already went to Manta
first for a day and only you can settle them).

---

## Build brief for @dev — the tracker's own holds go to the project's sorter; only real asks reach Needs you

Branch from main. Heavy checks on Freestyle (`fs-run.sh`, box AGENTS.md rule); while iterating run only the related tests
(`src/server/tracker/*.test.mjs`, `src/server/agentsTracker.test.mjs`, `src/renderer/agents/trackerView.test.ts`,
`NeedsYou.test.tsx`), the full check once at the end. **No new control, setting, dialog or workflow step** (user rule; a reviewer treats
one as blocking). No label name, step order or agent name in product code; `requests/noWorkflowVocabulary.test.mjs` must stay green
(it scans `src/server/tracker`: no words like review, verdict, approve in new code or prompt text). Read `src/server/tracker/AGENTS.md`
first. Never touch the live `~/.manta` stores; tests and the gate use copies / sandboxes.

**Box (`src/server/tracker/`)**
1. `batch.mjs`: export `MANTA_HOLD_REASONS = ["label-repeat", "no-next-label", "stuck", "no-handler"]` and a pure
   `holdIsForUser(held)` = reason not in that set, or `held.manta?.escalatedAt` set.
2. `engine.mjs` `hold()`: for a reason in `MANTA_HOLD_REASONS` on an item with a project, also set `held.manta = { since: now() }` and
   `sort_due_at = now()` (if null). If the item's previous bookkeeping hold was settled by the sorter (an `answered` event with
   `data.by === "sorter"`) and no `work-started` / `work-ended` / `code-version` / `handler-report` event came after it, set
   `manta.escalatedAt = now()` at once instead of waking the sorter.
3. `runSortBatches` / `sortBatch`: candidates are `held IS NULL` **or** held for Manta and not escalated. `buildSortPrompt` gets, for such
   an item, a `stopped` field with the hold's plain text (`held.text`; for `no-next-label` it already holds the report) and one prompt line:
   an item with `stopped` was paused by the box; pick its next step, drop it, merge it, or ask the user. No workflow words.
4. `applySortChoice` on a held-for-Manta item (all inside the one transaction, same `expectSeq` staleness rule):
   priority choice → close the label the hold names (`held.labelId`/`round`, or the label named by `held.subject`, if still open; note
   "next step picked by the sorter"), clear `held` with event `answered {by:"sorter"}`, then apply as today; drop / merge as today;
   ask → `hold()` with the sorter's reason + text (replaces the bookkeeping hold). Clearing here is part of applying a sorter choice, not a
   new tool right: `rights.mjs` does not change (sorter still has no `ask-clear` for its tool callers).
5. Sweep (beside `escalateUnplaced`): `escalateMantaHolds()` sets `manta.escalatedAt` + one `held-escalated` event on every
   held-for-Manta item whose `manta.since` is ≥ 24 h old. Same pass, idempotent: a bookkeeping hold with no `manta` field (written before
   this change) gets `manta.since = now()` and `sort_due_at` (the upgrade path; no manual step).
6. `fleetView().waits`: only holds where `holdIsForUser(held)`; an escalated one carries `afterManta: true`. `workSplit`: a held item
   counts in `you` only when `holdIsForUser`; else in `noNext` / `noNextSorting` (+ `noNextItems`).

**Wire / renderer**
7. `src/shared/types.ts` `NeedsYouItemWait`: optional `afterManta?: boolean`. `src/renderer/agents/trackerView.ts` `itemWaitWords`: when
   `afterManta`, prepend "Manta couldn't settle this on its own." to the lead; nothing else changes (no button, no new wording elsewhere).

**Tests**
- `tracker/engine.test.mjs` (neutral labels):
  1. Trigger: a handler ends without naming next → item held `no-next-label`, **not** in `fleetView().waits`, due for the sorter; a sorter
     answer with a label closes the old label, clears the hold (`answered` by sorter) and launches the new one.
  2. Independent case (not the trigger): the chaser holds an item `stuck`; sorter answers `drop` → item dropped, never in `waits`; and a
     `label-repeat` item where the sorter re-adds the same label → the 4th add holds again and goes straight to `waits` with `afterManta`.
  3. Sorter answers `ask` (scope) → in `waits` with the sorter's text, no `afterManta`.
  4. No sorter answer for 24 h (and budget paused) → escalated by the sweep, in `waits` with `afterManta`, original `since` kept.
  5. Must not change: `user-visible` (merging waits for your OK), `scope` from a declined launch, a model's `priority` ask, `no-project`,
     `duty-conflict` → in `waits` immediately, never shown to the sorter.
  6. Upgrade: a store with a legacy bookkeeping hold (no `manta`) → first sweep sets `manta.since` and wakes the sorter; not in `waits`.
  7. `workSplit`: held-for-Manta counted in `noNextSorting`, not `you`.
- `agentsTracker.test.mjs`: `needsYou().count` excludes held-for-Manta items, includes escalated ones.
- `trackerView.test.ts` / `NeedsYou.test.tsx`: `afterManta` sentence.

**Real-data check (commit the report as `docs/specs/consolidated-work/2026-12-12-tracker-holds-gate.txt`)**
`scripts/tracker-holds-gate.mjs`, read-only: copy `~/.manta/requests/state.sqlite` (+ `-wal`, `-shm`) into a scratch folder under
`/mnt/HC_Volume_105783934/dev-cache/opencode-tmp/`, open the engine on the copy (as `engine.test.mjs` does, `ask` injected to answer
nothing), run one sweep, print every held open item with reason, before (in `waits`?) and after. Must show: 14 held → `waits` 14 before,
**5 after** (envie #69, #26; ethernal #13, #24, #30); the 9 moved are envie #19, #24, #34, #61, #4, #21; ronda #23, #3; mantaui #2.
Then advance the injected clock 25 h, sweep again: the 9 are back in `waits` with `afterManta` (proves the user still hears).
(Item numbers are as of 12 Dec 15:50 UTC; if the live store moved, the gate prints the new list and the rule — not the numbers — is what
must hold.)

**Done when:** related tests + typecheck green, full check once green, gate report committed and showing 14 → 5 and the 25 h return, no
new control or step, vocabulary test green. **Size:** M.

**When @dev returns the branch, send it to @tech-lead for owner review.** I re-run the gate on a fresh copy before signing off.

**Live check after merge + server restart (the lead, read-only):** within one sweep, Needs you lists no `stuck` / `label-repeat` /
`no-next-label` / `no-handler` item that isn't marked "Manta couldn't settle this on its own"; the request store shows those items with
`held.manta.since` set; the next day, each has either moved (label/drop/merge) or is in Needs you with that sentence. The `[tracker]`
log has no repeated discarded-sort-batch lines for those projects.
