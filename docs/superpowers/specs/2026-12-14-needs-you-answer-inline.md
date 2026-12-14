# Needs you: answer inline, dismiss, refresh or expire stale questions

Date: 2026-12-14 · Status: draft for build · Scope: the tracker's questions in Needs you (`itemWaits`) · Builds on PR #1921 (holds lapse when the work moves on; no identical re-ask within 7 days).

## 1. Problem

**Story.** On 14 Dec the user opened Needs you and found tracker questions more than 24 h old. The card's only action is "Open conversation", which opens the project's most recently active chat with Manta. That chat is long and old, and it holds nothing about the question. The user's words:

> "I'm not even sure if the remaining needs you are still relevant. … if I open conversation, it's just going to open a very old conversation … I should be able to either answer inline or dismiss. But if I answer inline, I'm not exactly sure what it would do. Would the chat have the context on the question?"

So today the user can't tell whether a question still matters, and can't answer it without typing into an unrelated chat. Questions stay on the list until someone answers them or the facts lapse them.

**What exists today:**
- A tracker question is a *hold* on an item (`held`: reason, text, since; and optionally the label round it is about).
- Needs you shows the holds the user must answer (`holdIsForUser`). The card words them (`trackerView.ts` `itemWaitWords`).
- The lead answers in chat with `tracker_set ask:null` plus a comment. That clears the hold and records `answered`.
- After that, what happens depends on the item:
  - If a task launch is queued on the item, it starts, because a held item can't launch. Its prompt carries the comment among the "recent notes".
  - If the hold was about a label only Manta handles, the answer closes that label. The lead is expected to act in the same chat.
  - Otherwise nothing starts. The item waits for the chaser's next look (deadline up to 24 h), and the sorter sees "the user answered a question about this item" only when the item is next in its batch.
- **Nothing tells the owning agent "here is the answer, go".** The chat the answer was typed in is the only place it is guaranteed to be acted on.
- PR #1921 already lapses a hold (`answered {by:"facts"}`) when the item closes or ships, when the step it was about closes, or when newer successful work happens. It also refuses an identical re-ask within 7 days.

**Who has it:** everyone using the tracker. Every tracker question in Needs you has only this one action.

**How we'll know it worked:**
- Outcome: tracker questions get settled from Needs you, without opening a chat. Measure: the share of user-hold `answered` events whose actor is the inline route, over 2 weeks after release. Target: ≥ 80 %. Baseline: 0 %, since the route doesn't exist yet.
- Guardrail 1: no question disappears without a recorded reason. The existing gate `scripts/tracker-holds-gate.mjs` must stay green.
- Guardrail 2: no item is left with no hold, no open step and no sorter due right after an inline answer. This is the "answered into the void" failure.

## 2. Appetite

About one week:
- PR A (server): contract, answer routes, refresh/expire.
- PR B (desktop/web card + View item).

This rules out:
- a native iOS Needs you list (see Open question 1);
- answering the other Needs you kinds (agent chat questions, task questions, changes, reviews);
- push notifications;
- direct-action links (phase 2, §8).

## 3. User-visible behaviour (desktop and web; iOS per Open question 1)

The tracker's question card gets these, and nothing else:

| Element | Behaviour |
|---|---|
| **Question** | One plain sentence of what is asked, under the item title (`#12 Title`). <ul><li>Model asks show the model's `text`, which the prompts now require to be one question sentence.</li><li>Box-worded reasons (no-handler, label-repeat, no-next-label, stuck, no-project, duty-conflict) keep today's client wording. Their closing "Tell Manta …" sentence becomes the question.</li></ul> The existing "why" lead line stays. |
| **Age** | "Asked 2 d ago". After a refresh (§4.4): "Asked 2 d ago · still relevant, checked today". |
| **Answer** | <ul><li>Questions with `options`: the existing `QuestionCard` (radio options plus its typed answer), with the recommended option preselected.</li><li>Questions without options: one text field, required, up to 1000 characters, with Send.</li><li>no-project and duty-conflict are choice-only: the projects, or the agents plus "Manta".</li></ul> |
| **Go with recommendation** | Shown only when the question carries `recommended`. One press sends that option as the answer. Its label reads `Go with “<option>”`. |
| **Dismiss** | One press, no sub-menu. Meaning: "this question isn't relevant any more, stop asking it". It never drops the item, except for no-project (§4.3). |
| **View item** | Replaces "Open conversation". Opens the item in a modal `<dialog>`: title, why it was filed, open steps, the question, and the last 20 events in plain words (asked, answered, dismissed, refreshed, expired, steps started/ended with their notes, comments). Read-only. |
| **What happens next** | One line under the controls, worded from `next` (§5). See the copy table below. |

**"What happens next" copy, by `next.kind`:**

| `next.kind` | Answer / Go with recommendation | Dismiss |
|---|---|---|
| `resume` | "{Agent} picks this up again with your answer." | "{Agent}'s step continues without this question." |
| `manta-step` | "Manta acts on your answer for “{step}”." | "“{step}” is closed without acting." |
| `apply` | "{Choice} is set right away." | no-project: "The item is dropped." duty-conflict: "Manta keeps doing it." |
| `sorter` | "Manta picks the next step with your answer." | "Manta picks the next step without asking this again." |

**After a press:**
- The card turns into today's done row ("Answer sent: “…”" / "Dismissed."). It stays until the user leaves the page, the same as today.
- A refusal shows as a `role="alert"` line on the card, following the "never stub a control" rule. `STALE` reads "Already settled: {why}." and the list reloads.

## 4. Server behaviour

### 4.1 Recording

An inline answer or dismiss is one transaction. It:
1. checks that `holdSeq` is still the item's latest `held` event and the hold is still the user's;
2. clears the hold;
3. writes `answered {by:"you", via:"needs-you", reason, question, answer | choice | dismissed:true, route}`.

The actor is `you`. So `recentUserAnswers` (the 7-day re-ask guard) covers dismissals too, with no new rule.

The sorter and chaser note changes from "act on the answer" to include the answer itself:
- "The user answered … : “{answer}”. Act on it."
- or "The user dismissed … as no longer relevant. Don't ask it again."

### 4.2 Answer delivery: the first route that applies wins

The answer never goes into an existing chat as the only carrier. It always rides on the item.

1. **`apply`**: a duty-conflict or no-project question. The choice is applied directly with the user's rights: `engine.duty` or `set {project}`. No model is involved.
2. **`manta-step`**: the hold is about an open round of a label only Manta handles. A fresh Manta ask is queued for that round (a new dispatch row with handler `manta`). Its text is today's `askManta` text plus "The user answered: “{answer}”."
   - It is posted into the project's most recently active led chat. If there is none, it goes into a new led chat in the project folder, using the same choice as `openProjectChat`, server-side, with no window opened.
   - The label closes when Manta closes it, not on the answer.
   - This changes today's rule ("the user's answer closes the label") for inline answers only. The lead's `tracker_set ask:null` in chat keeps today's rule, because there the lead acts in that same turn.
3. **`resume`**, in two cases:
   - (a) A launch row on the item is `waiting`: clearing the hold makes it launchable.
   - (b) The question was asked by the handler of a label round that is still open, and no task of that label runs. A new round of that label is added for the same handler. The existing label-repeat rule still counts it.

   Either way the task prompt (`promptFor`) gains one line, every time there is an `answered {by:"you"}` newer than the label's previous round: `The user answered a question on this item ({date}): “{question}” → “{answer}”.`
4. **`sorter`**: everything else. The item becomes due for the sorter at once (`sort_due_at = now`), with the answer in its batch note. The sorter does what it does for any item:
   - picks a next step, whose handler gets a fresh task with the item and the answer;
   - or drops or merges the item.

**Dismiss uses the same route selection:**
- `apply`: no-project drops the item with reason "dismissed by the user". duty-conflict marks the conflict note told, so Manta keeps the duty.
- `manta-step`: the Manta-only round is closed with the note "dismissed by the user". `markNoNextStep` follows as today.
- `resume`: (a) the queued launch proceeds (accepted limit, §6). (b) No new round is added; the item goes to the sorter.
- `sorter`: the sorter is due with the "dismissed" note.

### 4.3 Why Dismiss means "stop asking", not "drop the item"

- The user's word was "not relevant". That is about the question. Many questions are dismissible while the work still matters, for example a priority question.
- Dropping is a bigger, separate decision. It is still one answer away: type "drop it" and the sorter (which has drop rights) acts on it.
- One press with no sub-choice keeps the card to the approved controls.
- **Exception: no-project.** An item with no project can't move at all, so dismissing its only question drops it.

### 4.4 Refresh or expire stale questions

The re-check runs in the tracker's existing pass (`tick`), after `lapseHolds`. No new timer.

**Due:** a hold that is the user's, where `now − (checkedAt ?? since) ≥ 24 h` and `refreshes < 2`.

**Step 1: facts (no model).** Everything PR #1921 lapses is already gone at this point.
- A box-made hold is refreshed by facts alone, because its relevance is a box fact the lapse rules already re-test every pass. A box-made hold is one whose latest `held` event actor kind is `system`: no-handler, label-repeat, no-next-label, stuck, no-project, duty-conflict, retries-exhausted, no-chat.
- Model-made holds go to step 2.

**Step 2: model, only for model-made holds.** These are holds whose `held` actor is sorter, chaser, duty or the lead.
- Each project with due rechecks gets one tool-less, ajv-validated call per pass. It uses the same runner and budget class as the sorter (`tracker-triage`, essential).
- Input: the item, the question, the events since it was asked, and the titles of items in the project closed since then.
- Output per item: `{item, verdict: "keep" | "expire", why ≤ 200 chars}`.
- A refused, failed or invalid answer changes nothing. The question is tried again next pass. It never expires for lack of an answer.

**Outcomes:**
- **Expire.** `lapseUserHold` with `answered {by:"recheck", reason, why}`. It leaves Needs you, and the reason shows in View item. The item then goes to the sorter (`sort_due_at = now`), so it is never left with nothing due.
- **Refresh.** In `held`: `refreshes += 1`, `checkedAt = surfacedAt = now`, plus an event `refreshed {why}`. The card is listed first in its project group; the rest of the list keeps today's order. No push.

**Cap.** After 2 refreshes (about 3 days on the list) there are no more bumps and no more model checks. The question stays in its natural place with "Asked 3 d ago · still open". Facts can still lapse it every pass.

Why not expire at the cap: expiring a still-relevant question would either let work go ahead without a decision only the user owns, or block the item silently. See Open question 2.

## 5. API contract (pinned; server, desktop and iOS build against it in parallel)

### Ask schema

The schema of models' asks gains two optional fields. It is the same in `batch.mjs` (`ask`) and in the `tracker_set` tool:

```jsonc
ask: { reason: "scope"|"priority"|"user-visible", text: string(1..300, one question sentence),
       options?: string[2..4] (each 1..80), recommended?: string /* must equal one of options */ }
```

`held` stores them, plus `refreshes` (int, default 0), `checkedAt` and `surfacedAt` (ms; default `since`).

### `NeedsYouItemWait`

`NeedsYouItemWait` (`agents:needs-you` → `itemWaits[]`) gains these fields. All existing fields stay.

```ts
waitId: string;            // "itm_…" for an item hold; "duty:<project>:<sort|chase>" for duty-conflict
holdSeq: number;           // seq of the latest `held` event (duty-conflict: the note's rowid); the concurrency token
question: string;          // the one sentence; "" when the client words it (screen-worded reasons)
options?: string[];        // model options; no-project: project names; duty-conflict: agent names + "Manta"
optionValues?: string[];   // same length as options when the value differs from the label (project/agent slug)
recommended?: string;      // one of options
choiceOnly?: boolean;      // true for no-project, duty-conflict
next: { kind: "resume" | "manta-step" | "apply" | "sorter"; agentName?: string; step?: string; how?: "launch" | "round" /* resume only: a queued task starts, or the asking handler's step is done again */ };
surfacedAt: number;        // since, or the last refresh
refreshes: number;         // 0..2
```

### New RPCs

New RPCs go over `/rpc` (the desktop `window.api` and iOS `MantaAPIClient` use the same channel). On error they return `{ ok:false, code, error }`, where `error` is a sentence the client shows.

```
agents:item-wait-answer  { waitId, holdSeq, answer?: string(1..1000), choice?: string /* an options/optionValues entry */ }
  → { ok: true, route: "resume"|"manta-step"|"apply"|"sorter" }
  // exactly one of answer|choice; "Go with recommendation" = choice: recommended
agents:item-wait-dismiss { waitId, holdSeq } → { ok: true, route }
agents:tracker-item      { itemId } → { ok: true, item: {
    id, number, project, projectName, title, why, state: "open"|"active"|"done"|"dropped",
    steps: [{ name, round, note }], question: string | null,
    events: [{ seq, at, kind, who: "you"|"manta"|"agent"|"box", agentName?, step?, note?, answer?, why? }] /* last 20, oldest first */ } }
```

Error codes:
- `STALE`: the hold changed, was answered or lapsed. `error` names why, for example "It was answered on your phone" or "The item was closed".
- `NOT_FOUND`
- `INVALID`: the answer or choice is missing or wrong.
- `UNAVAILABLE`: the store can't be read.

Event kinds the client words: `held`, `answered` (by you / facts / recheck / sorter; dismissed), `refreshed`, `label-added`, `label-removed`, `work-started`, `work-ended`, `commented`, `state-set`, `merged`, `shipped`. Any other kind reads as "Updated".

The routes are box-only (Bearer), like the other `agents:*` RPCs. The caller is the user, the same as `agents:question-answer`.

## 6. Edge cases (likelihood / damage / cost → placement)

| Case | Placement |
|---|---|
| Answered on two devices, or answered while the facts lapse it (likely, silent wrong action) | **Requirement**: `holdSeq` check, `STALE`. |
| Question lapses while the card is open (likely, harmless) | **Requirement**: same `STALE` path, with the reason shown. |
| Answer of a handler-asked question while that handler's task is still running (rare, recoverable) | **Accepted limit**: the answer is recorded on the item. The running task doesn't see it, but the next step's task does (prompt line). |
| Dismiss of a "task wasn't started" question (the user declined the approval card) with the launch still queued (rare, visible) | **Accepted limit**: the launch proceeds and asks for approval again, as today's answer would. The user can decline again. |
| Inline answer arrives when the item has no open step and the sorter is budget-refused (possible, recoverable) | **Default**: `sort_due_at` stays set, so the sorter picks it up when budget returns. Needs no new code. |
| Model recheck says "expire" wrongly (possible, recoverable) | **Default**: the reason is recorded, the item goes to the sorter, and the sorter or handler can ask again. An identical re-ask is not blocked, because only the user's answers arm that guard. |
| Free-text answer the sorter can't act on (possible) | **Default**: the sorter can ask again with a different question. The re-ask guard blocks only the same question. |
| A manta-step answer with no project folder (rare) | **Default**: `UNAVAILABLE` with the folder error. The hold stays. |

## 7. Acceptance criteria

1. **AC-1 (answer, resume-a).** Given item #5 is held "scope" and has a `waiting` launch row, when `agents:item-wait-answer {waitId, holdSeq, answer:"Only the API"}` is called:
   - then the hold is cleared;
   - one `answered {by:"you", via:"needs-you", answer:"Only the API", route:"resume"}` is written;
   - the row launches on the next dispatch, and its prompt contains `“Only the API”`.
   - And no chat receives a message.
2. **AC-2 (resume-b).** Given the question was asked by the handler of the open round 1 of label L and no task runs, when it is answered:
   - then round 2 of L is added for the same handler;
   - its prompt carries the answer line.
3. **AC-3 (sorter).** Given a held item with no open step and no waiting row, when it is answered:
   - then `sort_due_at = now`;
   - the next sort batch for the project includes the item with the note containing the answer text.
   - And the item is never left with no hold, no open step and no sorter due.
4. **AC-4 (manta-step).** Given a hold about the open round of a Manta-only label, when it is answered inline:
   - then the label stays open;
   - a new Manta dispatch is queued whose posted text contains the answer.
   - When there is no led chat for the project, a new led chat is created in the project folder and receives it.
   - And the label does not close on the answer.
   - Given the same hold, when the lead calls `tracker_set ask:null` in chat, then today's behaviour is unchanged.
5. **AC-5 (apply).**
   - Given a duty-conflict wait, when the choice is the agent `tech-lead`, then a duty row for that project and duty names it, and the wait leaves Needs you.
   - Given a no-project hold, when the choice is a project, then the item is placed there and the hold is cleared.
6. **AC-6 (recommendation).** Given a model ask with `options:["A","B"], recommended:"B"`:
   - then the wire carries both fields;
   - the card shows `Go with “B”`;
   - pressing it sends `choice:"B"`.
   - Given an ask with `recommended` not in `options`, then the batch entry is rejected by validation, as today's invalid entries are.
   - And a question without `recommended` shows no such button.
7. **AC-7 (dismiss).** Given a `sorter`-route hold, when it is dismissed:
   - then `answered {dismissed:true}` is written and the sorter is due;
   - a model ask with the same reason and the same words within 7 days is refused (comment, no hold).
   - Given a no-project hold, when it is dismissed, then the item is `dropped` with reason "dismissed by the user".
8. **AC-8 (stale token).** Given an answer was sent with `holdSeq` 40 and the item's latest `held` is now 47 (or it has none), when the call runs:
   - then it returns `STALE` with a reason;
   - nothing is written.
9. **AC-9 (refresh, facts).** Given a box-made user hold aged 24 h that no lapse rule clears, when the pass runs:
   - then `refreshes = 1`, `surfacedAt = now`, and one `refreshed` event exists;
   - no model call is made.
   - At 48 h, `refreshes = 2`. At 72 h nothing changes and no event is written.
10. **AC-10 (refresh/expire, model).** Given 3 model-made holds due in one project:
    - then exactly one model call is made;
    - `keep` refreshes as in AC-9;
    - `expire` writes `answered {by:"recheck", why}`, clears the hold and makes the item sorter-due.
    - A budget refusal or invalid reply changes no hold and writes no event.
11. **AC-11 (card).** For an item-wait, the card renders:
    - the question sentence, the age, Answer, Dismiss, View item and the "what happens next" line for `next.kind`;
    - Go with recommendation only when `recommended` is present.
    - And no "Open conversation" button is rendered for item-waits.
    - A refreshed card is first in its project group and reads "still relevant, checked today".
12. **AC-12 (View item).**
    - View item opens a modal `<dialog>` with the item's title, why, steps, question and up to 20 events, oldest first. It closes with Esc and with its close button, and focus returns to the View item button.
    - A `NOT_FOUND` shows an alert line in the dialog.
13. **AC-13 (every press ends visibly).**
    - Each control shows busy while the call is out.
    - On success: the done row.
    - On failure: a `role="alert"` line with the server's sentence, and the typed answer is kept.
14. **AC-14 (gate).** On a copy of the live store, `scripts/tracker-holds-gate.mjs` is still green: no hold vanishes without `answered` (by you / facts / recheck / sorter) or shipping.

## 8. Phase 2 (not built now): direct actions

A hold may carry `action?: { kind: "open-secrets"; name?: string }`. The card then shows "Add it in Secrets", which opens the existing Secrets card. The item is not answered by the click; the existing lapse or a later Answer settles it.

The contract slot is reserved here so clients ignore unknown `action` kinds today. Other kinds need their own approval.

## 9. Libraries considered

| Need | Chosen | Considered (numbers fetched 2026-12-14) | Why |
|---|---|---|---|
| View item overlay | Native `<dialog>` with `showModal()` (guide `dialog`; `closedby` is limited availability, so it is progressive enhancement only, and Esc/back already close it) | `@radix-ui/react-dialog` 1.3.4 (2026-12-07), ~104.9 M weekly downloads, radix-ui/primitives 19.8 k stars, last push 2026-12-13, MIT, 14 deps | A native feature covered by a guide beats a library. The Electron renderer targets its bundled Chromium. The renderer already uses `<dialog>`/`showModal` in 19 places. |
| Answer field validation | Native `required`/`maxlength` with `:user-invalid` (guides `validate-input-after-interaction`, `accessible-error-announcement`; Baseline widely available since 2023-11) | A form library | No library is needed for a single field. |
| Options / recommended UI | The existing `QuestionCard` (radio options, preselected recommendation, typed answer) | A new option picker | Already built and tested. Reused. |
| Validating the model's recheck JSON | `ajv` 8.20.0 (already a dependency, used by `batch.mjs`) | none | The same pattern as the sort and chase batches. |
| Scheduling the re-check | The tracker's existing pass (`tick`) | A cron/scheduler library | The pass already runs `lapseHolds` and `routeMantaHolds` every cycle. No new timer. |
| Relative age | The existing `relativeAgo` | `Intl.RelativeTimeFormat` / `Intl.DurationFormat` (guide `calculate-event-differentials`) | Today's helper already words ages across Needs you. Switching is out of scope. |

## 10. Out of scope (with reason)

- **Agent questions asked in their own conversation (`chatQuestions`).** The question is live in that conversation, so opening it is correct, and the user didn't raise it.
- **Task questions.** Already answered inline.
- **Changes and reviews.** They have their own buttons.
- **A push when a question is refreshed.** Not requested.
- **Changing the global order of Needs you** (longest waiting first). Only a refreshed question moves, within its project group.
- **Native iOS list.** See Open question 1.
- **Direct-action links.** Phase 2.

## 11. Open questions

1. **iOS (blocking for the iOS part only).** The native iOS app has no Needs you list today. It only marks a session "needs you"; I checked `mobile/native/MantaUI`. The web front-end shares the desktop renderer, so it gets this card for free. A native list would be a new screen, and only the card's controls were approved.
   - **Recommendation:** ship server plus desktop/web first, then a separate small spec for an iOS Needs you list of tracker questions on this same contract, if you want one.
2. **At the refresh cap (not blocking).** The question stays (recommended), or Manta goes with the recommendation automatically when there is one.
   - **Recommendation:** it stays. Deciding for the user is a new autonomy rule nobody approved.
3. **Where a manta-step answer is posted (not blocking).** The project's most recently active Manta chat (recommended: same as today's tracker asks, and the posted turn is self-contained), or always a fresh chat.
   - **Recommendation:** most recent, and a fresh chat only when none exists. The user never has to open it.
4. **Dismiss with a queued launch (not blocking).** The launch proceeds (accepted limit, §6), or Dismiss also pauses the item's queued launches until the sorter looks again.
   - **Recommendation:** accept for now. It is rare and visible, and it needs a new state.

**Assumptions:**
- `[NEEDS CLARIFICATION: the ≥ 80 % target is mine, not the user's]`.
- `[NEEDS CLARIFICATION: count of user holds older than 24 h on the live box today; get it from tracker-holds-gate on a copy before PR A]`.

## 11a. Decisions (user, 14 Dec 2026)

All four open questions were answered with the recommended option, and the spec is approved for design and build.
1. iOS: server plus desktop/web now; a separate small iOS spec on the same contract later.
2. Refresh cap reached: the question stays on the list, with no more bumping and no automatic action.
3. An answer to a Manta-only step is posted to the project's most recently active Manta chat as a self-contained message; a new chat only if none exists.
4. Dismissing the "task wasn't started" question while that task is queued: the task goes ahead and asks again.

## 12. Hand-off

- **Goal:** the user settles tracker questions from Needs you (Answer, Go with recommendation, Dismiss, View item). The answer reaches the owning agent as a fresh task on the item. Stale questions are refreshed (at most twice) or expired with a reason.
- **Must keep:**
  - PR #1921's lapse and re-ask rules;
  - the lead's chat path (`tracker_set ask:null`), unchanged;
  - "never stub a control";
  - no label, step or agent name in tracker product code (`noWorkflowVocabulary.test.mjs`);
  - the user-approved controls only;
  - heavy checks on Freestyle VMs, targeted tests while iterating;
  - modern-web-guidance for the renderer.
- **Acceptance criteria:** AC-1 … AC-14 in §7.
- **Accepted limits:** §6.
- **Order:**
  - PR A (server): §4 and §5, tests in `engine.test.mjs` and `routes`/`agents` tests, and the gate run.
  - PR B (renderer): card and View item.
  - @product-designer first for the card layout (question, three buttons, next line) and the View item dialog: done, see `2026-12-14-needs-you-answer-inline-design.md` and `2026-12-14-needs-you-answer-inline-mockup.html`.
  - @reviewer checks against §7.
