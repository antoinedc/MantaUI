# Unattended work keeps going: platform supervision, not another agent

Date: 2026-12-17 · Status: root-cause spec, no code · Author: @tech-lead · Builds on #1934 (questions never stop a session), #1921/#1926 (Needs you), #1687 (job liveness), #1690 (background budget), #1575/#1586/#1666 (seats), BET-1047/1048 (usage-stopped record and resume).

## 1. Problem

**The user's words (17 Dec, morning):**

> "It was supposed to run all night. A question was asked, it failed, and it blocked everything. How can we fix this? Like, Manta is supposed to be the agent driving things properly, or we have a delivery lead agent too. How do we fix this in a reliable, scalable way for all users?"

**Outcome wanted.** A night of unattended work on any box keeps moving when one model's plan runs out, when the box's processes hiccup, or when a lead asks a question. Work stops only for what genuinely needs the user, and the user sees each such stop once, in the morning, in the places they already look.

**Main trade-off.** Keeping work moving means sometimes running it on a model other than the one the team pinned. The spec keeps every swap visible and never crosses a model the caller named for this one launch (§4.A).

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

**Envie had already written the rule the platform should have applied.** `projects/envie…/decisions/agent-model-routing.md` (15 Dec) says: "When an OpenAI model hits its usage limit: the same task is re-queued on the Anthropic fallback instead of waiting for the limit to reset." Only a lead whose turn is alive can follow a rule written as prose. At 02:17 that worked. From 02:45 on there was no live turn.

## 3. Root causes

| # | Root cause | Class | Status |
|---|---|---|---|
| R1 | **A launch never asks whether its model can run.** An agent's `model:` pin (`agent.md`) is passed as a caller-named model, which is the "off switch" that Auto never routes over (`delegate.mjs` ≈1704–1721; handoffs `agents.mjs` ≈3017, tracker `agents.mjs` ≈9440). The box already knows the Codex seat is at 100 % until 21 Dec 23:02 from three sources: the usage meter, the background budget's `hit100At`, and the 429's `resets_at`. Codex has 1 seat. Claude has 10 seats with headroom. Auto routing is off on this box (`config.json` `modelRouting.enabled:false`), so nothing would have picked another model. | launch | CONFIRMED |
| R2 | **Retries ignore what the failure says.** `retryableEnd` (`tracker/engine.mjs:39`) correctly sees a 0-token instant failure, then relaunches on the same model after 15/45/120 min (`RETRY_DELAYS_MS`), although the refusal names a reset 4.7 days away. It then holds each item separately: 13 near-identical Needs-you entries from one cause. The usage-stopped record misses all of these failures. Enrolment needs a `step.ended` event to learn the provider (`usageStopEnroll.mjs` ≈76–85: "Unknown provider … never enrols"), and a request refused on its first call has none. | retry | CONFIRMED |
| R3 | **"Exhausted" becomes a silent multi-day wait.** The background budget refuses tracker launches whose agent's model is on an exhausted window (`backgroundBudget.mjs` ≈576–581, `agents.mjs` ≈9410). The row waits until the reset, with no fallback. 92 rows across 5 projects have waited since 15 Dec. | launch | CONFIRMED |
| R4 | **#1934's capture gives up after one try.** One transient opencode HTTP error ("socket hang up") on the placeholder reply makes the box delete its record and fall back to the blocking form (`taskQuestions.mjs` ≈318–336, `index.mjs` ≈3680–3690). The sweep that handles `pendingReply` never sees it: the record is gone. A lead's turn can then be held until something aborts the form: here, 2 h 48 min. | questions | CONFIRMED |
| R5 | **Any opencode process started from an agent's shell can take over live sessions.** opencode-serve runs with `OPENCODE_DB` (and `OPENCODE_PASSWORD`) in its environment (`upgradeV2Service.mjs` `serviceEnvFor`). Every tool child inherits both. opencode resumes every "suspended" session at process start, whichever process that is (binary: `resumeSuspendedSessions`). A throwaway `opencode run` therefore re-ran 4 live sessions with no config and failed them. Side finding: every agent shell can read the serve's password. | isolation | CONFIRMED |
| R6 | **Nothing revives a lead chat that ended on an error or a non-user interrupt while it still has work.** No sweep watches lead chats. Results, tracker posts and scheduled prompts queue behind the next turn, and only a person starts one. Results that finished at 02:53/03:02/03:29 were read at 10:19. | supervision | CONFIRMED (effect). Exactly why opencode doesn't drain the queue after an `interrupted` end: HYPOTHESIS (an interrupt is treated like the user's Stop) |
| R7 | **An uncaptured question dies with its turn.** Because R4 left it as a bare form, the abort at 05:33 removed it. Only the 02:45 push ever showed it. | questions | CONFIRMED |

**The general cause in one sentence.** The platform holds the facts that decide whether unattended work can proceed: plan limits and reset times, which turns failed and why, what each lead still has waiting. But it leaves the reaction to an LLM turn that may not be running, and in three places (launch, retry, question reply) it acts once and never looks again.

## 4. Design

Five deterministic parts in manta-server, plus one isolation fix. No new agent, no model call in any supervision path, and no new user-facing control (§9). Each part names what exists and what changes.

### 4.E Isolation: agent shells can't reach the production store (fixes R5)

- **Change.** No process an agent starts inherits `OPENCODE_DB` or `OPENCODE_PASSWORD`. Preferred mechanism: the Manta V2 plugin strips both from the shell tool's environment. It already hooks the shell tool (`lib/shellCap.ts` uses `execute.after`). The build must probe on the pinned 2.0.30 that a `shell.env` or `execute.before` hook exists and actually removes them. Fallback: prefix the command with `env -u OPENCODE_DB -u OPENCODE_PASSWORD`.
- **Defense in depth.**
  - The box notices a "restart" notice (`metadata.notice:"restart"`) in a session while its own opencode-serve did not restart.
  - It logs `[supervise] foreign-resume session=<id> pid-unchanged` and hands the session to §4.C as a transient failure.
- **Upstream.** File with opencode: `run` (a one-shot CLI) should not resume other processes' suspended sessions.
- **Why first.** It is a few lines. It also stops every agent shell from reading the serve's password.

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

### 4.L Provider limit state: one shared fact (used by A, B and C)

- **What exists.**
  - The usage poller: snapshots per adapter and seat, `recheckAdapterAtLimit` (`usage.mjs:166`).
  - The seat assigner's "mark limited" (`seatLimitSignal.mjs`).
  - The budget's window state.
  - The 429 body: `resets_at`, `X-Codex-Primary-Reset-At`.
- **Change.** One read, `limitOf(providerID, seatId?) → { limited, resetsAt, source }`, fed by:
  - (a) the poller's windows (a fresh window ≥ 100 %);
  - (b) every failed turn classified as a limit (`classifyLimitSignal`), **including a first-call refusal**. The session's model comes from the session record or the job record when no step event was seen; this closes the R2 enrolment gap.
  - (c) `resets_at` parsed from the refusal body when present.
- An entry clears when the poller reads the window below 100 % or the reset time passes and a probe call succeeds. It is in memory and rebuilt from the poller at boot. It is not a new store.
- `usage-stopped.json` enrolment also uses (b), so plan-limit stops of tasks show where the user already looks for "stopped by plan limit".

### 4.A Launch-time fallback (fixes R1, R3)

**Where.** One function on the shared launch path (`startJob` / `startJobV2` model resolution), so handoffs, tracker handlers, routine runs, `agent_start_task` and `delegate_send` rounds all get it. The budget gate asks it first, so a budget check is made against the model that will actually run.

**The rule for a pin** (proposed; the user may override, §8 Q1):

| How the model was chosen | Pinned model's provider limited or unroutable | Swap allowed? |
|---|---|---|
| The **caller named it for this launch** (`model` on `agent_handoff`, `delegate`, `delegate_send`) | Refuse the launch at once, with the reason and reset time, to the caller's live turn. That turn can choose another model. No job is created. | Never: a named model is a deliberate per-call choice (the existing "off switch" semantics). |
| The **agent's `model:` pin** in `agent.md` (a team default, the same for every task) | Launch on a fallback (below). | Yes, recorded and announced. |
| No model (Auto or box default) | The existing router decides, with limited providers excluded. | Already the case when routing is on. |

**The fallback**, deterministic, no model call:
1. Use the existing router's pure `chooseModel` with the pin as **incumbent**. This is the existing "model hint" path (`delegate.mjs` ≈1723–1737), used even when Auto routing is off, and only for this case.
2. Restrict candidates to:
   - **(i)** models the user ticked for subagents (the Sub ticks, `deactivatedSubagents`);
   - **(ii)** the pinned model's band (`bandOf`: fast / balanced / deep), or the next band up if none qualifies;
   - **(iii)** providers not limited per §4.L;
   - **(iv)** tool-capable models.
3. Nothing qualifies: no launch. The row waits until `resetsAt` (§4.B).

**Recording.**
- The job carries `model` (what ran), `pinnedModel` and `fallback: { from, reason:"plan-limit"|"no-route", resetsAt }`.
- The result message and the handoff tool's answer say it in one line: "Ran on Claude Sonnet 5.5 instead of GPT-6.2 Sol: the Codex plan is at its weekly limit until Mon 21 Dec 23:02." This mirrors the seat-move chat notice (`index.mjs` `onMoved`).
- A lead whose project has a reviewer-family rule (Envie's "review GPT code on Anthropic") reads the actual builder model from that line. The platform does not enforce project prose.

**Budget.** The tracker's budget check runs against the fallback model. The 92 waiting rows would have launched on Claude, which had headroom. The essential-class rules of the budget are unchanged.

### 4.B Failure circuit breaker (fixes R2)

- **Classify a failed end before retrying.** A failed end that is a limit or no-route per §4.L (b) is not a "retry may help" end. It is:
  - re-launched **at once on the fallback** (§4.A), not counted as a retry, at most once per item per limit episode; or
  - with no fallback, the row goes to `waiting` with `next_at = resetsAt + jitter(0–10 min)` and `tracker_wait.kind = "limit"`, reason "the <provider> plan is at its limit until <time>". It is not counted, not held, and makes no new session.
- **The relaunch cap stays and gets stricter.** The existing 3 retries remain for other infrastructure ends (stalled, lost, never-started). New: **at most 1 launch per item per hour** for any reason. **No launch** on a provider that §4.L says is limited.
- **Surface once.**
  - One `tracker_note` to Manta per project per provider limit episode: "6 items wait for the Codex plan (resets Mon 23:02); nothing else ticked can take them". It is sent only when no fallback exists.
  - Fleet shows it through the existing waiting phrase (`waitingPhrase`, new kind `limit`).
  - **No per-item Needs-you hold.** A plan limit is not a question for the user. If the user wants another model they already have the Sub ticks and the agent's model setting.
- **Box-wide.** The breaker is keyed by provider and seat, not item. Once one launch learns Codex is limited, no other project launches on it either. The 112 doomed sessions become 0.

### 4.C Chat supervisor (fixes R6, and R5's victims)

- **What it watches.** Chats Manta leads: project lead chats and Manta's own. Never a user's plain chat, never a job session (jobs have liveness, #1687).
- **It acts only when** the chat's last turn ended `failed` or `interrupted` **and** the chat has unfinished work:
  - a running or queued job it started;
  - a finished job whose result is not yet delivered or read;
  - a pending tracker post, settled-question note or scheduled prompt;
  - or the failed turn was answering the user (the user's message is the last one).
- **Interrupt guard.** A user's Stop is never undone. The box records Stop requests it relays (chat inbox, Stop). An interrupt within 60 s of one is the user's, and the supervisor does nothing.

**What it does**, per error class of the ending turn:

| Class | Examples | Action |
|---|---|---|
| Transient | `provider.no-route` within 10 min of an opencode or manta restart or a foreign resume (§4.E); 5xx; network; "socket hang up"; overloaded; aborted by location eviction | Wake: deliver a short continue prompt through the existing prompt-delivery engine (the same path and origin style as the usage-resume engine's "Keep going"). Backoff 1, 5, 15 min. |
| Plan limit on the chat's own model | `provider.quota` | Leave it to the existing usage-resume engine (BET-1048). With §4.L it now also triggers on first-call refusals. |
| Not transient | `provider.auth` with a working seat, "Agent not found", context overflow | No wake. One `[supervise]` log line, and the chat's existing failed-turn display. |
| `interrupted`, not by the user, with unfinished work | this night at 05:33 | Wake once, after which the transient rules apply. |

**Budgets (never loops):**
- ≤ 3 wakes per failure episode. An episode ends with a turn that completes `succeeded`.
- ≤ 6 wakes per chat per hour, ≤ 30 per chat per day.
- A wake whose turn fails the same way counts. After the episode budget, one `tracker_note` / chat notice: "This chat stopped 3 times on <reason>; it will continue when you write to it."
- Box-wide: ≤ 1 wake per second (staggered like usage resume).

**The prompt** is a system-origin message, `origin: "supervisor"`, like `settled`, never `user`. Text: "Continuing after the last turn stopped (<reason>). <n> results and <m> tracker posts are waiting." Request tracking does not count it as the user's words.

**Cadence and inputs.**
- A 60 s sweep plus event triggers (a `session.idle` with failed or interrupted outcome).
- It reads only what the box already holds: session status (`sessionStatus`), the job store, the tracker queue, `handoffs.json` continuations.
- No transcript reads. No model calls.

### 4.X Observability and what the user sees

- **Logs.** Every supervision action is one line with the prefix `[supervise]`:
  - `fallback job=<id> agent=<slug> from=<model> to=<model> reason=plan-limit resets=<iso>`
  - `breaker item=<proj#n> provider=<p> wait-until=<iso>`
  - `wake session=<id> class=<c> attempt=<n>/<budget>`
  - `question-reply-retry form=<id> try=<n>`
  - `capture-sweep form=<id>`
  - `foreign-resume session=<id>`
  Plus one daily count line, in the style of the existing `[mem]` line.
- **The user sees, on existing surfaces only:**
  - In the lead chat: the one-line fallback sentence in the handoff answer and the result, and a supervisor continue notice. Both are like the existing restart and seat-move notices.
  - In Fleet: "Waiting until Mon 23:02 — Codex plan limit", on the existing waiting status.
  - In Needs you: real questions only. D3 keeps them. Plan limits no longer appear there.
  - One morning-readable `tracker_note` per project per limit episode.

## 5. Rejected alternatives

| Alternative | Why not |
|---|---|
| **Add a delivery-lead agent to watch the night** | <ul><li>It is another LLM chat, so it fails exactly like the lead. It sits on the same box and the same opencode, and it would have been re-run with no config by the same foreign process at 03:24.</li><li>On this box `@delivery-lead` is pinned to `openai/gpt-6.2-astra`, the exhausted Codex seat: it would have been dead all night.</li><li>An agent can't revive its own dead turn, can't create quota, and can't see a lead's turn state except by reading transcripts. That costs tokens on every check, at 10x users × projects × checks per hour.</li><li>The facts it would act on are already in the server.</li></ul> The delivery lead stays what it is (plans and briefs), not a watchdog. |
| **Make Manta (the lead model) responsible** ("supervise yourself") | The failure was precisely that the lead's turn was not running. Prose rules (Envie's fallback decision) worked at 02:17 and could not work at 02:46. |
| **Turn Auto routing on box-wide** | <ul><li>It changes every launch's model for every user, not just the broken ones.</li><li>The user chose routing off.</li><li>It still wouldn't route over a named pin, which is how agent pins arrive today.</li></ul> §4.A uses the router's pure chooser only when the pin can't run. |
| **Longer fixed retry delays** | They still burn sessions, and they still hold each item. The refusal states the reset, so use it. |
| **Make `question` block but time out after N minutes** | It still stalls the turn for N minutes and still loses the question. #1934's capture is right; it only needs to stop giving up (D1). |
| **Keep the old blocking fallback when capture fails** | That turned one transient HTTP error into a 2 h 48 min stall. Fail open to "stored, keep retrying the reply", not to "block". |
| **Move `OPENCODE_DB` into opencode's config file instead of env** | <ul><li>The binary reads it from env only: `OPENCODE_DB` handling in the 2.0.30 binary. Unverified whether a config key exists.</li><li>The password leak remains.</li></ul> Stripping both at the shell boundary fixes both. |

## 6. Acceptance criteria

Each criterion is testable on facts, with no model judgement.

- **AC-E1.** From an agent's shell on a serve launched by the box, `env | grep -c '^OPENCODE_\(DB\|PASSWORD\)='` prints 0. A throwaway `opencode run` started there with a temp HOME/XDG while a lead turn is running produces **no** "server restarted" notice and no new `idle` row in that lead.
- **AC-E2.** A restart notice in a session while the serve's pid is unchanged logs one `[supervise] foreign-resume` line.
- **AC-D1.** With `replyQuestion` failing the first 2 calls ("socket hang up"), a lead's `question` is captured:
  - stored `open` in Needs you;
  - the turn continues within 30 s;
  - no `pumpRest` fallback;
  - 2 `question-reply-retry` lines.
- **AC-D2.** A chat question form whose `form.created` event was dropped is captured by the next sweep within 2 min.
- **AC-D3.** A captured question whose form is aborted (location evicted) stays `open` in Needs you. Answering it delivers the answer to the chat.
- **AC-L1.** A first-call `provider.quota` refusal with `resets_at` sets `limitOf(openai)` to limited until that time, and enrols the session in `usage-stopped.json`.
- **AC-A1.** With Codex limited, a tracker "needs build" for an agent pinned to `openai/gpt-6.2-sol` launches on a Sub-ticked model of the same band from another provider. The job records `pinnedModel`, `model` and `fallback`. The result text carries the one-line sentence.
- **AC-A2.** Same state, `agent_handoff` with `model:"openai/gpt-6.2-sol"` named: refused synchronously with the reset time. No job, no session.
- **AC-A3.** A Sub-unticked model is never chosen as a fallback. With no qualifying model, nothing launches (see AC-B1).
- **AC-A4.** A budget check for a pinned-but-limited agent is made against the fallback model. A row the old rule held as "exhausted" launches.
- **AC-B1.** With Codex limited and no fallback ticked, 5 items labelled across 2 projects produce:
  - 0 sessions;
  - 5 rows `waiting` until `resetsAt` + jitter, kind `limit`;
  - one `tracker_note` per project;
  - 0 Needs-you holds.
- **AC-B2.** An item never launches more than once per hour, and never on a limited provider.
- **AC-C1.** A lead chat whose turn ends `provider.no-route` within 10 min of a restart, with a queued job result, gets a continue prompt within 90 s. A second identical failure is retried at +5 min, a third at +15 min, then no more, plus one notice.
- **AC-C2.** A chat the user stopped is never woken.
- **AC-C3.** A lead chat that ends `interrupted` (not by the user) with 3 undelivered results is woken once, and the 3 results are in its next turn.
- **AC-C4.** Budgets hold under a fake that fails every turn: ≤ 3 per episode, ≤ 6 per hour, and the sweep never sends 2 prompts to one chat in one minute.
- **AC-X1.** Every action above writes exactly one `[supervise]` line.

### 6.1 The night replayed, end to end

Feasible on a Freestyle VM with the pinned opencode 2.0.30 and a fake OpenAI-compatible provider. Pattern: `scripts/opencode-v2/*.e2e.mjs`.

**Setup.**
- 1 lead chat on model L.
- Agents: `dev` pinned to a fake provider P1 that answers every request 429 with `resets_at = now + 4 d`, and `tech-lead` on P2 (healthy).
- 3 items with "needs build" in 2 projects.
- P2 Sub-ticked.

**Script.**
1. The lead hands one task to @dev, then calls `question`. The fake opencode proxy drops the first `replyQuestion` with a connection reset.
2. Two @tech-lead jobs finish while that turn runs.
3. From an agent shell, run `opencode run` with a temp HOME and XDG.
4. Evict the lead's location (or kill and restart opencode-serve to force a real resume).

**Must show.**
- 0 sessions on P1.
- The @dev handoff and the 3 items run on P2, with the fallback sentence.
- The question is in Needs you within 30 s, and the lead's turn continued.
- No foreign restart notice.
- After the eviction, the lead is woken once and receives both results.
- `[supervise]` lines match the actions one for one.
- Total sessions created ≤ 6. The night created 53 for Envie alone.

## 7. Test plan

- **Unit (pure functions, local, single files):**
  - the pin rule table;
  - the fallback chooser over a fixture catalogue (bands, ticks, limited providers);
  - the end classifier (quota, no-route, auth, stalled), using the real error bodies from this night's store as fixtures with secrets stripped;
  - breaker scheduling (`next_at = resetsAt + jitter`; 1 per hour);
  - supervisor decision (class × unfinished work × Stop guard × budgets);
  - the question-reply retry schedule.
- **Integration (DI fakes, the existing test style):**
  - tracker engine with a launch fake returning 0-token quota failures;
  - `taskQuestions` with an `oc` fake that fails N replies;
  - prompt delivery with a session-status fake.
- **E2E on a VM:**
  - §6.1;
  - the AC-E1 shell-env probe on the pinned binary, which must also prove the hook point exists.
- **Real-data gate** (copy of today's stores; nothing live written; like `scripts/tracker-wait-gate.mjs`): replay 15–17 Dec dispatch rows and failed sessions through the new decisions. Report:
  - launches avoided;
  - fallbacks;
  - rows waiting until reset;
  - holds avoided (expect 13 Envie holds to become 0);
  - wakes the supervisor would have sent to `ses_fbce743c…` (expect 1 at ≈05:34, then results delivered).
- **Gate for heavy runs.** Per the box rule: targeted tests while iterating, one full check on a Freestyle VM before merge.

## 8. Open questions (only the user can answer)

1. **Pins.** Is an agent's `model:` pin a preference the box may swap when that model's plan is at its limit, announced each time (recommended, §4.A)? Or must some pins never be crossed? A per-agent "never swap" or "fall back to X" marker would be a new setting, so it needs your approval before it is specced.
2. **Automatic continue turns.** Should the supervisor send continue prompts into chats Manta leads after a transient failure (≤ 3 per episode, never after your Stop)? This is the same kind of message as today's "Keep going" after a plan reset. Recommended: yes. Without it, R6 stays a "wait for you to type" problem.

Everything else above is either existing behaviour extended or an internal rule.

## 9. Rollout order (smallest, highest value first)

| Step | What | Fixes | Size |
|---|---|---|---|
| 1 | **4.E**: strip `OPENCODE_DB`/`OPENCODE_PASSWORD` from agent shells, plus the foreign-resume log | R5: no more hijacked live sessions, password no longer readable by agents | hours |
| 2 | **4.D1–D3**: retry the question reply, capture sweep, questions outlive their turn | R4, R7: the exact "a question was asked … and it blocked everything" | ~1 day |
| 3 | **4.L + 4.B**: provider limit state (incl. first-call refusals) and the breaker | R2, plus R3's noise: 53 doomed sessions → 0; 13 holds → 1 note per project | ~1–2 days |
| 4 | **4.A**: launch-time fallback for agent pins, budget checked on the real model | R1, R3: work actually continues (92 waiting rows and every overnight @dev build) | ~2 days; needs Q1 |
| 5 | **4.C**: chat supervisor with budgets | R6: a lead that dies at 05:33 is back at 05:34 | ~2 days; needs Q2 |

Steps 1–3 need no decision and are independent; they can be built in parallel. Step 4 depends on 3, because it uses `limitOf`. Step 5 depends on 1, for the restart and foreign-resume signal, and on 3.

## 10. Risks

| Risk | Mitigation |
|---|---|
| A fallback model builds worse code than the pinned one, or breaks a project's reviewer-family rule | Same band only; Sub ticks only; every swap announced with the real model; the reviewer rule stays the lead's (it reads the line). Q1 lets the user forbid swaps per agent. |
| The supervisor wakes a chat into a loop or burns a seat | Error-class gate, per-episode, hourly and daily budgets; never on auth or limit classes; the Stop guard; 1 per second box-wide. |
| A wrong "limited" reading stops all launches on a healthy provider | An entry clears on the poller reading < 100 % or a successful call. The breaker holds only until `resetsAt`. A mis-parse falls back to today's 15/45/120 rule. |
| Retrying `replyQuestion` answers a form the user just answered by hand | opencode refuses a reply to a non-pending form. The retry stops on "not pending" (the current code already relies on that). |
| Stripping env breaks a tool that legitimately needs the serve | None of Manta's tools call opencode from a shell. The e2e probe proves the hook; the fallback is the `env -u` prefix. |
| More silence: fewer Needs-you entries could hide a long stall | One note per project per episode, Fleet's waiting status with the reset time, and `[supervise]` daily counts. A routine can be added later if the user wants a morning digest. |

## 11. Scale

- **Per box** (one user, several projects):
  - **Launch checks:** one in-memory `limitOf` read plus one pure `chooseModel` per launch.
  - **Supervisor:** one 60 s sweep over lead chats, a handful to tens per box, from in-memory status. Event triggers make it O(events), not O(transcripts).
  - **Wake cost:** at most 30 prompts per chat per day, by budget. Typical expectation is 0–2 per night once steps 1–4 are in.
  - **Model calls in any supervision path:** zero.
- **At 10x and 100x users.** Every box runs its own supervisor over its own facts, with no shared service and no cross-box state. Cost grows with each box's lead chats and launches, not with users × checks. By contrast, an agent-based watchdog would cost one model call per lead per check. Inputs, unverified: ~5 projects per box, a check every 15 min → ~480 calls per box per day before it did anything.
- **Provider side.** The breaker turns N doomed launches per limit episode (53 here, 112 box-wide) into 0, and staggers resumptions after a reset (jitter 0–10 min), so a fresh window isn't burnt at once.

## 12. Notes for the builder brief (for @dev, through the lead)

- Read first:
  - `src/server/tracker/AGENTS.md` ("A failed end…", "launch hardening");
  - `src/server/handoff/AGENTS.md`;
  - `docs/repo-notes/tool-delegate.md`;
  - `docs/superpowers/specs/2026-12-15-non-blocking-questions.md`.
- No agent name, label name or model name in product code (`noWorkflowVocabulary.test.mjs`). Bands and providers come from the catalogue.
- No new user-facing control or workflow step. Q1 and Q2 must be answered before steps 4 and 5 ship.
- Heavy runs go on Freestyle VMs (`~/.local/bin/fs-run.sh`). Iterate on targeted tests. One full check before merge.
