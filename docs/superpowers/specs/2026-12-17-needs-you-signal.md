# Needs you holds only what the user must answer, and clears itself

Date: 2026-12-17 · Status: root-cause spec, no code · Author: @tech-lead · Builds on: the tracker bookkeeping addendum (12 Dec), the Needs-you lapse rules (14 Dec), the settle check (#1934, 15 Dec), and step 4 of `2026-12-17-unattended-work-reliability.md` (branch `uw-breaker`, commit `a8602c98`).

## 1. Problem

**The user's words (17 Dec):**

> "I think we need more work on the Needs You feature. Right now there are 75, but I don't see any questions on any chat. I think it's still counting stuff that Manta answers by itself. It does not clear out anything, so can you look into that?"

**Outcome wanted.** Needs you lists only questions the user can answer. Everything else goes to the project's lead (Manta in the project chat), which closes it, splits it, relaunches it or asks one real question. An entry disappears by itself when the item moves on.

**Main trade-off.** Keeping the tracker's safety stops (a step that loops, an item that stalls, a task that keeps dying) without making them the user's job. The stop stays, but its owner changes from the user to the lead.

## 2. Evidence

Sources, all read-only:
- the live `agents:needs-you` result, snapshot at `/tmp/opencode/needs-you-snapshot-20261217.json`;
- a copy of the request store `~/.manta/requests/state.sqlite`, taken 17 Dec 12:26 (`item`, `item_event`, `dispatch`, `item_label`);
- `journalctl --user -u manta-server`, 15–17 Dec;
- the code on `origin/main` `9e914fed`, plus `uw-breaker` `a8602c98`.

**What the 75 are.** All 75 are tracker holds. There are 0 chat questions, 0 reviews and 0 changes, which is why no chat shows a question. All 75 holds were still in place at 12:26.

| Group | n | How it was classified (facts only) |
|---|---:|---|
| Bookkeeping, no question | 38 | Reason `label-repeat` (20) or `stuck` (18). All are escalated after the sorter's day (`afterManta`) and have empty text. Settle refused all of them: "a bookkeeping hold has no answer of its own". |
| Task-failure notices | 24 | Reason `user-visible`, tied to a label round, and written by the dispatcher (`holdRetriesUsed`). 22 say "The usage limit has been reached", 1 "The run failed.", 1 "The task's session was never created". For all 24 the label round is still open; 23 dispatch rows have ended and 1 is waiting (Leasebot #67). |
| Real questions | 13 | Asked by the sorter or chaser, with a sentence and options (scope 5, user-visible 8). |

Per project, the 62 entries that are not real questions: Envie 22, MantaUI 11, Cantina 10, Ethernal 8, Ronda 6, Leasebot 5.

**Who wrote the 38 bookkeeping holds, and what happened next:**
- **All 20 `label-repeat` holds were written by the sorter itself.** Each was written in the same second as the sorter's own priority choice, while that pick was being applied. Afterwards no item had any sorter event. Each was escalated by the clock about 24 h later ("the sorter had a day and didn't settle it"). 13 were then "refreshed: nothing has moved on since it was asked".
- **All 18 `stuck` holds were written by the chaser** after two chases. None got a sorter choice afterwards.
- **11 of the 38 came right after the user had answered** a question on the same item, with no work in between:
  - Cantina #25: answered "Accept 79 and split the rest". 14 min later the sorter re-added "needs build" for the third time, which triggered `label-repeat`.
  - Ethernal #9, #5, #37, #28, #32: the user picked **"Close it"** on 15 Dec at 10:20. None of these items was closed. A day later each was held `stuck`.
  - Envie #101, #114, Ethernal #16, Cantina #41, Leasebot #2: the user chose an option. Each was held `label-repeat` within 13 to 25 min.
- **Work done outside the tracker leaves the hold in place.**
  - Envie #182, #183 and #184 are held "usage limit". The lead built them by hand on another model and merged them (33ec062cc, 17 Dec). It left only a suggestion note on each.
  - No code version was recorded for that work, so the item never counts as "shipped".
- 12 of the 38 items have no open label at all and nothing queued. They sit idle with a hold on them.

**The badge.** The sidebar number and the page header use the same counter (`needsCounts`) on the same read, so they agree (75 = 75). The user's mismatch is between Needs you and the chats, not between the badge and the page.

## 3. Root causes

| # | Cause | Status |
|---|---|---|
| RC1 | **A bookkeeping hold reaches the user on a timer and carries no question.** After 24 h the box sends any bookkeeping hold the sorter left unsettled to the user (`routeMantaHolds`). By design the settle check can't answer it. The screen then makes up a question for it ("Try once more, change the plan, or drop it?"), and the daily refresh moves it back to the top. No step asks "can only the user answer this?". | CONFIRMED (code `engine.mjs` routeMantaHolds, refreshBoxHolds; `settle.mjs:105`; 38/38 in the data) |
| RC2 | **The sorter's wake is used up without a decision.** (a) A hold written while the sorter's own pick is applied keeps the batch's due marker, and the batch clears that marker when it finishes (`hold()` uses `COALESCE(sort_due_at, …)`; `sortBatch` clears where `sort_due_at = i.due`). The sorter never sees its own hold, which explains all 20 `label-repeat` holds. (b) The marker of an item the sorter's reply leaves out is cleared the same way. | (a) CONFIRMED (code and 20/20 events). (b) Confirmed in code; that the sorter left the 18 `stuck` items out is a HYPOTHESIS, because the hidden sort sessions aren't kept. |
| RC3 | **A user's answer goes to a sorter that can't carry it out.** An answer with route `sorter` (11/11 above) becomes a sorter note. The sorter can only pick a priority or labels, merge, drop or ask. It cannot mark an item done and cannot split one. So "Close it" did nothing, and "split" became "build again". Two counters make it worse. The third-time rule restarts only at the sorter's own label-repeat answer, never at the user's, so re-adding the step trips the rule. And a user's answer is not "progress", so the chase count stays at 2 and the next chase marks the item `stuck`. | CONFIRMED (code `batch.mjs` sort grammar, `routeOf`, `repeatsOf`, `touch`/PROGRESS_EVENTS; events above) |
| RC4 | **A held item can't move, and only movement clears a hold.** Launches skip held items (`ELIGIBLE`: `i.held IS NULL`). A hold lapses only on closure, on its own label round closing, or on new work. `label-repeat` and `stuck` holds name no round, so they wait forever. Work done outside the tracker (#182–#184) isn't seen. | CONFIRMED (code `lapseHolds`, `ELIGIBLE`; 38/38 still held) |
| RC5 | **A dying task is written as a question for the user.** After 3 retries the box holds the item as `user-visible` with the failure sentence. Step 4 stops new plan-limit holds, but it still writes `holdRetriesUsed` for every other failure, adds a new `user-visible` hold ("already started N times in this round"), and never reaches the existing 24: their rows have ended, and its book skips held items. | CONFIRMED (code main and `a8602c98`) |

**The general cause in one sentence.** The tracker sends its own bookkeeping to the user, by a timer and with no question, while the only owner able to act on it (the lead) is never told, and nothing clears a hold on an item that the hold itself keeps from moving.

## 4. Design

The user's rule: Needs you is for what needs the user, and Manta and the lead handle everything else. Nothing below adds a control. Every new message is an ordinary tracker post into the project's lead chat, like the Manta-only steps and step 4's limit post.

### 4.1 Who owns a hold

| Hold | Before | After |
|---|---|---|
| Model or agent ask with a sentence (`scope`, `priority`, `user-visible` not written by the box), `no-project`, `duty-conflict` | Needs you (after settle) | Unchanged |
| `label-repeat`, `stuck`, `no-next-label`, `no-handler` | Sorter for a day, then Needs you | Sorter for **one pass**, then **the lead**. Never Needs you. |
| The same, written while the sorter's own pick is applied | Sorter (never seen), then Needs you after a day | **The lead at once** |
| A task that kept dying (new reason `task-failed`: `holdRetriesUsed`, step 4's "already started N times") | Needs you | **The lead at once**, keeping the failure sentence |

- `holdIsForUser` becomes false for these five reasons whatever the hold carries.
- The hold now records `manta.leadAt` instead of `escalatedAt`.
- Settle marking and the daily refresh no longer apply to them.
- The sorter's "one pass": a held-for-Manta item whose sort batch ended without an applied choice for it is handed to the lead in that same pass. This fixes RC2(b) without extending the timer.
- A hold written during the sorter's own pick goes straight to the lead. This fixes RC2(a): the sorter just chose that step.

### 4.2 The lead is told: one post per project

- **Delivery.** Each pass, a project with newly handed holds gets one post through `postToManta`. It is queued, with origin `tracker` and a message id derived from the project and the holds it lists, so a retry never sends a second message. If no chat is open, one is made, as the Needs-you answer path already does (`createChat: true`).
- **Cadence.** At most one tracker post per project per hour, counting step 4's limit posts. Holds that arrive in that hour join the next post.
- **Per item, the post gives:**
  - the number, title and the box's sentence;
  - the handler's last report or the failure, as the hold already carries it;
  - the **user's own answer within the last 7 days**, when one is on the item and wasn't carried out: "You answered 'Close it' on 15 Dec".
- **Closing line, naming only rights the lead already has:** "Close it (tracker_set done or dropped, with a reason), close the step (tracker_label), split it (file the parts, then close this one), relaunch it on an agent or model (agent_handoff naming the item), or ask the user one real question."
- **Reminders.** Each item is listed once. If it is still held 72 h later, it appears once more under "still waiting". After that the box stays quiet; Fleet already shows the item as with Manta.
- **The lead's question to the user.** It uses the `question` tool. That lands in Needs you as a chat question through the existing #1934 capture, and the answer returns to the lead's chat. The lead gets no new tracker right.

### 4.3 Holds clear when the item moves on (RC4)

**A hold owned by the lead lapses** (`answered {by:"facts"}`, same event as today) on any event after it that shows movement:
- the item closes or is merged;
- a label is added or removed;
- work starts, including a handoff naming the item (`linkWork` already writes `work-started`);
- a code version is recorded;
- the sorter sets a priority or owner;
- the user answers.

The chaser's comments and passes don't count.

**A handoff and a queued task never both run.** While a job linked by a handoff is running, the item's waiting launch rows are not started. This is one extra check in the launch query against `item_link` and the job store's running set.

**A user's answer resets the counters** (part of RC3):
- `repeatsOf` restarts at the user's newest answer, as it does at the sorter's label-repeat answer;
- a user's answer resets the chase count.

So an answered item is not held again for bookkeeping before new work happens.

### 4.4 Answers go where they can be carried out (RC3)

- **Lead instead of sorter.** A Needs-you answer whose route today is `sorter` is posted to the project's lead chat instead. This is the same path and the same `createChat` already used for `manta-step` answers. The post carries the question, the user's choice or words, and the item. The lead can close, file the parts of a split, relaunch, or set the next step through a handoff. The sorter could do none of the first three.
- **Unchanged routes.** `apply`, `manta-step` and `resume` stay as they are.
- **Not a new control.** It changes where an existing answer is acted on.

### 4.5 Task failures (RC5, with step 4)

- `holdRetriesUsed` and step 4's launch-cap hold write reason `task-failed` with their sentence, through one function, and so go to the lead under §4.1.
- The 22 existing plan-limit holds go to the lead with the others (§4.6). When the provider is still limited, the lead's post groups them under step 4's wording: "stopped on the Codex limit (until Mon 21 Dec 23:02) before the breaker existed".
- They are **not** relaunched automatically at the reset. Their round already used step 4's 4 launches. The lead relaunches them (its remedy of 17 Dec 02:17) or closes them. Envie #182–#184 are already merged and get closed this way.
- The two non-limit failures ("The run failed.", "session never created") go to the same post with their sentence.

### 4.6 One-time cleanup

The cleanup runs on the first pass after deploy, is idempotent, and uses facts only, with no text matching:
- **Moved to the lead:** every open item whose hold is one of the four bookkeeping reasons, or is `user-visible` with a label round and was written by the dispatcher. Each gets `manta.leadAt = now`, loses `escalatedAt`, `settle` and `refreshes`, and gets one `held-to-lead` event.
- **Then:** the next pass sends §4.2's post per project.
- **Today's result:** 62 move and 13 stay, in 6 posts: Envie 22 items, MantaUI 11, Cantina 10, Ethernal 8, Ronda 6, Leasebot 5.

### 4.7 The count

- Unchanged mechanism: the badge and the header both count the same read through `needsCounts`.
- The fix is upstream, because the read no longer contains the 62.
- A test pins that the badge's number equals the number of decision cards rendered from the same read.

## 5. Options considered

| Option | Verdict |
|---|---|
| **A. Route bookkeeping and failures to the lead (chosen)** | It is the one owner with the rights and the context to act: close, split by filing, relaunch on another model. It reuses step 4's post path and the existing answer path. No new control. |
| B. Keep sending them to the user, but word them better or group them | The user still does Manta's job. The data shows the user's answers weren't even carried out (RC3). |
| C. Give the sorter `done` and `split` and keep a longer timer | It fixes "Close it", but the sorter can't relaunch on another model or see out-of-tracker work. A timer still ends in Needs you. It also widens a model's write rights over items. |
| D. Let the settle check answer bookkeeping holds | Rejected in the 15 Dec design for good reason: a model guessing a next step would only hide the stop. |

## 6. Acceptance criteria

All criteria check facts; none depends on a model.

- **AC1 (routing).**
  - A `label-repeat`, `stuck`, `no-next-label` or `no-handler` hold never appears in `itemWaits`, at any age.
  - A `task-failed` hold never appears either.
  - The 13 kinds of real ask still do.
- **AC2 (own pick).** A `label-repeat` written while the sorter's pick is applied is handed to the lead in the same pass. The item does not lose its wake without one of: an applied choice, a hand-over, or a kept marker.
- **AC3 (one pass).** A held-for-Manta item left out of the sorter's reply is handed to the lead in that pass.
- **AC4 (post).**
  - Handing 5 items in 2 projects to the lead produces exactly one post per project, listing them.
  - A sixth item within the hour joins the next post.
  - A retried post uses the same message id.
  - An item is listed at most twice (once, then once after 72 h).
  - Step 4's limit posts and these posts together make at most one post per project per hour.
- **AC5 (lapse).** A lead-owned hold lapses on each of: closure, label added, label removed, handoff naming the item, code version, a user's answer. It does not lapse on a chaser comment or a chaser pass.
- **AC6 (no double run).** With a handoff job linked and running, the item's waiting launch row is not started. It becomes launchable when that job ends.
- **AC7 (answers).**
  - A Needs-you answer with route `sorter` produces one post in the project's lead chat, with question, choice and item, and no sorter note.
  - After the answer, adding the same label again does not trip the third-time rule.
  - The next chase does not mark the item `stuck`.
- **AC8 (failures).**
  - `holdRetriesUsed` and the launch-cap hold write `task-failed` and are absent from `itemWaits`.
  - The plan-limit ones are grouped under the limit wording when the provider is still limited.
- **AC9 (replay, 75 → 13).** `scripts/needs-you-gate.mjs` runs on a copy of the store and the snapshot, with nothing live written. It reports:
  - 62 moved to the lead (38 bookkeeping, 24 failures);
  - 13 remaining, with exactly these items: Ronda #76; Cantina #33, #51, #2, #47, #10; Envie #108; Leasebot #25, #40, #68; Ethernal #1; MantaUI #40, #30;
  - 6 posts with the per-project counts of §4.6;
  - the 11 unapplied user answers (§2) named in their posts.

  Expected outcomes per item are checked in `scripts/needs-you-gate.expect-2026-12-17.json`. A hold that vanishes without a recorded move or lapse fails the gate.
- **AC10 (count).** The badge number equals the number of decision cards in Needs you for the same read: 13 after the replay.

## 7. Test plan

- **Unit** (single files, local): `holdIsForUser` table; the hand-over decision (reason × written-in-pick × batch outcome); post batching, cadence shared with the limit book, and message ids; the lapse table; `repeatsOf` and chase-count reset on a user's answer; the cleanup classifier on fixture rows taken from the copy, secrets stripped.
- **Integration** (`engine.test.mjs` style, DI fakes): the sorter batch with an `ask` fake that (a) re-adds a label a third time and (b) omits an item; `postToManta` fake; a Needs-you answer with route `sorter`; a handoff link with a running job and a waiting row.
- **Renderer:** `fleetView.test.ts`, badge equals cards.
- **Real-data gate:** AC9, in the style of `tracker-holds-gate.mjs`.
- **Heavy runs:** the box rule applies. Iterate on targeted tests (`engine.test.mjs`, `batch.test.mjs`, `fleetView.test.ts`), then one full check on a Freestyle VM before merge.

## 8. Interaction with step 4 and build order

Step 4 (`uw-breaker`, `a8602c98`) owns the plan-limit fact, the breaker, the launch caps and the limit post. This spec owns who a hold belongs to, the lead post for non-limit stops, lapse, and answers. Neither duplicates the other.

**What step 4 must also do** (small, in its branch before merge):
1. Write its new "already started N times in this round" hold through the same single function as `holdRetriesUsed`, so PR-A changes one place.
2. Expose its "last post per project" lookup, so PR-A's posts share the one-an-hour gate.
3. Not claim the 24 existing failure holds are handled. Its book skips held items and their rows have ended. PR-A moves them (§4.5, §4.6).

**What step 4 must not do:** relaunch the 24 at the reset. Their rounds already have 4 starts, and its own cap would turn them straight back into a hold.

| Step | What | Fixes | Size |
|---|---|---|---|
| 0 | Step 4 merges, with the three points above | plan-limit holds stop being created | (in progress) |
| A | §4.1 owner table, §4.2 lead post, §4.3 lapse and the handoff/queue check, §4.5 `task-failed`, §4.6 cleanup, §4.7 test, gate AC9 | RC1, RC2, RC4, RC5. **75 → 13** on deploy | ~1 day |
| B | §4.4 answers to the lead; counters reset on a user's answer | RC3: "Close it" gets done; answered items aren't re-held | ~½ day |

A and B are independent after step 0. A has the visible effect; B stops the same entries coming back through answers.

## 9. Risks

| Risk | Mitigation |
|---|---|
| The lead ignores a post and an item sits forever | It is listed again once after 72 h. Fleet shows it as with Manta. The lead can always ask the user. The safety stop itself (no launch while held) is unchanged. |
| A real question is hidden in a bookkeeping reason | The box writes bookkeeping reasons with no sentence for the user. A model's ask always carries a sentence and keeps its route. Today's data has 0 cases where a bookkeeping hold carried user text. |
| Lead chats get noisy | One post per project per hour, shared with limit posts. Each item is listed at most twice. Today's cleanup is 6 posts. |
| A lead relaunch and a queued task run twice | AC6 check. |
| Posting creates a hidden chat when none is open | Same behaviour as today's Needs-you answer path. |
| The cleanup moves a hold the user wanted to see | The classifier uses facts only and is reported by the gate before deploy. Nothing is deleted: every hold is still on its item, and the lead acts on it. |

## 10. Open questions

1. **Reminder.** Is one reminder 72 h after the first post, then silence, the right cadence for an item the lead leaves alone? Recommended: yes. Needs you is not the fallback.
2. **Answer routing (§4.4).** Is the user fine with Needs-you answers that today go to the sorter being carried out by Manta in the project chat, where the user will see Manta act on them? No new control; it changes only where the answer is acted on. Recommended: yes.

## 11. Notes for the builder brief (for @dev, through the lead)

- Read first: `src/server/tracker/AGENTS.md` (the bookkeeping addendum, the lapse rules, the settle check); the step 4 spec §4.B and `src/server/tracker/limits.mjs` on `uw-breaker`; `docs/repo-notes/agents-fleet-and-profile.md` (Needs you).
- No label, agent or model name in product code (`noWorkflowVocabulary.test.mjs`).
- No new user-facing control or workflow step. Posts mirror tracker posts. The lead uses rights it already has.
- Heavy runs go on Freestyle VMs (`~/.local/bin/fs-run.sh`). Iterate on targeted tests. One full check before merge.
