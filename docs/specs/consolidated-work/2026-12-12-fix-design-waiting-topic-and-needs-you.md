# Fix design: the envie "waiting" topic and the Needs-you pile (2026-12-12)

Reviewed: running box tree `/mnt/HC_Volume_105783934/relocated/bui-server` at `c391c0a7` (= main, server restarted 16:27 CET),
live stores read-only (`~/.manta/topics/state.sqlite`, `~/.manta/delegate-jobs.json`, `~/.manta/agents/.questions.json`,
`~/.manta/agents/.changes.json`, `~/.manta/requests/state.sqlite`, opencode-v2.db read-only). No RPC call (box token not readable
from this job), so topic status was recomputed from the same facts the box uses.

**Choice:** two small box-side fixes, no new control. (1) A topic waits on the person for an ended task only by the SAME rule
Needs you uses, and its "waiting" line names the task and what it needs. (2) A task's open question is retired when the task it
belongs to no longer exists, and an open question no longer lives forever.

## Problem 1 — the envie topic that says "waiting"

**Which topic (CONFIRMED).** "Add to the rethink: caption already gives the address" (`top_ae2c772b…`, envie). At 15:28 UTC the
user typed into that topic "What is waiting on me here?" and at 15:30 "the topic that starts with add to the rethink shows that
there is something waiting" (opencode-v2.db messages `msg_af4eaf16…`, `msg_c046b324…`).

**What makes it waiting (CONFIRMED).** Its only work is Dev's task "Simplify menu identity: model-cited address checked by…"
(`job_e5afa0bb…`), finished **9 Dec 16:07 UTC**, status `done`, `endedBlocked: true`, **no decision question** (`decision.questions`
empty). Its report ends "For @tech-lead: obtain publisher or provider evidence … or explicitly resolve the conflict". Topics read
any `endedBlocked` as "blocked" (`topics/unitPlan.mjs:89` `workOutcome`, used at `topics/core.mjs:188`), and a blocked outcome
**never expires** (`topics/status.mjs:35,40-46`). So the topic has said "Waiting on you" for three days and will forever.

**It is stale by the box's own rule.** Needs you already refuses exactly this case: a task counts as an open decision only if it
ended blocked **with a question**, was not marked Done and was not continued (`agents.mjs:6926` `isOpenDecision`, #1789
"blocked-without-question is not a decision"). The same job is NOT in Needs you today. Two rules for one fact.

**Why the UI is unclear (CONFIRMED).** The card's line is built from `topics/core.mjs:198-210`: a failed/stopped/blocked task gets
the fixed text "The last piece of work didn't finish" (`WAITING_TEXT.failed`, `core.mjs:19-25`). The card shows
"Waiting on you · The last piece of work didn't finish" (`renderer/topics/TopicCard.tsx:85-88`), while the only place the task
appears is inside the closed "Agent work · 1" fold, where its row says **"Finished"** (`model.ts:148-162`). So the card contradicts
itself, names nothing, and the actual ask (addressed to the tech lead, not the user) is two folds deep in "Result". The contract
already allows a specific line: `TopicWaiting.text` "one line, plain, ≤ 160 chars" (`phase-3-4-contract.md:39-43`); the box just
never fills it for work.

**Neighbours (same class, live today).** Across all open topics, 4 of 37 with tasks have a "bad" last task: the blocked one above,
and three **never-started** launches (envie "Reel processing pipeline…" 11 Dec, leasebot "Verify Stripe key permissions…" 11 Dec,
envie "Try it quotes…" today 15:23 UTC: "The task's session was never created; nothing was started"). Those count as
"didn't finish" and say nothing about the fact that nothing ran. They expire once the chat is seen (#1894), so they are a wording
problem, not a stuck state.

**Latent resurfacing path (HYPOTHESIS, follow-up).** A topic's tasks are read from the jobs store by id; on this box finished tasks
are pruned within hours (50 terminal records, `delegate.mjs:2297-2307`; 50 of the 56 envie topic→task links already point at
pruned records). When a topic's newest task is pruned, an older failed/blocked one becomes "the last piece of work" and the topic
can flip back to waiting. Fix 1 removes the never-expiring blocked case; the general fix (record each task's outcome in the topics
store when it ends) is filed as a follow-up, not in this brief.

## Problem 2 — the Needs-you pile

**What is in it now (CONFIRMED from the stores; agents' own-conversation questions not checked, see Unverified).** Nothing is
labelled "expired": `.changes.json` holds 0 pending and 0 expired changes, and no task ends as an open decision.

| Kind | Count | Ages (as of 15:34 UTC) | State |
|---|---|---|---|
| "Open question · keeps working" (task questions) | 5 | 5.5 h – 20 h | **all 5 dead**: their tasks no longer exist |
| Tracker: "user-visible" / "scope" (an agent asks your OK) | 5 | 0.2 – 1.6 d | live |
| Tracker: "stuck", "label-repeat", "no-next-label" (the tracker's own bookkeeping) | 9 | 0.2 – 0.9 d | live, not resolved since |

The 5 open questions (envie SSH tunnel on port 2222; leasebot late fees; leasebot expenses Q1; mantaui topic count #30; ethernal
BuildBear) were asked by background tasks between 11 Dec 19:30 and 12 Dec 10:07 UTC. **None of their tasks is in the jobs store any
more** (ids grepped in `delegate-jobs.json`: absent). Those tasks ended, went on with their recommended option and reported to the
chat that asked for them ("Waiting for the user's answer to …"), so in practice the question was settled there; nothing ever
closes the question itself.

**Root cause (CONFIRMED).** In `taskQuestions.mjs` an `open` question is "live" (`:57` `isLive`) and live questions are **never
pruned** (`:136`); `listOpen` (`:413`) returns every open one, with no check of its task. The task record, meanwhile, is pruned on a
busy box within hours. Result: every unanswered task question stays in Needs you forever, and its two controls are dead: Answer
fails with "That task no longer exists; ask in a chat instead" (spec 2026-11-26 §4.2 step 2), and "Open session" opens nothing.
That is the "tons of things I've never seen, maybe resolved automatically" and the "we are back with" (they accumulate; a later
look always finds more).

**Was it a recent change? (CONFIRMED no.)** Every item predates today's 11:42/11:45/16:27 restarts and the topic re-sort; nothing
was re-created after them (newest hold `since` = 10:14 UTC). #1883 (agents/routines close the items they filed) only adds a way to
close tracker items; it does not touch task questions. The pile is accumulation, not resurfacing.

**Tracker holds.** The 14 holds have had no event since they were placed and no linked work since, so I can't show any is resolved;
they are real per the tracker's rules. 9 of them are the tracker asking about its own process ("needs build came back a third
time", "the handler finished without saying what comes next", "stuck since 9 Dec"). Whether those belong in the user's Needs you is
a product question, listed under Decisions, not built here.

## Options

| Option | Right on failing + neighbours | Cost | Fit | Build / run | Verdict |
|---|---|---|---|---|---|
| **A. Topics use Needs-you's open-decision rule + a specific waiting line; questions retired when their task is gone, open ones lapse after 7 days** | Fixes the envie topic and every blocked-without-question task; names failed / never-started tasks; empties the 5 dead questions and any future one | None (in-memory reads already done) | One shared predicate, existing contract field, existing sweep | S–M; no new store, no control | **Chosen** |
| B. Keep a finished task's record while it has an open question (retention exception) | Keeps answers possible for up to 7 days, but the pile stays: nothing ever closes an unanswered question | Records grow by ≤ 3 per task | Touches delegate retention, shared by Fleet / topics | M | Rejected as the fix; a decision for later (see Decisions) |
| C. Renderer-only: open the Agent work fold when waiting, hide dead questions client-side | Hides symptoms; topic still waits forever, Needs-you count (sidebar, Fleet) still wrong | None | Two sources of truth | S | Rejected |

## Choice and why
A fixes the class at its source: one rule for "an ended task waits on you" (Needs you's, already reviewed in #1789), one line that
says what, and a question that can no longer be answered stops being shown. B and C either keep the pile or hide it in one screen.

## Build brief for @dev — Fix 1: a topic waits on an ended task only when that task really asks you, and says what

Branch from main. Heavy checks on Freestyle (`fs-run.sh` / `ronda-verify.sh` rule in the box AGENTS.md); while iterating run only
the related tests, the full check once at the end. No new control, setting or workflow step (user rule: anything extra needs the
user's approval first; a reviewer treats one as blocking).

- **One predicate.** Move `isOpenDecision` (+ `decisionQuestionsOf`) out of `src/server/agents.mjs:6919-6926` into a small pure
  module (e.g. `src/server/openDecision.mjs`: `isOpenDecision(job, reviewedSet)`), used by agents.mjs unchanged in behaviour and
  handed to the topics engine through its deps in `index.mjs` (topics must not read `.fleet.json` itself; inject
  `isOpenDecision(job)` already bound to the reviewed set, read the same way Needs you reads it).
- **Topic status** (`src/server/topics/core.mjs:184-188`, `unitPlan.mjs:89` stays for the planner): the last ended task's outcome
  is `blocked` only when `isOpenDecision(job)` is true; a task that ended blocked with no question, or was marked Done in Needs
  you, counts as an ordinary end (`ok`). Status rules in `status.mjs` do not change.
- **The waiting line** (`core.mjs:198-210`), clipped to 160 chars, the task's display title in quotes:
  - open decision → `"<title>" needs your decision: <first question>`
  - failed → `"<title>" didn't finish: <first line of job.error>`; never-started (`endReason === "never-started"`) →
    `"<title>" never started — nothing ran`
  - stopped → `"<title>" was stopped`
  - question / permission from a task session → `"<title>" is asking you something` / `… needs your OK`; from the chat itself keep
    today's text.
  Add `workKey` (the job id) to `TopicWaiting` as an optional field (`src/shared/topicsWire.ts` + contract doc), so the work row it
  names can be marked; renderer: in `TopicCard.tsx` the named row carries `data-waiting="true"` and the same "att" dot colour as the
  topic. No new button, no fold opened automatically (that would be a behaviour change to propose to the user, not to ship).
- **No workflow words** in the new text (`requests/noWorkflowVocabulary.test.mjs` scans `topics/`); the words come from the job.
- **Tests** (`src/server/topics/status.test.mjs`, `core`/`liveKit` tests, `agents` Needs-you tests stay green):
  1. Trigger: a topic whose only task ended `done` + `endedBlocked` + no questions → status `open`/`done`, not `waiting`.
  2. Independent case (not the trigger): a task ended blocked WITH a decision question → `waiting`, line names the question; after
     it is marked reviewed (Needs you "Done") → not waiting. Same predicate result as `needsYou()` for both jobs.
  3. A never-started failure → line says "never started — nothing ran"; a failed one quotes its error's first line; both still
     expire after the chat is seen (#1894 rule unchanged).
  4. Renderer: `TopicCards.test.tsx` — the status line shows the box's text; the named work row has `data-waiting`.
- **Corpus gate** (`scripts/topic-waiting-gate.mjs`, read-only, on COPIES of `topics/state.sqlite`, `delegate-jobs.json`,
  `agents/.fleet.json` in a scratch folder): print, for every open topic on the box, status + waiting line before and after.
  Must change: envie `top_ae2c772b…` leaves "waiting". Must not change: every other topic's status (today: the three never-started
  topics keep their status, only their line changes). Commit the report beside this note.
- **Done when:** tests + typecheck green, gate report committed and matching the above, no new control.
- **Size:** M.

## Build brief for @dev — Fix 2: a task's open question leaves Needs you when its task is gone, and never stays forever

Same rules as above (Freestyle, targeted tests, no new control).

- **Retire on a gone task** (`src/server/taskQuestions.mjs`, inside `sweep()` and once at boot, which already runs before the first
  tick): with the jobs read the sweep already does (`delegate.loadRecords`), an `open` question whose `rootJobId` has no record at
  all (no round with that root) and that is not `delivering` / `continue-pending` becomes `state: "lapsed"` with
  `lapsedAt` and `error: "Its task no longer exists"`, under the store mutex, one `hint()` each. A read that fails (`records ===
  null`) retires nothing (unknown proves nothing). Never retire on a task that still exists (finished or not: the design says the
  answer continues it).
- **Age limit:** an `open` question older than `KEEP_MS` (7 days) also lapses (today an open question is kept forever, `:57/:136`).
- `lapsed` is not live: `prune` drops it after `KEEP_MS` like answered ones; `listOpen` never returns it; `answer` /
  `dismiss` on a lapsed id refuse with its error sentence (same shape as `failed`, `:324`). Wire type gains `"lapsed"`
  (`src/shared/types.ts:4476` `TaskQuestionState`).
- **Renderer:** nothing new; Needs you and the chat already list only `listOpen`. If a lapsed question is on screen when the hint
  arrives, the item disappears on re-read like an answered one (existing path).
- **Tests** (`src/server/taskQuestions.test.mjs`):
  1. Trigger: open question, no job record with its root → lapsed after one sweep; not in `listOpen`; answering it refuses with the
     sentence.
  2. Independent case: open question whose task FINISHED but still exists → stays open; answering continues the task (existing
     test must stay green).
  3. Unreadable jobs store → nothing lapses. 4. 8-day-old open question → lapsed. 5. `delivering` / `continue-pending` → untouched.
- **Corpus gate:** run the sweep against copies of `.questions.json` + `delegate-jobs.json` in a scratch state home: the 5 open
  questions today (`tq_00654da6…`, `tq_cf3d70f9…`, `tq_6ba09b24…`, `tq_4627921e…`, `tq_3e90db65…`) lapse; the 10 answered /
  dismissed ones are unchanged. Commit the before/after list.
- **Done when:** tests green, gate list committed, Needs-you count on the copy drops by exactly 5.
- **Size:** S.

**When @dev returns either branch, send it to @tech-lead for owner review** (I re-run the corpus gate myself before signing off).

**Live check after merge + server restart (the lead runs it, read-only):** the envie topic "Add to the rethink…" no longer shows
Waiting on you; any topic still waiting names its task in the line; `.questions.json` has 0 `open` questions whose task is absent
from `delegate-jobs.json`; Needs you no longer lists the 5 questions above.

## One-off cleanup
None needed, and none recommended: topic status is computed on read (Fix 1 changes it at the next read, nothing is stored), and
Fix 2's boot pass retires the 5 dead questions on the first start of the new server. Editing `.questions.json` by hand while the
server runs would race its in-process mutex. If the user wants them gone before the release, the safe interim action is pressing
Dismiss on each in Needs you (Dismiss works on a question whose task is gone: it only marks it, `taskQuestions.mjs:380-389`).

## Decisions for the user (recommendation first)
1. **Should a task's question also leave Needs you once its task has finished?** Today, answering a finished task's question
   continues that task, so it stays until answered (and with Fix 2, until the task record is gone or 7 days pass). Recommended:
   keep that (no change), since Fix 2 already removes the ones nothing can act on; the alternative is to drop it the moment the task
   finishes on its recommended option.
2. **Should the tracker's own bookkeeping holds ("stuck", "came back a third time", "finished without saying what comes next") be in
   Needs you?** 9 of the 14 items today are those. Recommended: keep them out of Needs you and hand them to Manta (the lead) as
   tracker notes; only an agent's explicit "OK to …?" stays. This changes what the user is shown, so it needs your yes before it is
   specced.
3. Not built and not proposed: opening the topic card's work fold automatically when it waits. Say if you want it.

## Unverified
- Open questions in agents' own conversations (Needs you "chat-question"): need opencode's live forms; not read from this job.
- Exactly which topics the user saw as waiting before 15:31 UTC: the "Try it" never-started topic was also waiting from 15:23 until
  the chat was seen (last seen 15:31:59 UTC); the user named the "Add to the rethink" one.
- Whether any of the 14 tracker holds was settled outside the tracker (e.g. in a chat) without clearing the hold.
