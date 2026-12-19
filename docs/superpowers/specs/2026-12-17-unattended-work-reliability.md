# Unattended work keeps going: platform supervision, not another agent

Date: 2026-12-17 (rev. 2, after the user's decisions) · Status: root-cause spec, no code · Author: @tech-lead · Builds on #1934 (questions never stop a session), #1921/#1926 (Needs you), #1687 (job liveness), #1690 (background budget), #1575/#1586/#1666 (seats), BET-1047/1048 (usage-stopped record and resume).

## 1. Problem

**The user's words (17 Dec, morning):**

> "It was supposed to run all night. A question was asked, it failed, and it blocked everything. How can we fix this? Like, Manta is supposed to be the agent driving things properly, or we have a delivery lead agent too. How do we fix this in a reliable, scalable way for all users?"

**Outcome wanted.** A night of unattended work on any box keeps moving when one model's plan runs out, when the box's processes hiccup, or when a lead asks a question. Work stops only for what genuinely needs the user, and the user sees each such stop once, in the morning, in the places they already look.

**Main trade-off.** The platform never chooses a model for the team (the user's decision, §5). It makes sure the lead that does choose is told, and is awake to act, and it stops retrying what cannot succeed before a known reset time.

Times below are box-local (Paris, UTC+1). The opencode store keeps UTC, one hour earlier; the lead's brief quoted UTC.

## 2. Timeline of the night (Envie, 16 → 17 Dec), with evidence

Sources, all read-only:
- the opencode store `~/.local/share/opencode/opencode-v2.db` (`session_v2`, `session_message`);
- opencode's own log `~/.local/share/opencode/log/opencode.log`;
- `journalctl --user -u manta-server` and `-u opencode-serve`;
- the request store `~/.manta/requests/state.sqlite` (`dispatch`, `item`, `tracker_wait`);
- `~/.manta/usage-stopped.json`, `~/.manta/background-budget.json`, `~/.manta/accounts.json`, `~/.manta/handoffs.json`, `~/.manta/delegate-liveness.jsonl`;
- the live install's reflog (`/mnt/HC_Volume_105783934/relocated/bui-server`).

| Time | What happened | Evidence |
|---|---|---|
| Since 15 Dec 18:43 | Tracker tasks for @dev and @reviewer, both pinned to OpenAI models on the box's one Codex seat, stop being launched. The background budget answers "exhausted" for the Codex window. By the morning, **92 rows wait** across 5 projects (Envie 26, MantaUI 16, Cantina 17, Leasebot 15, Ronda 15): 76 for @dev, 16 for @reviewer. Nothing tells the user it is a plan limit with a known reset. | `tracker_wait`: kind `budget`, reason "The background budget says to wait (exhausted)", earliest `since` 15 Dec 17:43 UTC. `background-budget.json`: `codex:session` has `hit100At` set. Claude windows are at 0 %. |
| 16 Dec 13:16 → 17 Dec 06:21 | Tracker "needs build" tasks that bypass the budget gate still launch @dev on `openai/gpt-6.2-sol`. **53 Envie handler sessions** across 14 items each fail in 1–60 s with `provider.quota` "The usage limit has been reached". The 429 body carries `resets_at` = 21 Dec 23:02 and `resets_in_seconds` ≈ 4.7 days. Each item is relaunched after 15, 45 and 120 min on the same model, then held. **13 Envie items** end up as separate Needs-you holds with the same sentence. Box-wide, 112 GPT-6 sessions failed the same way in that window (Envie, Ronda, Cantina, Leasebot, MantaUI). | `session_v2` where `directory like '%envie-needs-build%'` and `idle_outcome='failed'` since 16 Dec. `session_message` idle error `provider.quota`, header `X-Codex-Primary-Used-Percent: 100`. Item #186 (`itm_e5ade287…`): 4 dispatch rows. Holds: "The task for "needs build" on #N stopped 4 times (tried again 3 times), the last time because: The usage limit has been reached" on #13, #152, #171, #176–#181, #186 and others. |
| — | None of those failures reaches the "stopped by plan limit" record. | `usage-stopped.json` holds 3 records box-wide, none of them a handler. |
| 02:16 | The lead hands #182–#184 to @dev. The task fails in 17 s on the Codex limit. The lead is awake in its turn, so it relaunches on Sonnet by hand at 02:17, and that build succeeds at 03:29. | Child sessions of the lead `ses_fbce743c…`: `ses_c63a1f7c…` (`openai/gpt-6.2-sol`, failed) and `ses_ad1fad5e…` (`anthropic/claude-sonnet-5-5`, succeeded). |
| 02:22 | manta-server restarts on a deploy (`b1dbde1f`). Nothing breaks; the lead keeps working until 02:45. | journal: "Stopping/Started manta-server.service". Reflog: pull at 01:20 UTC. |
| 02:45:15 | In one turn the lead hands map increment 1 to @dev and then calls the `question` tool with two founder decisions. | `session_message` seq 542 of the lead: tools `agent_handoff`, then `question`. |
| 02:45:35 | #1934 is live (pulled 15 Dec 13:22 UTC). The box captures the question, but its one attempt to answer the form fails with **"socket hang up"**. The capture is taken back and the form stays pending, which is the old blocking path. The question is pushed to the founder's phone and desktop at 02:45:36. | journal: `[task-questions] replying to the question of ses_fbce743c… failed: socket hang up`, then `[push] route kind=question sid=ses_fbce743c…`. Code: `taskQuestions.mjs` `store()`: one `oc.replyQuestion`; on error the record is deleted and `{captured:false, reason:"reply-failed"}` is returned. `index.mjs` then calls `pumpRest(raw)`. Same minute: "[oc] reused connection reset: retried 4…9" lines show opencode's HTTP surface was flaky all night. |
| 02:46:01 | The @dev increment-1 task fails on the Codex limit. The lead never sees it: its turn is parked on the question. | `ses_e22e4d95…` failed; journal `[usage-stop] failed turn … ses_e22e4d95…`. |
| 02:53, 03:02, 03:29 | Three results finish for the lead: owner review (signed off), independent review, and the #182–#184 build. None is delivered: the lead's turn is still "running" on the question. | `session_v2.time_idle` of `ses_53874829…`, `ses_105f6bf8…`, `ses_ad1fad5e…`. `delegate-liveness.jsonl` "done" rows for `job_47d183ef…` and `job_32d2cbae…`. |
| 03:24:27 | **Not a server restart.** Manta's own chat (`ses_567c2f42…`, testing OpenCode Go for #1942) runs a throwaway `opencode run`. It points HOME and every XDG directory at a temp folder. The bash tool's environment still carries the serve's `OPENCODE_DB`, so this second opencode process opens the **production store**. At start-up it "resumes" every session it finds mid-turn. | opencode.log line 40724: the spawned command. Line 40723: "cli starting" (another `run=`). Neither `opencode-serve` nor `manta-server` restarted at that time (journal). |
| 03:24:28–:35 | That foreign process posts "The server restarted while you were working" into 4 sessions and runs their turns with no Manta config. The Envie lead fails with **`provider.no-route` "Model unavailable: voskaai/default"**: the temp config has no VoskaAI provider, so the router was not merely not ready yet. The Ronda lead and Manta's chat fail with `provider.auth` 401 (no seat credentials). A @dev job fails with "Agent not found: agent-dev". The Envie lead's transcript also gets "Code Mode tool catalog changed: axiom tools no longer available": the temp config has no Axiom MCP. | `session_message` synthetic `notice:"restart"` at 02:24:28 UTC in `ses_fbce743c…`, `ses_567c2f42…`, `ses_fb0c3b2a…`, `ses_d86ef7d1…`, then their `idle` rows. The binary's `SessionRestart.resumeSuspendedSessions` runs on every process start. |
| 03:24 → 05:33 | In the real serve the lead's question is still open. The lead's state in the shared store now says "failed". | seq 542 has no completion until 05:33. |
| 05:33:36 | The real serve evicts the idle `envie` location. That aborts the open question: "Tool execution interrupted: question", turn outcome `interrupted`. The question is gone: never stored in Needs you, not re-posted. Nothing starts a new turn, though 3 results are waiting and 2 builds should be relaunched. | opencode.log line 68533: "location services evicted directory=/home/dev/projects/envie". `session_message` 565 `idle interrupted`. Why a location with an open tool call counted as idle is a **HYPOTHESIS**: the foreign process released the run's claim in the shared store at 03:24. |
| 10:18 | The founder types "keep going". The three results arrive within the turn (10:19–10:21). The lead re-asks the question by hand and relaunches @dev on Sonnet "as before". | seq 569–797. |

**Who else was hit.**
- The Ronda lead (`ses_fb0c3b2a…`) and Manta's own chat were killed at 03:24 by the same foreign process.
- 112 GPT-6 sessions failed box-wide.
- All @dev and @reviewer tracker work on all 5 projects had waited since 15 Dec.

This is not an Envie problem. It is every project that pins an agent to the one seat that ran out.

**Envie's lead already has the remedy; it needs to be told and to be awake.** `projects/envie…/decisions/agent-model-routing.md` (15 Dec) says: "When an OpenAI model hits its usage limit: the same task is re-queued on the Anthropic fallback instead of waiting for the limit to reset." The lead applies it itself, and the user confirms this is the intended way (§5). At 02:17 that worked. From 02:45 on there was no live turn to apply it, and tracker failures never reach the lead at all.

## 3. Root causes

| # | Root cause | Class | Status |
|---|---|---|---|
| R1 | **A sub-agent launch on a used-up model fails to a lead that may not be there to see it.** An agent's `model:` pin (`agent.md`) is passed as a caller-named model (`delegate.mjs` ≈1704–1721; handoffs `agents.mjs` ≈3017, tracker `agents.mjs` ≈9440). The box already knows the Codex seat is at 100 % until 21 Dec 23:02 from three sources: the usage meter, the background budget's `hit100At`, and the 429's `resets_at`. The lead's own remedy works: at 02:17 it relaunched on another agent/model by hand, and the user confirms this happens regularly and is fine. It failed from 02:45 on because the lead's turn was parked (R4) and then dead (R6), and because tracker tasks fail with nobody telling the lead at all (R2, R3). | telling | CONFIRMED |
| R2 | **Retries ignore what the failure says.** `retryableEnd` (`tracker/engine.mjs:39`) correctly sees a 0-token instant failure, then relaunches on the same model after 15/45/120 min (`RETRY_DELAYS_MS`), although the refusal names a reset 4.7 days away. It then holds each item separately: 13 near-identical Needs-you entries from one cause. The usage-stopped record misses all of these failures. Enrolment needs a `step.ended` event to learn the provider (`usageStopEnroll.mjs` ≈76–85: "Unknown provider … never enrols"), and a request refused on its first call has none. | retry | CONFIRMED |
| R3 | **"Exhausted" becomes a silent multi-day wait.** The background budget refuses tracker launches whose agent's model is on an exhausted window (`backgroundBudget.mjs` ≈576–581, `agents.mjs` ≈9410). The row waits until the reset, and no lead is told it could relaunch the work elsewhere. 92 rows across 5 projects have waited since 15 Dec. | telling | CONFIRMED |
| R4 | **#1934's capture gives up after one try.** One transient opencode HTTP error ("socket hang up") on the placeholder reply makes the box delete its record and fall back to the blocking form (`taskQuestions.mjs` ≈318–336, `index.mjs` ≈3680–3690). The sweep that handles `pendingReply` never sees it: the record is gone. A lead's turn can then be held until something aborts the form: here, 2 h 48 min. | questions | CONFIRMED |
| R5 | **Any opencode process started from an agent's shell can take over live sessions.** opencode-serve runs with `OPENCODE_DB` (and `OPENCODE_PASSWORD`) in its environment (`upgradeV2Service.mjs` `serviceEnvFor`). Every tool child inherits both. opencode resumes every "suspended" session at process start, whichever process that is (binary: `resumeSuspendedSessions`). A throwaway `opencode run` therefore re-ran 4 live sessions with no config and failed them. Side finding: every agent shell can read the serve's password. | isolation | CONFIRMED |
| R6 | **Nothing revives a lead chat that ended on an error or a non-user interrupt while it still has work.** No sweep watches lead chats. Results, tracker posts and scheduled prompts queue behind the next turn, and only a person starts one. Results that finished at 02:53/03:02/03:29 were read at 10:19. | supervision | CONFIRMED (effect). Exactly why opencode doesn't drain the queue after an `interrupted` end: HYPOTHESIS (an interrupt is treated like the user's Stop) |
| R7 | **An uncaptured question dies with its turn.** Because R4 left it as a bare form, the abort at 05:33 removed it. Only the 02:45 push ever showed it. | questions | CONFIRMED |
| R8 | **Routines created from Manta's own conversation get Manta's home folder.** `routine_create` accepts any existing folder (`routines.mjs` ≈740–746). From Manta's conversation that is `/home/dev/.manta/agents/manta/home`, which maps to a project with no folder, so every run's launch fails "Box has no folder on this box" (`agents.mjs` ≈3284; `tracker_wait` reason `couldn't prepare the launch: Box has no folder on this box`). 11 of the box's routines point there today. Six failed this way on 17 Dec, and the lead fixed their folders by hand. Unattended by definition, so no one sees it until the morning. | routines | CONFIRMED |

**The general cause in one sentence.** The platform holds the facts that decide whether unattended work can proceed: plan limits and reset times, which turns failed and why, what each lead still has waiting. But it relies on an LLM turn that may not be running to notice them, nobody supervises that turn, and in two places (retry, question reply) the platform acts once and never looks again.

## 4. Design

Deterministic parts in manta-server: isolation (E), durable questions (D), a shared limit fact (L), a breaker that tells the lead (B), a supervision tree for chats (C) and a routine-folder fix (R). No model is ever swapped at launch (§5). No new agent, no model call in any level-1 supervision path, and no new user-facing control. Each part names what exists and what changes.

### 4.E Isolation: agent shells can't reach the production store (fixes R5)

- **Change.** No process an agent starts inherits `OPENCODE_DB` or `OPENCODE_PASSWORD`. Preferred mechanism: the Manta V2 plugin strips both from the shell tool's environment. It already hooks the shell tool (`lib/shellCap.ts` uses `execute.after`). The build must probe on the pinned 2.0.30 that a `shell.env` or `execute.before` hook exists and actually removes them. Fallback: prefix the command with `env -u OPENCODE_DB -u OPENCODE_PASSWORD`.
- **Defense in depth.**
  - The box notices a "restart" notice (`metadata.notice:"restart"`) in a session while its own opencode-serve did not restart.
  - It logs `[supervise] foreign-resume session=<id> pid-unchanged` and hands the session to §4.C as a transient failure.
- **Test.** A child `opencode run` started from an agent's shell or a lead's shell (both are tool children of the serve) cannot open the live database: it sees no `OPENCODE_DB`, and a probe that runs `opencode run` with a temp HOME while a lead turn is running leaves that lead's transcript and status untouched (AC-E1).
- **Upstream.** File with opencode: `run` (a one-shot CLI) should not resume other processes' suspended sessions.
- **Why first, and urgent.** It is a few lines, and the hijack came from the lead's own throwaway `opencode run` live check: the next live check of any new provider repeats it. It also stops every agent shell from reading the serve's password.

### 4.D Durable questions: a lead's turn is never held by `question` (fixes R4, R7)

- **D1. Retry the reply, never fall back on a transient error.**
  - On a failed placeholder reply, keep the record with `pendingReply:true` and return `captured:true`. Today it is deleted.
  - Retry `replyQuestion` with backoff: 2, 5, 15, 30, 60 s, then each sweep. Stop when the form is answered, no longer pending, or the session is gone.
  - Fall back to the old path only when the store write itself fails.
  - The existing `pendingReply` sweep (`taskQuestions.mjs` ≈793) changes from "mark failed if still pending" to "retry the reply while still pending; mark `failed` only after 15 min of retries". The 15 min is a backstop; the retries normally win within seconds.
- **D2. Capture what slipped through.** Every sweep lists pending question forms in chats Manta leads (`oc.listQuestions` per known lead chat; the readers already exist). It captures any form pending > 60 s that the box did not capture. This covers a missed `form.created` event and an event-stream disconnect.
- **D3. A question that dies with its turn is still the user's.**
  - When a captured question's form is aborted (turn interrupted, location evicted, session restarted), the stored question stays `open` in Needs you. It is the user's question, not the turn's.
  - The chat hears the existing placeholder note on its next turn.
  - D1 makes "uncaptured" rare. D3 covers the rest: a form that ends aborted while uncaptured is stored from the `form.created` payload the box already received.
- **Bound.** A lead's turn waits on `question` at most for the capture plus the first successful reply: seconds normally, ≤ ~2 min under load. D2 is the backstop.
### 4.L Provider limit state: one shared fact (used by B and C)

- **What exists.**
  - The usage poller: snapshots per adapter and seat, `recheckAdapterAtLimit` (`usage.mjs:166`).
  - The seat assigner's "mark limited" (`seatLimitSignal.mjs`).
  - The budget's window state.
  - The 429 body: `resets_at`, `X-Codex-Primary-Reset-At`.
- **Change.** One read, `limitOf(providerID, seatId?) → { limited, resetsAt, source }`, fed by:
  - (a) the poller's windows (a fresh window ≥ 100 %);
  - (b) every failed turn classified as a limit (`classifyLimitSignal`), **including a first-call refusal**. The session's model comes from the session or job record when no step event was seen; this closes the R2 enrolment gap.
  - (c) `resets_at` parsed from the refusal body when present.
- An entry clears when the poller reads the window below 100 %, or when the reset time passes and a call succeeds. It lives in memory and is rebuilt from the poller at boot. It is not a new store.
- `usage-stopped.json` enrolment also uses (b), so task stops on a plan limit appear where the user already looks for "stopped by plan limit".
- **It informs, it never chooses a model.** B uses it to stop futile retries. C uses it to time a wake.

### 4.B Breaker, and tell the lead (fixes R2, R3; with C, closes R1)

**Never relaunch into a known wall.**
- A failed end that §4.L classifies as a plan limit is not a "retry may help" end. The row goes to `waiting` with `next_at = resetsAt + jitter(0–10 min)` and `tracker_wait.kind = "limit"`, reason "the <provider> plan is at its limit until <time>".
- That wait is not counted as a retry, creates no session and holds nothing.
- Before every tracker launch, the dispatcher asks `limitOf` for the handler's model. A limited model means the row waits the same way. No session is created to discover what the box already knows.
- The model is never swapped (§5).

**Caps.**
- The existing 3 retries stay for other infrastructure ends: stalled, lost, never-started.
- New: at most **1 launch per item per hour**, for any reason.
- New: at most **4 launches per item per label round** in total. Past that the item is held once, with the existing `user-visible` hold, worded with the last failure.

**One note per project, not one hold per item.**
- A plan-limit wait never creates a Needs-you hold. The 13 Envie holds of this night become 0.

**Tell the lead, once, so it can relaunch elsewhere, as it does today.**
- When a project gets its first plan-limit wait in a limit episode (provider × seat × `resetsAt`), the box posts **one** message into that project's lead chat. The chat is the one the tracker already posts its Manta-only steps into (`trackerLedChat`), as a system-origin prompt like the existing tracker posts. Example: "The Codex plan is at its limit until Mon 21 Dec 23:02. These items wait for it: #176, #177, #186 (needs build, @dev). Relaunch any of them on another agent or model if they shouldn't wait."
- Items that join the same episode later are appended into the next such post, at most one post per hour per project. When the limit resets, one short post says the remaining rows have restarted.
- The post is a **pending event for the lead chat**: it wakes the lead through §4.C level 1 when the chat is idle, and is queued like any tracker post when the chat is busy.
- What the lead does is its own call: relaunch with `agent_handoff` naming another model or agent, drop the item, or let it wait. The relaunch is the lead's existing remedy (02:17 this night).
- **The 92 rows waiting since 15 Dec** have the budget's refusal reason `exhausted` on a limited window. They are reclassified to kind `limit`, and their leads get the same one post per project at the first pass after deploy. They are surfaced, not swapped.

**Fleet.** The existing waiting phrase (`waitingPhrase`) gains the kind `limit`: "Waiting until Mon 23:02 — Codex plan limit". This is a wording on an existing status.

### 4.C Chat supervision tree (fixes R6, R5's victims, and wakes leads for B)

Three levels. Each level supervises the one below it. Only level 1 is code that acts on its own; levels 2 and 3 are the existing Manta chats, given the facts by level 1.

```
Level 3  the user's own Manta conversation       ← escalations from level 1 (any project)
Level 2  each project's lead chat (Manta)        ← supervises its topics and its agents' tasks
Level 1  deterministic supervisor in manta-server ← watches every lead chat; wakes it or escalates
         workers: agent tasks (incl. @delivery-lead), tracker handlers, routine runs (job liveness, #1687)
```

**Level 1: deterministic code, for every lead chat.**

*Which chats.* Chats Manta leads: each project's lead chat, and the user's own Manta conversation. Topics are inside a lead chat and are covered with it. Never a user's plain chat. Never a job session: those have job liveness (#1687).

*Trigger: the last turn ended abnormally.*
- It ended `failed` (any error).
- Or it ended `interrupted` **not by the user**: a restart, a crash, a location eviction, or a foreign resume (§4.E).
- Or it is **running with no progress past a limit**: no stream event for 30 min and no tool running, or a running tool past twice its own declared timeout. The supervisor aborts such a turn (recorded as a supervisor abort) and treats it as transient.
- **Never a user Stop.** The box records every Stop it relays (the chat inbox's Stop, `abort` from any client) as `stoppedBy: "user"` with its time, distinct from every other abort. A turn that ends within 60 s of a recorded user Stop is the user's, and level 1 does nothing until the user writes again.

*And the chat has work in flight* (any one of these):
- jobs it launched that are running or queued (job store, `parentSessionID`);
- results or answers delivered after its last turn and not yet processed: a finished job with `completionDelivery` pending or delivered after the last assistant message, a question answer, a §4.B limit post;
- a turn cut mid-step: the last assistant message has no completion, or has a tool call in an error or aborted state;
- scheduled check-ins in that chat (`schedule.mjs`) that fired or will fire while it is dead, or active tracker items whose label round it owns (the Manta-only steps posted into it).

A chat with no work in flight is left alone, whatever its last turn did.

*Actions.*

| Situation | Action |
|---|---|
| Transient error: no-route, 5xx, network, "socket hang up", overloaded, interrupted by restart/crash/eviction/foreign resume, supervisor abort | Wake after **1, 5 and 30 min**, at most **3 per incident**. The wake is a system-origin prompt that mirrors today's "Keep going" (the usage-resume engine's), sent through the existing prompt-delivery engine, with a note listing what is pending: "Keep going. The last turn stopped (model unreachable after a restart). Waiting for you: 3 results (owner review, independent review, #182–#184 build), 1 tracker post." An incident ends when a turn completes `succeeded`. |
| The chat's own model is at its plan limit (`provider.quota`, §4.L) | Wake **at the reset time** read from the usage meters. This is the existing usage-resume engine (BET-1048), which §4.L now also feeds from first-call refusals. Level 1 only makes sure a lead chat with work in flight is enrolled. |
| Anything else (auth with a working seat, "Agent not found", context overflow, unknown), or 3 transient wakes used up | **Report once to level 3**: one message to the user's own Manta conversation, saying which chat, what failed, what is pending, and since when. Then nothing more for that incident. |

*Budgets (never loops).* At most 3 wakes per incident, 6 per chat per hour and 30 per chat per day. Box-wide, at most 1 wake per second (staggered like usage resume). A wake that fails the same way counts. The level-3 report is once per incident.

*Inputs and cadence.* A 60 s sweep plus event triggers (`session.idle` with a failed or interrupted outcome; a §4.B post or a job result arriving for an idle chat). Level 1 reads only what the box already holds: session status, the job store, the tracker queue, schedules, `handoffs.json` continuations, and the recorded Stops. It reads no transcripts and makes no model calls.

*The pending-event wake* (used by §4.B, and by results arriving after an abnormal end): an idle lead chat whose last turn ended **normally** is woken by a §4.B limit post exactly as a tracker post wakes it today. An idle chat whose last turn ended abnormally is handled by the table above.

**Level 2: the project's lead chat** supervises that project's topics and its agents' tasks, as it does today: it reads task results, relaunches, and decides. It gets two new inputs from level 1, both through existing message paths: the §4.B limit post, and wakes that say what is pending. It does not watch other projects.

**Level 3: the user's own Manta conversation** receives escalations from level 1 about any project's lead chat that level 1 could not revive. When the escalation concerns Manta's own conversation, level 1 uses the existing notify routing instead (it cannot report a chat to itself).

**Workers.** Agent tasks, tracker handlers and routine runs are workers, supervised by job liveness (#1687) and by their lead through results. **@delivery-lead stays a worker, never a supervisor** (§5).

### 4.R Routines get a real project folder (fixes R8)

- `routine_create` (and `routine_update` when it changes the folder) resolves the folder to a registered project that has a folder on this box (the same resolver the launch uses, `chatProject` / `registry.identify`).
- Called from Manta's own conversation with no folder, or with a folder that maps to no project folder (Manta's home included), creation **refuses** with: "Routines run in a project's folder. Name the project or its folder (for example /home/dev/projects/envie)." Nothing is stored.
- Existing routines pointing at Manta's home are listed once to Manta's own conversation with their names, so the lead can fix them (it did 6 by hand on 17 Dec). Nothing is moved automatically.
- This is the error text of an existing tool. It adds no control.

### 4.X Observability and what the user sees

- **Logs.** One line per supervision action, with the prefix `[supervise]`:
  - `breaker item=<proj#n> provider=<p> wait-until=<iso>`
  - `tell-lead project=<slug> provider=<p> items=<n> resets=<iso>`
  - `wake session=<id> class=<c> attempt=<n>/3 pending=<summary>`
  - `escalate session=<id> to=<manta-session> reason=<c>`
  - `abort-stuck session=<id> idle=<min>`
  - `question-reply-retry form=<id> try=<n>`
  - `capture-sweep form=<id>`
  - `foreign-resume session=<id>`
  - `routine-refused folder=<dir>`

  Plus one daily count line, in the style of the existing `[mem]` line.
- **The user sees, on existing surfaces only:**
  - in the lead chat: the limit post and wake messages, both system-origin like the tracker posts and the "Keep going" resume;
  - in their own Manta conversation: one escalation per dead chat incident;
  - in Fleet: "Waiting until … — Codex plan limit";
  - in Needs you: real questions only (D3 keeps them; plan limits no longer appear).

## 5. Rejected alternatives

| Alternative | Why not |
|---|---|
| **Launch-time model fallback** (swap an agent's pinned model when its plan is used up) | **Rejected by the user (17 Dec):** "We don't need an automatic fallback. It's fine if a model is used there. As long as the main model on the conversation is not used up, which was the case here, it was just the sub-agent launch that was used up. And that actually happens quite regularly. And usually the model of the session is just launching it again with another agent. So this is handled already." The platform never chooses a model. It stops futile retries (§4.B), tells the lead (§4.B), and keeps the lead alive to act (§4.C). |
| **Add a delivery-lead agent to watch the night** | <ul><li>It is another LLM chat, so it fails exactly like the lead. It sits on the same box and the same opencode, and it would have been re-run with no config by the same foreign process at 03:24.</li><li>On this box `@delivery-lead` is pinned to `openai/gpt-6.2-astra`, the exhausted Codex seat: it would have been dead all night.</li><li>An agent can't revive its own dead turn and can't see a lead's turn state except by reading transcripts, which costs tokens on every check.</li></ul> It stays a worker (§4.C). |
| **Make Manta (the lead model) supervise itself** | The failure was precisely that the lead's turn was not running. Level 1 has to be code. Levels 2 and 3 are Manta, with the facts handed to them. |
| **Turn Auto routing on box-wide** | <ul><li>It would choose models for every launch.</li><li>The user chose routing off, and rejected automatic fallback.</li></ul> |
| **Longer fixed retry delays** | They still burn sessions on a wall whose reset time is in the error. |
| **Make `question` block but time out after N minutes** | It still stalls the turn for N minutes and still loses the question. #1934's capture is right; it only needs to stop giving up (D1). |
| **Keep the old blocking fallback when capture fails** | That turned one transient HTTP error into a 2 h 48 min stall. |
| **Move `OPENCODE_DB` into opencode's config file instead of env** | <ul><li>The binary reads it from env. Unverified whether a config key exists.</li><li>The password leak would remain.</li></ul> Stripping both at the shell boundary fixes both. |
| **Wake every idle lead chat on any pending event** | A user Stop or a chat with nothing in flight must stay quiet. Level 1 acts only on an abnormal end with work in flight, or on its own §4.B post. |

## 6. Acceptance criteria

Each criterion is testable on facts, with no model judgement.

**Isolation (E)**
- **AC-E1.**
  - From an agent's shell and from a lead chat's shell on a serve launched by the box, `env | grep -c '^OPENCODE_\(DB\|PASSWORD\)='` prints 0.
  - From either shell, a child `opencode run` with a temp HOME/XDG, started while a lead turn is running, cannot open the live database. That lead gets no "server restarted" notice and no new `idle` row, and its turn is untouched.
- **AC-E2.** A restart notice in a session while the serve's pid is unchanged logs one `[supervise] foreign-resume` line and counts as a transient incident for level 1.

**Questions (D)**
- **AC-D1.** With `replyQuestion` failing on its first 2 calls ("socket hang up"), a lead's `question`:
  - is stored `open` in Needs you;
  - lets the turn continue within 30 s;
  - triggers no blocking fallback;
  - writes 2 `question-reply-retry` lines.
- **AC-D2.** A chat question form whose `form.created` event was dropped is captured by the next sweep within 2 min.
- **AC-D3.** A captured question whose form is aborted stays `open` in Needs you. Answering it delivers the answer to the chat.

**Limits and breaker (L, B)**
- **AC-L1.** A first-call `provider.quota` refusal with `resets_at` sets `limitOf(openai)` to limited until that time and enrols the session in `usage-stopped.json`.
- **AC-B1.** With Codex limited, 5 items with "needs build" for an agent pinned to Codex, across 2 projects, produce:
  - 0 sessions;
  - 5 rows waiting until `resetsAt` + jitter, kind `limit`;
  - 0 Needs-you holds;
  - exactly one limit post in each project's lead chat, listing that project's items and the reset time.
- **AC-B2.**
  - No tracker task is ever relaunched on a model that `limitOf` reports limited before `resetsAt`.
  - No item launches more than once per hour, or more than 4 times per label round.
- **AC-B3.** A sixth item joining the same episode within the hour is appended to the next post, not posted alone. When the limit resets, one post per project says the rows restarted.
- **AC-B4.** No launch ever runs on a model other than the one named by the caller or the agent's pin.
- **AC-B5.** On a copy of today's store, the 92 budget-`exhausted` rows are reclassified `limit`, and their 5 projects each get one post.

**Supervision (C)**
- **AC-C1.** A lead chat whose turn ends `provider.no-route` with a queued job result gets a "Keep going" prompt listing the pending result about 1 min later. If the next turn fails the same way: +5 min, then +30 min. Then exactly one escalation in the user's Manta conversation, and nothing more for that incident.
- **AC-C2.** A turn ended by a recorded user Stop, and any turn ending within 60 s of one, is never woken and never escalated.
- **AC-C3.** A lead chat that ends `interrupted` by a location eviction, with 3 undelivered results, is woken once, and the 3 results are in its next turn.
- **AC-C4.** A lead chat whose own model is plan-limited is woken at the meter's reset time, not before.
- **AC-C5.** A lead chat whose last turn ended abnormally but has no work in flight is not woken.
- **AC-C6.** A turn busy with no stream event for 30 min and no running tool is aborted (`abort-stuck`). The abort is not recorded as a user Stop, and the chat is woken under the transient rules.
- **AC-C7.** Budgets hold against a fake that fails every turn: at most 3 per incident and 6 per hour, never 2 prompts to one chat within one minute, and exactly one escalation.
- **AC-C8.** A §4.B limit post wakes an idle lead whose last turn ended normally, exactly as a tracker post does today.

**Routines (R)**
- **AC-R1.**
  - `routine_create` from Manta's own conversation with no folder, or with Manta's home folder, is refused with the folder sentence, and nothing is stored.
  - With `/home/dev/projects/envie` it is created, and its first run launches in that folder.
  - The 11 existing routines on Manta's home are listed once to Manta's conversation.

**Observability (X)**
- **AC-X1.** Every action above writes exactly one `[supervise]` line.

### 6.1 The night replayed, end to end

Feasible on a Freestyle VM with the pinned opencode 2.0.30 and fake OpenAI-compatible providers (pattern `scripts/opencode-v2/*.e2e.mjs`).

**Setup.**
- One project lead chat on model L.
- The user's Manta conversation.
- Agent `dev` pinned to a fake provider P1 that answers every request 429 `usage_limit_reached` with `resets_at = now + 4 d`.
- Agent `tech-lead` on P2 (healthy).
- 3 items with "needs build" for @dev in the project.

**Script.**
1. The lead hands one task to @dev, then calls `question`. A fake proxy in front of opencode drops the first `replyQuestion` with a connection reset.
2. Two @tech-lead jobs finish while that turn runs.
3. From the lead's own shell, run `opencode run` with a temp HOME and XDG (this night's live check).
4. Evict the lead's location, or kill and restart opencode-serve to force a real resume, so the lead's turn ends interrupted.
5. Make the next lead turn fail with no-route three times (the proxy), then let it succeed.

**Must show.**
- The @dev handoff fails once, its failure is delivered to the lead, and no tracker session ever runs on P1.
- One limit post lists the 3 items and the reset time.
- The question is in Needs you within 30 s, and the lead's turn continued.
- Step 3 changes nothing in the lead.
- After step 4, the lead is woken about 1 min later with both results and the limit post listed as pending.
- In step 5, wakes come at +1, +5 and +30 min, then one escalation in the user's Manta conversation.
- `[supervise]` lines match the actions one for one.
- Sessions on P1: exactly 1 (the lead's own handoff). The night created 53 for Envie alone.

## 7. Test plan

**Unit (pure functions, local, single files):**
- the end classifier (quota, no-route, auth, stalled, interrupted-by-user vs not), using this night's real error bodies from the store as fixtures, with secrets stripped;
- breaker scheduling (`next_at = resetsAt + jitter`, 1 per hour, 4 per round);
- limit-post batching (one per project per episode, at most one per hour, a reset post);
- the level-1 decision (trigger × work-in-flight × Stop guard × class × budgets);
- the stuck-turn rule;
- the question-reply retry schedule;
- the routine folder resolver.

**Integration (DI fakes, the existing test style):**
- the tracker engine with a launch fake returning 0-token quota failures and a `limitOf` fake;
- `taskQuestions` with an `oc` fake failing N replies;
- prompt delivery with a session-status fake and recorded Stops;
- routines `create` with a registry fake.

**E2E on a VM:**
- §6.1;
- the AC-E1 probe (agent shell and lead shell) on the pinned binary, which must also prove that the env-strip hook point exists.

**Real-data gate** (a copy of today's stores, nothing live written; like `scripts/tracker-wait-gate.mjs`). Replay 15–17 Dec dispatch rows, failed sessions and the Envie lead's timeline through the new decisions, and report:
- launches avoided (expect the 53 Envie and 112 box-wide failed sessions to become at most the leads' own handoffs);
- holds avoided (13 → 0);
- limit posts per project (the 92 rows → 5 posts);
- wakes level 1 would have sent to `ses_fbce743c…` (expect about 03:25 after the foreign resume, and about 05:34 after the eviction, each listing the 3 results);
- escalations;
- routines refused or listed (11).

**Heavy runs.** Per the box rule: targeted tests while iterating, and one full check on a Freestyle VM before merge.

## 8. Open questions

1. **Stuck-turn threshold.** Is 30 min with no stream event and no running tool the right limit before level 1 aborts and wakes a lead's turn? Long fs-run gates run inside a tool, so they are not affected. Recommended: 30 min. This is a number, not a new control.

## 9. Build order (smallest, highest value first)

| Step | What | Fixes | Size |
|---|---|---|---|
| 1 (urgent) | **4.E**: strip `OPENCODE_DB`/`OPENCODE_PASSWORD` from agent and lead shells; foreign-resume log; the child-`opencode run` test | R5: the next live check of a provider can't hijack live sessions, because the database variable is no longer inherited by agent shells. The password variable is no longer inherited either, but the password file stays readable by the same user (follow-up, tracked separately) | hours |
| 2 | **4.D1–D3**: retry the question reply, capture sweep, questions outlive their turn | R4, R7: the exact "a question was asked … and it blocked everything" | ~1 day |
| 3 | **4.R**: routines refuse a folder that isn't a project's; list the 11 existing ones once | R8: six routine runs failing every night on "Box has no folder" | hours |
| 4 | **4.L + 4.B**: shared limit fact (incl. first-call refusals), breaker, caps, one limit post per project to its lead | R2, R3, and the telling half of R1: 53 doomed sessions → 0; 13 holds → 0; 92 silent rows surfaced to 5 leads | ~1–2 days |
| 5 | **4.C**: supervision tree, level 1 (wake/escalate), the recorded user Stop, the stuck-turn abort | R6, R5's victims, and the waking half of R1: a lead that dies at 05:33 is back at 05:34, or the user hears about it once | ~2 days |

Steps 1–3 are independent and can be built in parallel. Step 4's limit posts work without step 5: they wake a lead that ended normally, as tracker posts do today. Step 5 makes them reach a lead that ended abnormally. Step 5 needs step 1's foreign-resume signal and step 4's `limitOf`.

## 10. Risks

| Risk | Mitigation |
|---|---|
| Level 1 wakes a chat into a loop or burns a seat | Trigger needs an abnormal end **and** work in flight; class gate; 3 per incident, 6 per hour, 30 per day; never on auth or limit classes (limit waits for the meter); the Stop guard; 1 per second box-wide; one escalation, then silence. |
| A user Stop is mistaken for a crash | Every Stop the box relays is recorded as `stoppedBy:"user"` before the abort is sent. The 60 s guard also covers a Stop whose record write races the abort. A Stop issued outside the box (a raw opencode client) is not seen; it is treated as an interrupt with no cause, so level 1 wakes at most once and then escalates. |
| The stuck-turn abort kills a legitimate long turn | It never fires while a tool is running within its own timeout. 30 min of total silence is the default (open question 1). |
| A wrong "limited" reading stops launches on a healthy provider | An entry clears on a poller reading under 100 % or a successful call. The breaker holds only until `resetsAt`. A mis-parse falls back to today's 15/45/120 retries. |
| Limit posts become noise across many items | One per project per episode, batched at most hourly, plus one reset post. |
| Retrying `replyQuestion` answers a form the user just answered by hand | opencode refuses a reply to a non-pending form. The retry stops on "not pending". |
| Stripping env breaks a tool that legitimately needs the serve | No Manta tool calls opencode from a shell. The e2e probe proves the hook point; the fallback is the `env -u` prefix. |
| Escalations pile up in the user's Manta conversation after a bad night | One per incident per chat. A box-wide outage (opencode down) is one escalation through notify, not one per chat: level 1 sees that every chat failed with the same class within a minute and groups them. |

## 11. Scale

**Per box** (one user, several projects):
- Level 1 runs one 60 s sweep over lead chats (a handful to tens per box) from in-memory state. Event triggers make it O(events), not O(transcripts).
- Each tracker launch costs one in-memory `limitOf` read.
- No level-1 path makes a model call.
- Wakes are capped at 30 per chat per day. The expected count is 0–2 per night once steps 1–4 are in.
- Levels 2 and 3 cost what a lead turn costs today, and only when level 1 hands them something.

**At 10x and 100x users.** Every box supervises its own chats from its own facts, with no shared service and no cross-box state, so cost grows with each box's lead chats and launches, not with users × checks. An agent-based watchdog would cost one model call per lead per check (inputs unverified: ~5 projects per box, a check every 15 min → ~480 calls per box per day before it did anything).

**Provider side.** The breaker turns N doomed launches per limit episode (53 here, 112 box-wide) into 0. Jitter (0–10 min) spreads the restart after a reset.

## 12. Notes for the builder brief (for @dev, through the lead)

- Read first:
  - `src/server/tracker/AGENTS.md` ("A failed end…", "launch hardening", "A queued task says why");
  - `src/server/handoff/AGENTS.md`;
  - `docs/repo-notes/tool-delegate.md`, `docs/repo-notes/tool-routines.md` and `docs/repo-notes/chat-inbox.md` (Stop);
  - `docs/superpowers/specs/2026-12-15-non-blocking-questions.md`.
- No agent name, label name or model name in product code (`noWorkflowVocabulary.test.mjs`).
- Never choose or swap a model (the user's decision, §5).
- No new user-facing control or workflow step. Wakes mirror "Keep going"; posts mirror tracker posts; the routine refusal is a tool error.
- Heavy runs go on Freestyle VMs (`~/.local/bin/fs-run.sh`). Iterate on targeted tests. One full check before merge.
