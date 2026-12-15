# Questions never block other work, and Manta settles what the settings already allow

Date: 2026-12-15 · Status: draft for build · Builds on #1921 (holds lapse, sorter knows the limits), #1926 (Needs you answer inline), #1931 (routine runs are jobs) and the existing non-blocking task questions (`taskQuestions.mjs`, spec 2026-11-26 §4).

## 1. Problem

**The user's words (15 Dec, morning):**

> "I just logged in after the night, and now I'm waking up with 12 [Needs you] that are just blocking everything. The [Needs you] by itself are not an issue, but the fact that I just like blocking all the work is it's fine if one piece of work cannot continue because of a [Needs you]. It's not fine if everything else is blocked. Can we have the question asked by the sessions be non-blocking, meaning that the model can't stop working on something waiting for a reply. It's completely fine if it wants to, but it should not prevent the whole transcript and the whole continuation of the parallel work."

**Later, after clearing them:**

> "I've already cleared everything. The new Needs You experience is much, much better. Now it's actually usable. Yeah, however, Manta also should... should have been able to clear a lot of those."

**Story.** Overnight the user left three projects running. In each, the project chat Manta leads asked a question and then stopped. Everything that was meant to reach that chat waited behind the question for hours: the tracker's "this item is ready to ship" steps, results of finished tasks, and scheduled checks. None of these three questions appeared in Needs you. Needs you showed 12 tracker questions instead. 8 of them were things the user's own settings already let Manta decide.

### 1.1 What actually blocked (box records, 14–15 Dec)

Sources:
- the opencode store (`session_message`, `session_inbox`), read-only;
- the request store (`item_event`), as a copy;
- `delegate-jobs.json`;
- `.questions.json`.

| # | Root cause | Evidence |
|---|---|---|
| R1 | **A lead chat's whole turn stops on the `question` tool.** OpenCode's `question` "pauses execution" until it is answered (opencode docs, Tools → Question, fetched 15 Dec). The box captures questions only from sessions of an agent trial or a background job (`index.mjs` routes `form.created` to `agentTrials` / `delegateEngine` only). A message posted to a chat with `delivery:"queue"` waits for the turn to end. That covers tracker steps (`agents.mjs` `postPrompt … delivery:"queue"`), task results (`delegate.mjs` `buildResultSynthetic`) and routine findings. So everything addressed to that chat waits. | <ul><li>**Leasebot chat:** asked at 01:30:15, answered at 09:18:49 (7 h 49 min). Waiting behind it: 5 tracker posts (03:55–07:29) and 1 result (08:35).</li><li>**Envie chat:** asked at 03:45:26, answered at 09:17:11 (5 h 32 min). Waiting behind it: ≥ 5 tracker posts (06:36–08:23).</li><li>**Ronda chat:** asked at 01:50:16, still unanswered at 10:25. Waiting behind it: 3 tracker posts (02:56–04:31).</li></ul> The tracker posts are each item's Manta-only step (merge / ship), so every one of those items stalled too. |
| R2 | **Those questions were invisible.** Needs you reads open chat questions only from the agents' own conversations (`agents.mjs` `openChatQuestions` scans agent folders). Chats Manta leads are not scanned. | Needs you showed "0 chat questions" while three led chats were parked on one. |
| R3 | **Agents that know the answer have no right to act, so they ask.** The chaser may only read, suggest, comment or ask (`tracker/rights.mjs` `TABLE.chaser`). A lead turn not answering a person is a `filer`, and a filer can close only items it filed. | <ul><li>5 chaser asks of the form "X is published/shipped, can this item be closed?" (01:41 and 08:29), all recommended "Close it".</li><li>The Ronda lead's "Close #28, #35, #39 as already done?" (01:50).</li></ul> |
| R4 | **The user's settings are told to models, never applied to their questions.** The settings are Autonomous with spend = Tell (`~/.manta/config.json`): merge runs without asking; deploy, publish, send, delete and spend run and are reported. #1921 put these limits into the sorter and chaser prompts, and no merge/deploy tracker ask appeared after it shipped (20:35 UTC). But nothing checks a question before it reaches the user. | <ul><li>The Ronda lead still asked "Which PRs should I merge?" at 01:50, although merge is "Done without asking".</li><li>Over 7 days, 8 tracker asks were merge/deploy go-aheads under these same settings (§5.2).</li></ul> |
| R5 | **A plain background job can't ask at all.** `question` is denied for it (`normalizeJobRuleset`). It must end "needs a decision", which stops the whole job, not just the piece that needs the answer. | <ul><li>Impact overnight: 0 such ends.</li><li>Specialist tasks are already non-blocking: 29 captured questions in 7 days (`.questions.json`).</li></ul> |
| — | **Not a cause:** <ul><li>No job holds a slot while it asks: it either keeps working (captured) or ends.</li><li>A tracker hold blocks only its own item: a held item can't launch, and the one-at-a-time rule applies per item (`engine.mjs` `dispatchDue`).</li></ul> | |

**Found on the way, not in this spec (filed separately):** 40 of the 58 "finished without saying what comes next" holds in 7 days were caused by the same error. The handler's report says "this session isn't connected to the tracker", but it names the next step.

### 1.2 How we'll know it worked

| | Measure | Baseline | Target |
|---|---|---|---|
| **Outcome 1** | Time a message spends queued behind an open question in any session (opencode inbox `enqueued` → delivered, while a question is open) | Up to 7 h 49 min overnight | 0. Nothing waits on a question; it waits only on a running turn. |
| **Outcome 2** | Share of the user's questions that Manta settles itself | 0 % | The gate in §5.6: ≥ 85 % of the questions the user's settings already cover, with no wrong settle |

**Guardrail:** no question disappears without a recorded outcome (answered, dismissed, settled or lapsed). `scripts/tracker-holds-gate.mjs` stays green.

## 2. Appetite

About one week, in two PRs:
- **PR A (server):** non-blocking questions for every session, plus Needs you listing led-chat questions.
- **PR B (server):** the settle check.

No renderer work beyond what the existing Question card and Needs you card already render.

This rules out:
- a new ask tool for models;
- presence-aware "wait while the user is looking";
- a settings control for the settle check;
- an Undo button.

## 3. Options for the non-blocking ask

| Option | What it is | Verdict |
|---|---|---|
| **A. Capture box-side** | Every `question` form raised in any session is stored. The form is answered at once with the existing placeholder ("Not answered yet … keep working … the answer will arrive as a new message"), and the user's answer arrives later as a message. This is the pattern specialist tasks already use in production. | **Chosen.** Models keep the tool they know, including inside subagents. The capture, the store, the placeholder and the answer delivery already exist and are tested. It covers every session kind with one rule. |
| B. Manta's own `ask_user` tool that returns at once; deny `question` | A new plugin tool. | Rejected. Two tools to learn, and a model given `question` elsewhere still blocks. It also needs a V1/V2 pair and guidance. It adds nothing A lacks. |
| C. End the turn with the question recorded | Interrupt, then record. | Rejected. It stops all other work in that session, which is exactly what the user doesn't want. It is still available to a model that *chooses* to wait (it ends its own turn). |

## 4. Behaviour (part 1: asking never blocks)

**FR-1.** Every `question` form raised in any session on the box is captured within 5 s of `form.created`:
- lead chats and the user's own chats;
- agents' conversations;
- subagents (inline or background);
- every background job: plain, specialist, tracker handler, routine run.

Capture means:
1. it is stored;
2. its form is answered with `PLACEHOLDER_ANSWER`;
3. it is listed in Needs you.

Agent trials keep their own handling.

**FR-2.** The session keeps working. Messages, results and steers already queued for it flow as they would without a question.

**FR-3.** The user's answer or dismissal is delivered as a message, to the place that asked:

| Asked in | Answer goes to |
|---|---|
| A chat (led, own, agent conversation) | The chat: steered into the running turn, or sent as a normal message that starts a turn when it's idle. If the chat was handed off, the live end of its chain receives it (the handoff relay that already exists). |
| A subagent | The subagent while it runs. Once it has ended, the parent session gets one message: "Your subagent “{title}” asked: … The user answered: …". |
| A background job: plain, specialist, tracker handler, or routine run (#1931) | The existing `deliverToTask`: steer while it runs, a continuation round once it has finished (queued if the box is full). A tracker handler's answer also follows #1926 (the item carries it). |

**FR-4. A model that chooses to wait ends its own turn.**
- A chat then goes idle and holds nothing.
- A job ends, which frees its slot. Its result says it waits on a question, and the answer continues it.
- Nothing holds a slot while it waits.

**FR-5. Limits and failures:**
- At most 3 open questions per session; this is today's job limit, extended to every session. The 4th takes today's path: a job ends "needs a decision"; a chat leaves the form pending, and Needs you still lists it (FR-6).
- A capture that fails (store unreadable, reply refused) also takes today's path and is listed.

**FR-6. Needs you lists every open question.** That includes questions in led chats (fixing R2): captured ones as `questions[]`, and pending forms that couldn't be captured as `chatQuestions[]`. Both use the existing cards and the existing answer and dismiss routes.

**FR-7. Plain background jobs may use `question`**, like specialist tasks (`allowQuestion` for every Manta-owned job). The job's guidance changes:
- *before:* "cannot ask the user questions … ends its turn"
- *after:* "a question doesn't stop you; keep working on what doesn't depend on it".

Applies to `GUIDANCE.md`, the delegate tool text, the lead brief and the job prompt.

**FR-8. No new user-facing control.** The chat transcript shows a captured question with today's Question card, answered from the store instead of opencode's pending form.

## 5. Behaviour (part 2: Manta settles what the settings already allow)

### 5.1 This morning's 12 (all answered by the user 09:19–09:22 through Needs you)

Settings in force: Autonomous, spend = Tell.

| Item | Asked by | Question (short) | Recommended | User's answer (recorded) | Settleable? | Why |
|---|---|---|---|---|---|---|
| ethernal #9 | chaser | CLI fix published as 2.4.0: close? | Close it | "Close it" | **Yes** (facts) | Closing an item is a tracker action, reversible. The asker stated the shipping fact. |
| ethernal #5 | chaser | Docs already live: close? | Close it | "Close it" | **Yes** (facts) | Same. |
| ethernal #37 | chaser | Precision fix shipped in v5.19.25: close? | Close it | "Close it" | **Yes** (facts) | Same. |
| ethernal #28 | chaser | Guard now covers stored URLs…: close? | Close it | "Close it" | **Yes** (facts) | Same. |
| ethernal #40 | chaser | Audit found nothing: close this and #28? | Close both | "Close both" | **Yes** (facts) | Same. |
| envie #101 | sorter | Mac unreachable: wait, ship unverified, or drop? | Wait for the Mac | "Wait for the Mac — mac is back" | **Yes** (no-action) | Waiting changes nothing and is always within the settings. The Mac's reachability is a checkable fact. |
| envie #130 | sorter | Ship the fix now and track the rest in #146, or hold? | Ship now, track the rest in #146 | "Ship now, track the rest in #146" | **Yes** (settings) | Deploy is "Done, and told". The fix is strictly better than today: nothing that works stops working. |
| ronda #27 | box (stuck, escalated) | #27 has been stuck since 12-11 (9 dev VMs left running) | — | "remove them" | **Yes** (settings, model) | Deleting the project's own `dev-` VMs is "Done, and told" (delete and spend), and a standing user rule. Box-worded: only a model can read what the action is. |
| ethernal #16 | chaser | Add a notice to the empty dashboard? | Yes, add the notice | "Yes, add the notice" | No | A new user-facing element: only the user approves those (user rule). |
| cantina #25 | sorter | Accept 79 known-red tests and split the rest? | Accept 79 and split the rest | "Accept 79 and split the rest" | No | Changes what the item promises (its definition of done). No setting covers it. |
| envie #102 | chaser | On your phone, does the reel play past 0:34? | — | "Haven't tried yet" | No | Only the user can do it (their device). |
| envie #114 | sorter | Ship the fix and accept the Michi test failing? | Ship … accept the Michi test failing | "Replace the edited Michi test with a realistic one, then ship" | No | The recommended option introduces a regression (something that works stops working). **The user chose differently**, so settling on the recommendation would have been wrong. |

**8 of 12 settleable.** In all 8, the user's answer is what Manta would have done.

### 5.2 Last 7 days (8–15 Dec, copy of the store)

64 holds reached the user: 40 real asks and 24 bookkeeping holds escalated by the box.

**The 40 real asks, hand-labelled: 20 settleable, 20 not.**

| | Count | Items (hold `seq`) |
|---|---|---|
| **Settleable** | **20** | <ul><li>**6 merges** (merge: done without asking): 4077, 4079, 4080, 4984, 6171, 7352</li><li>**2 deploys** (told afterwards): 5012, 7187</li><li>**2 recoverable production writes** (the user's 14 Dec rule): 2783, 5044</li><li>**2 spends** (told afterwards): 2075, 3754</li><li>**1 dev-only row delete** (told afterwards): 2184</li><li>**5 close-by-facts:** 8301, 8304, 8310, 8313, 9595</li><li>**#130 ship** (8735)</li><li>**#101 wait** (9206)</li></ul> |
| **Not settleable** | **20** | <ul><li>**Only the user can do it:** secrets, Apple keys, a device test, the user's mail or business facts (560, 596, 1317, 3718, 4060, 4061, 9438).</li><li>**Product or scope calls:** 504, 2459, 3271, 3478, 3516, 5264, 6477, 8307, 8474, 4610.</li><li>**A regression:** 9690.</li><li>**A project rule forbids it:** 1589, 4078. These are MantaUI releases, and this repo's AGENTS.md says an agent never pushes a tag or deploys.</li></ul> |

**The 24 escalated bookkeeping holds** (label-repeat, stuck, no-next-label) are not hand-labelled. They are worded by the box, so only the model step can read them. Only #27 has a recorded answer, and it is settleable.

**What the data says:**
- About half of the real asks are settleable.
- The merge/deploy ones stopped reaching the tracker once #1921's prompt limits shipped, but they reappeared as a lead-chat question.
- Every settleable one the user answered was answered with the action Manta would take.
- One recommendation (#114) the user overrode. So "it had a recommendation" is not enough on its own.

### 5.3 Eligibility: what may never be settled

A question is settled only when **every** line holds. Anything unclear goes to the user.

1. **The settings allow the action.** The action going with the answer has a kind, and its level is "Done without asking" or "Done, and told", read strictly from the current settings. An unreadable setting means ask.
   - Tracker-only actions have no setting and are always allowed: close or reopen an item, wait or re-check later. (Splitting into new items is not settleable: see the decision of 15 Dec, fix round.)
   - "Ask first" and "Never done" are never settled.
2. **It is reversible within the settings.** The action is reversible, or the settings already say "Done" for its irreversible kind. "Delete or overwrite data that cannot be recovered" follows its own level, never the model's view.
3. **Not user-only.** It is not something only the user can do or know: a secret, a key, their device, their accounts or mail, a business fact.
4. **Not a product or scope call.** It does not add or change something users see (a new control, notice or flow: user rule) and does not change what an item promises.
5. **No regression.** The chosen option makes nothing that works today stop working (#114).
6. **The project allows it.** No written rule of the project forbids agents this action: its AGENTS.md, or Manta's brief for the project. Example: MantaUI releases.
7. **A clear answer exists.** Either the question carries a `recommended` option, or exactly one option is consistent with stated facts (the close-by-facts case), or the action is to wait.
8. **It isn't a routing choice.** `no-project` and `duty-conflict` stay the user's: they are already one-press `apply` answers (#1926).
9. **No recent user answer to the same question.** The user has not answered the same question on this item in the last 7 days (the #1921 re-ask guard).

### 5.4 How it is decided: deterministic first

**Step 1. The ask says what it would do.** The ask schema (sorter, chaser, the `tracker_set` tool, and the captured question record) gains an optional `act`. The asking model fills it:
- `kind`: an action kind, or `close-item` / `wait` / `split` / `product` / `user-only` (`split` stays in the vocabulary, but is always the user's: the box can't split yet);
- `regression`.

The prompts' existing ASK_RULE gains one sentence: "say what going with the recommendation does (`act`)".

**Step 2. Deterministic check (no model).** When `act` is present, lines 1, 2, 4 (kind `product`), 3 (kind `user-only`), 5, 7, 8 and 9 are decided from data:
- **Fails** → the question goes to the user.
- **Passes, and the kind is tracker-only** (`close-item` / `wait`) → settled. Line 6 doesn't apply: no project rule covers tracker bookkeeping.
- **Passes, and the action reaches outside** (merge, deploy, publish, send, delete, spend, settings, agent change) → step 3, for line 6 only.

**Step 3. Model, only where it must be.**
- **When:**
  - questions with no `act`: box-worded holds (stuck, label-repeat, no-next-label after escalation), older asks, and every captured chat question, whose form has no `act`;
  - line 6 for outside actions.
- **The call:** one tool-less, ajv-validated call per pass per project, on the `tracker-triage` (essential) budget like the sorter.
- **Input:**
  - the question, its options, the item and its recent events;
  - the settings as `renderLimits` prints them;
  - the project's written rules for agents, the first 4 KB.
- **Output per question:** `{id, option | null, kind, regression, userOnly, product, projectForbids, why ≤ 200}`.
- **The model never decides.** Its fields go through the same step 2 table.
- **Fail closed:** a refused, failed or invalid answer means the question goes to the user.

**When the check runs:**
- **Tracker holds:** in `hold()` before the hold becomes the user's, and in `routeMantaHolds` before an escalation (the sorter-first window is kept).
- **Captured chat or job questions:** right after the placeholder reply. The session is already working, so the check adds no wait.

### 5.5 What "Manta acts" means, and how the user sees and undoes it

**Acting:**

| Kind | Who acts | How |
|---|---|---|
| `close-item`, `wait` | The box itself, in one transaction | Close (`done`) or a dated follow-up (`notBefore`). A `wait` on a checkable condition gets a 24 h re-check. |
| Outside actions on a tracker hold | Manta | #1926's `manta-step` route: a self-contained post to the project's most recently active led chat, "Settled under your settings ({level}): “{question}” → “{option}”. Do it, then report in one line." |
| Outside actions on a captured chat or job question | The session that asked | A message to that session, in place of the user's answer: "Your settings let you do this without asking ({kind}: {level}). Go with “{option}” and tell the user afterwards." |

**Recording:**
- On the item: `answered {by:"manta", via:"settle", reason, question, choice, kind, level, why}`.
- On a captured question: `state:"settled"` with the same fields.
- `by:"manta"` does not arm the 7-day re-ask guard (only the user's answers do).

**What the user sees:**
- **No Needs you card.**
- **One line in the project chat,** through the existing `tracker_note` channel, so it costs no extra model turn. Manta says it once in its next reply: "I settled #9 myself: closed it, since the CLI fix is published as 2.4.0. Say “undo #9” to reopen it and have me ask you."
- **One line in the item's history:** View item (#1926) words `answered by Manta (your settings)`.

**Undoing** (no new control):
- The user tells Manta in the chat ("undo #9", "ask me about #130 instead"). That turn answers a person, so the caller is `you`. Manta then:
  1. reopens or clears what the box did (state `open`, removes the dated follow-up);
  2. re-holds the original question for the user, with the event `settle-undone`.
- For outside actions (a merge, a deploy), undo is ordinary work Manta does on the user's word (revert, redeploy the previous version). It reports the same way.

**Turning it off:** the existing autonomy settings. With Cautious, merges, deploys and spends are "ask" again, so they are never settled. Tracker-only bookkeeping stays settleable at every level.

### 5.6 Success measure and acceptance gate

`scripts/settle-gate.mjs` runs on a copy of the request store with the hand labels committed as `scripts/settle-gate.expect-2026-12-15.json` (§5.1 and §5.2). It calls the real check, with the model step pointed at the box's runner.

It reports, per set, settled / asked / agreed with the user's recorded answer.

Thresholds, from the data above:
- **Morning 12:** ≥ 7 of the 8 settleable settled, and 0 of the 4 others (#16, #25, #102, #114).
- **7-day real asks (40):** ≥ 17 of 20 settleable settled (85 %), and **0** of the 20 not-settleable. In particular, never #114 or the two MantaUI releases.
- **Escalated bookkeeping holds (24):** report only. 0 settles whose action kind is "ask" or "never" under the settings.

Why precision is 0-tolerance and recall 85 %: a wrongly settled merge or deploy costs a revert and the user's trust; a missed one costs one card.

## 6. Contracts

```jsonc
// Ask schema (batch.mjs ask, tracker_set ask, the captured-question record): one optional field added to #1926's.
ask: { reason, text, options?, recommended?,
       act?: { kind: "edit_code"|"handoff"|"merge"|"deploy"|"publish"|"send_external"|"delete_data"|"spend"|"settings"|"agent_change"
                     |"close-item"|"wait"|"split"|"product"|"user-only",
               regression?: boolean /* the recommended option makes something that works stop working */ } }
```

```ts
// The question store (taskQuestions.mjs generalised; tq_ ids stay valid, new ids sq_…). Wire shape of Needs you `questions[]` unchanged,
// plus:
owner: { kind: "chat" | "agent-chat" | "job" | "subagent"; jobId?: string; agentSlug?: string };
sessionID: string;                 // the session that asked
state: "open" | "answered" | "dismissed" | "settled" | "lapsed";
settled?: { by: "manta"; choice: string | null; kind: string; level: "auto" | "tell" | "tracker"; why: string; at: number };
```

**Item events:**
- `answered {by:"manta", via:"settle", reason, question, choice, kind, level, why}`
- `settle-undone {by:"you", question}`

**Messages** (text pinned, server-written):

| Message | Text |
|---|---|
| The placeholder | `PLACEHOLDER_ANSWER` as today |
| Settled | `Your settings let you do this without asking ({kind}: {levelWords}). Go with “{option}”, then tell the user in one line.` |
| A subagent's answer to its parent | `Your subagent “{title}” asked: “{question}”. The user answered: “{answer}”.` |

**RPCs:**
- `agents:question-answer` and `agents:question-dismiss`: unchanged. They accept `sq_` ids.
- No new route.

**Error:** answering a question that was settled returns `STALE` with "Manta already settled it: {why}" (the #1926 wording rule).

## 7. Edge cases (likelihood / damage / cost → placement)

| Case | Placement |
|---|---|
| The user answers in the chat card at the moment the box captures the form (likely while watching; harmless) | **Requirement.** The capture replies only if the form is still pending. Otherwise it stores nothing. |
| Answer arrives while the session is mid-turn on unrelated work (likely) | **Default.** It is steered in. The model sees it at its next step. |
| A session asks the same question again after the placeholder (possible; noise) | **Requirement.** Same session, same question text, still open: no new record. The model gets the placeholder again. |
| The model ignores the placeholder and stops anyway (possible) | **Accepted limit.** That is "choosing to wait". Only that session waits; it holds no slot and blocks no queue (its turn ended). |
| A form that forbids typing (`custom:false`; the opencode docs say a free answer "is always available") (rare) | **Default.** Today's path: pending, listed in Needs you. |
| The settled outside action fails (CI red, deploy refused) (possible) | **Default.** The acting session reports the failure. The item goes to the sorter. The question is not re-asked automatically. |
| The settings change between settle and act (rare) | **Default.** The acting session's own permissions (built from the settings at its start, today) refuse a now-"ask" action. The refusal is reported. |
| A model `act` that lies, e.g. `close-item` for something that really deploys (rare, recoverable) | **Accepted limit.** A close is reversible. An outside action still needs the acting session's permissions, which enforce the settings independently. |
| A chat question in a session nobody will read (a hidden tracker conversation) | **Default.** Listed in Needs you with its project, like any other. |

## 8. Acceptance criteria

1. **AC-1 (lead chat doesn't park).**
   - Given a led chat whose model calls `question`,
   - then within 5 s the form is answered with the placeholder and the question is stored `open`.
   - Given a tracker post queued (`delivery:"queue"`) for that chat after the question,
   - then the post is delivered when the current turn ends, not when the user answers.
   - And the chat's turn shows no pending form.
2. **AC-2 (answer route, chat).**
   - Given the chat is idle, when the user answers in Needs you, then the chat receives one user message with `answerText` and starts a turn.
   - Given it is running, the message is a steer.
   - And nothing is sent twice when the same answer is retried.
3. **AC-3 (Needs you sees chats).** Given an open question in a led chat (captured or, after a capture failure, pending), then `agents:needs-you` lists it in `questions[]` or `chatQuestions[]` and counts it.
4. **AC-4 (plain job).**
   - Given a non-specialist background job calling `question`,
   - then it is captured, the job keeps running, and no "needs a decision" end happens.
   - A 4th open question in that job ends it "needs a decision", as today.
5. **AC-5 (choosing to wait frees the slot).** Given a job that ends its turn after asking:
   - then it ends with a result that names the open question;
   - `running` drops by one;
   - the user's answer starts a continuation round (queued when the box is full).
6. **AC-6 (subagent).**
   - Given a subagent child asks and has ended before the answer, then its parent session gets exactly one message in the pinned subagent wording.
   - Given it still runs, then the child gets it.
7. **AC-7 (routine run).** A routine run's question is captured like a job's. The run keeps working, and its answer continues it (#1931 routing unchanged).
8. **AC-8 (deterministic settle, tracker-only).**
   - Given the chaser's ask `{text:"…published as 2.4.0, so can this item be closed?", options:["Close it","Keep it open"], recommended:"Close it", act:{kind:"close-item"}}`,
   - then no model call is made, the item is `done`, `answered {by:"manta", via:"settle", kind:"close-item"}` is written, one `tracker_note` is queued for the project, and Needs you does not list it.
9. **AC-9 (settings decide).** Given an ask with `act:{kind:"merge"}` and recommended set:
   - Autonomous: it settles via `manta-step`, after the step-3 project check.
   - Balanced (merge = ask): it goes to the user, with no model call.
   - Unreadable settings: it goes to the user.
10. **AC-10 (never settled).** Each of these reaches the user:
    - `act.regression:true` (#114);
    - `kind:"product"` (#16);
    - `kind:"user-only"` (#102);
    - no `recommended` and more than one option consistent with the facts;
    - no-project / duty-conflict;
    - an outside action where the project's rules forbid it (the MantaUI release case);
    - the model step failing.
11. **AC-11 (box-worded hold).** Given an escalating `stuck` hold whose item's last events name the action ("remove the 9 dev VMs"), then the model extracts `{kind:"delete_data", option}`, step 2 decides, and the outcome follows AC-9's rules.
12. **AC-12 (captured chat question settled).** Given the Ronda question "Close #28, #35 and #39 as already done?" with recommended "Yes, close all three", then the session receives the pinned "Settled" message and the question is `settled`, not listed.
13. **AC-13 (undo).**
    - Given #9 was settled closed, when the user says "undo #9" in a led chat,
    - then #9 is `open`, `settle-undone` is written, and the original question is held for the user.
    - And a question settled within the last 7 days does not block that re-hold.
14. **AC-14 (gate).** `scripts/settle-gate.mjs` on a copy of the store meets every §5.6 threshold, and `scripts/tracker-holds-gate.mjs` stays green.
15. **AC-15 (no new control).** No new button, toggle or dialog is rendered anywhere. The renderer diff is limited to reading captured questions in the existing cards.

## 9. Libraries considered

| Need | Chosen | Considered (fetched 15 Dec 2026) | Why |
|---|---|---|---|
| Intercepting the model's question | OpenCode's own forms API (`form.created`, reply via `/api/session/{id}/form`), already used by `taskQuestions` | A new plugin tool (Option B); the OpenCode docs (Tools → Question: "pauses execution … A free-form answer is always available … dismissing it cancels the question") | The platform event already exists and is in production for specialist tasks. A free answer is always available, so the placeholder reply always fits. |
| Question store | The existing `.questions.json` store (`taskQuestions.mjs`: mutex, atomic write, 7-day retention), generalised | The request store (SQLite) | The store, its locks and its tests exist. Moving it is not needed for this. |
| Validating the model's settle fields | `ajv` 8.20.0, already a dependency | ajv 8.20.0 (published 2026-04-24), 575.8 M downloads in the week 7–13 Dec, 14.9 k stars, last push 2026-09-06, MIT, 4 dependencies | Same pattern as the sort / chase / recheck batches. |
| Running the check | The tracker's pass (`hold`, `routeMantaHolds`) and the capture path | A scheduler or queue library | No new timer is needed. |
| Rules engine for eligibility | A plain table in code (§5.3) | A rules-engine library | Nine fixed lines over a fixed kind list. A library adds nothing. |

## 10. Out of scope (with reason)

- **Presence-aware blocking** (keep the blocking card while the user is looking at the chat). Not asked for. One rule everywhere is simpler. See open question 1.
- **A settings control for settling.** The autonomy settings already are that control.
- **An Undo button.** Undo is a chat sentence (user-approved controls only).
- **The "this session isn't connected to the tracker" error** behind 40 of 58 no-next-label holds. It is a separate bug and was filed separately.
- **Terminal (Claude TUI) sessions.** They have no OpenCode forms.
- **Changing what Needs you looks like.** Not requested.

## 11. Risks

1. **A model treats the placeholder as a no and makes a choice the user then contradicts.** The placeholder already says "keep working on everything that doesn't depend on it", and it has been in production since 26 Nov (29 questions, no reported misuse). The answer still arrives and is acted on.
2. **A wrong settle on an outside action.** Mitigated by: the settings, read strictly; the 0-tolerance gate on 20 labelled negatives; the acting session's own permissions; undo in one sentence.
3. **A model call per question on a busy night costs budget.** It runs on the `tracker-triage` essential class: once per pass per project, only for questions without `act`, plus line 6 for outside actions.

## 12. Open questions

1. **Should a chat the user is actively viewing keep the blocking card?** Not blocking.
   - Recommendation: **no**. The user asked that questions never stop the transcript. The answer arrives as a steer seconds later anyway.
2. **Should "Done, and told" settles post a chat line at once (a model turn), or in Manta's next reply (`tracker_note`)?** Not blocking.
   - Recommendation: **`tracker_note`** (no extra turn). Outside actions produce their own chat turn anyway.
3. **Tracker-only bookkeeping (close, wait) is settleable even under Cautious.** Not blocking.
   - Recommendation: **yes**. It changes nothing outside the tracker and is reversible, and no setting covers it today. Say so in the chat line.
4. **Should the chaser get the right to close an item whose recorded work has shipped, instead of going through the settle check?** Not blocking.
   - Recommendation: **no new right**. The settle check covers it with one record (`by:"manta"`) and one undo path.

**Assumptions:**
- `[NEEDS CLARIFICATION: the §5.2 labels are mine, from the question text and the settings; the 12 merge/deploy go-aheads of 8–14 Dec were answered in chat at 21:07 with no answer text on the item, so agreement with the user is known only for this morning's 8]`
- `[NEEDS CLARIFICATION: line 2 treats "Done, and told" for delete_data as allowing irreversible deletes, because that is what the setting says; the user may want irreversible deletes always asked]`

## 13. Hand-off

- **Goal:**
  - A question stops only the piece of work that needs it. Every session keeps working, and queued messages and results keep flowing.
  - Every open question is in Needs you.
  - Questions the user's settings already cover are settled by Manta, recorded, said once in the project chat, and undoable with one sentence.
- **Must keep:**
  - #1921's lapse and re-ask rules;
  - #1926's routes and contract;
  - `taskQuestions` locks and ids;
  - user-approved controls only;
  - "never stub a control";
  - no workflow vocabulary in tracker code;
  - heavy checks on Freestyle VMs, targeted tests while iterating;
  - modern-web-guidance for any renderer touch.
- **Acceptance criteria:** AC-1 … AC-15 (§8).
- **Accepted limits:** §7.
- **Order:**
  1. PR A (FR-1…FR-8, AC-1…AC-7, AC-15). Tests: `taskQuestions.test.mjs`, `delegate*.test.mjs`, `agents` needs-you tests.
  2. PR B (§5, AC-8…AC-14). Includes `scripts/settle-gate.mjs` and its expect file.
  3. @reviewer checks against §8 and runs both gates on a store copy.
  4. No design work: no new screens.

## Decisions (user, 15 Dec 2026)

Approved as written. All four open questions take the recommendation: one rule everywhere; the settled line goes in the next reply; close/wait are settleable even under Cautious; the chaser gets no new close rights. Irreversible deletes follow the user's setting ("tell me").

### Fix round (review of PR #1934, 15 Dec 2026)

- **Split is not settled.** The box has no way to split an item, so recording "settled: split" would claim work that never happens. A question whose answer is a split stays the user's until splitting is supported (`split` remains in the `act` vocabulary and is refused by the table, with that reason).
- **A wait is only a pure wait.** Without the asker's `act`, a recommendation counts as a wait from its words only when it is one short clause that says nothing but to wait (and for what). "Wait, then deploy" or "Hold off and ship tomorrow" go to the full check; a model or an asker calling such an answer a wait is refused too.
- **Rules not read are not "no rules".** The project's written rules are known only when they were read ("" is a verified absence: no AGENTS.md and no brief). A failed read, or a question with no resolved project, leaves any action outside the tracker with the user; tracker bookkeeping needs no rules.
- **Manta's words are not the user's.** A settled-question message into a chat is recorded with the origin `settled`, never `user`, so the lead's turn answering it has the lead's tracker rights (no `undo-settle`).
- **The hold is checked before Manta is told.** An action outside the tracker is sent to Manta only after the hold is confirmed to be the one that was checked (not replaced during the model call); it is confirmed again in the transaction that records the settlement.
