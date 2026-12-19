# Model request retries with back-off (2026-12-17)

Status: spec, no code. Author: tech lead (fix design pass). Base: `origin/main` 88fa2e53. Binary: opencode **v2.0.30** (`~/.opencode/bin/opencode`, the pinned build).

**Choice: do not add a retry layer. opencode 2.0.30 already retries model requests with capped, jittered exponential back-off. It makes up to 10 retries, honours `Retry-After`, and recovers dropped streams. What is missing is visibility. Add one log line per retry plus an outcome line, and an end-to-end test on the pinned binary that pins this behaviour so an upgrade can't silently drop it.**

## 1. The request

> "We need to implement some back-off retries once models are having issues or like when we're having issue-reaching models. For example, Vosca AI sometimes throw just like a random 500 and if we just retry usually it's fine. So I think we should have like a basic back-off following best practices, maybe retrying up to five times."

A request phrased as a feature. The evidence below shows the behaviour already exists, below everything Manta runs. This spec therefore covers proving it and making it visible. It does not build a second copy.

## 2. What fails today (measured)

Source: the opencode store, `sqlite3 -readonly ~/.local/share/opencode/opencode-v2.db`, table `session_message`. The window is the 14 days to 17 Dec 15:30 (box time), queried one day at a time. Rows are `assistant` steps that carry an `error` or `retry` field, and `idle` turn ends whose outcome is not `succeeded`. Sessions are classified by `session_v2`: a routine is one with `metadata.manta.routineId`; a background job is a child session with a Manta-minted id (`ses_<uuid>`); a subagent is a child with an opencode id; a chat is a top-level session.

**Volume.** 11,937 turns ended. 189,907 model steps ran: Anthropic 122,134, OpenAI 57,980, VoskaAI 9,715, others 78. 395 turns did not succeed (312 failed, 83 interrupted).

### 2.1 Failures that ended a turn, by cause

| Error class (opencode) | HTTP | Turns ended | Chat / job / subagent | Retryable? | Already retried by opencode? |
|---|---|---:|---|---|---|
| `provider.quota` (plan or usage limit) | 429 / none | 219 | 7 / 210 / 2 | **never** | no (correct) |
| `provider.auth` | 401 / 403 | 48 | 4 / 44 / 0 | never | no (correct) |
| interrupted (Stop, restart, eviction) | — | 83 | 60 / 19 / 0 (+4 routine) | not a request failure | — |
| `provider.content-filter` | — | 10 | 10 / 0 / 0 | never | no (correct) |
| `provider.rate-limit` (Anthropic "would exceed your account's rate limit") | 429 | **23** | 10 / 12 / 1 | yes | **yes**: up to 10 tries, then gave up |
| `provider.internal` (VoskaAI, Cloudflare 530 "origin unreachable") | 530 | **1** | 1 / 0 / 0 | yes | **yes**: up to 10 tries, then gave up |
| `provider.no-route` ("Model unavailable: …") | — | 4 | 2 / 1 / 1 | no; it is the model registry, not the network | no |
| `provider.invalid-request`, unknown (folder or agent not found) | 400 / — | 7 | — | never | no |

**Transient failures that still ended a turn: 24 of 11,937 turns (0.2%).** Every one had already been through opencode's retry. That last point comes from reading the code (§3.1). The store does not keep successful or failed retry attempts (§2.4).

- **Would five more tries have saved them? No.**
  - The 23 rate-limit ends came in bursts across several sessions:
    - 8 Dec, 17:07–17:12: six sessions;
    - 9 Dec, 15:09–15:14: five sessions.
  - Each burst lasted about 5 minutes. That is longer than opencode's ~85 s budget, and five more tries spaced the same way would still fall inside the burst.
  - The Voska 530 means Cloudflare could not reach the origin: an outage, not a blip.
- **What happened next** (the next turn of the same session):
  - 11 of the 24 later had a successful turn, from 2 min to 23 h later, started by a person, the lead or a "Keep going".
  - 10 never had another turn (mostly background jobs).
  - That gap belongs to the layers above: the chat supervisor for lead chats and the tracker for tracker tasks (§3.4). It is not a request-level gap.

### 2.2 Failures inside a step that did not end the turn

21 steps failed **after output had started**:

| Provider | Error | Count |
|---|---|---:|
| OpenAI | WebSocket closed 1006 / 1012 / 1000 | 15 |
| Anthropic | ECONNRESET while reading | 4 |
| VoskaAI | ECONNRESET while reading | 2 |

- **All 21 recovered.** opencode kept the partial output and added the synthetic message "The previous response was interrupted. Continue from where you left off without repeating completed content.". The turn then went on.
- One had a second drop and recovered again.
- None of these ended a turn.

### 2.3 VoskaAI specifically

- 9,715 steps produced 11 error rows:
  - 6 were `aborted` (stops);
  - 2 were mid-stream ECONNRESET, both recovered (§2.2);
  - 2 were HTTP 403 (auth or a firewall refusal, never retryable);
  - 1 was the HTTP 530 above, on 8 Dec at 10:01. It ended one chat turn after opencode's retries.
- Two more turns failed with "Model unavailable: voskaai/default":
  - 17 Dec 03:24, during the night's foreign resume (spec `2026-12-17-unattended-work-reliability.md` §4.E);
  - 17 Dec 14:35. The next turn succeeded 4 s later.
  - Both are a provider registry race at load time, not Voska failing.
- **No Voska 500 ended a turn in 14 days.** If Voska returned 500s in that window, opencode retried them and they succeeded. That matches "if we just retry usually it's fine". See open question 1.

### 2.4 The blind spot

opencode records a retry only while it waits. The next step start clears it, and a final failure overwrites it with the error.

- The `event` table is empty.
- `opencode.log` does not mention retries.
- manta-server receives each retry as an event (`session.retry.scheduled` → `session.status {type:"retry"}`) and logs nothing.

So **the number of 5xx and drops that opencode fixed silently cannot be measured today.** That is the gap to close.

## 3. Retry layers that already exist, and how they interact

### 3.1 opencode 2.0.30, per model request (read from the pinned binary)

**Decision** (classifier exported as `pP` in the session chunk):

- `x-should-retry: true|false` overrides everything else.
- Retried:
  - `RateLimit` and `ProviderInternal` (5xx, plus provider codes such as `overloaded_error`, `server_error` and `slow_down`);
  - `Transport`, unless the request was refused before delivery, or was accepted and failed outside the read;
  - an incomplete stream;
  - an unknown provider error.
- Never retried: `Authentication`, `QuotaExceeded` (plan limits: `insufficient_quota`, `usage_limit`, …), `ContentPolicy`, `InvalidRequest`, `UnsupportedOperation`, `NoRoute`, `Timeout`.
- Context overflow is not retried. It compacts.

**Schedule** (`YT`):

- The base schedule is `max(min(exponential(2 s), spaced(10 s)), recurs(10))`, then jittered. In practice that is 2, 4, 8, 10, 10, … s, each ±20%, for **at most 10 retries (11 attempts), ≈ 85 s in all** without headers.
- `Retry-After` / `retry-after-ms` sets a floor on the delay, capped at **15 min**.
- At most **3** timeout retries.
- The counter is per step: one model request plus its retries and continuations.

**Plugin seam.** A `session.hook("retry", …)` receives `{ sessionID, agent, model, error, attempt, decision }` and may veto a retry or set its delay. Built-in providers already use it (for example, to refresh an OAuth token on a 401 and retry once).

**Mid-stream:**

- Before any output arrives, a failure is a full retry: the same request again, and the assistant message is reset.
- After output has started, a read failure or an incomplete stream becomes a **continuation**:
  - the failed step is kept with its partial text and its settled tool calls;
  - opencode adds the synthetic "continue" message and starts a new step.
- It continues only when no tool was declined or interrupted.
- A tool call already executed is never executed again. Its result is in the history the continuation sends.

**What the user sees:** the existing retry card (attempt and next time) while opencode waits, the transcript on success, and the error on give-up.

### 3.2 Seat-retry watch (manta-server)

This is about Claude seats. When a 429 sleep is longer than 30 s and the session's current seat has room, the watch aborts the sleeping retry and sends "Keep going". It runs only on rate or usage limits. Logs: `[seat-retry] recovered …`.

### 3.3 Usage-stop and usage-resume (plan limits)

A turn that fails on a plan limit is parked and resumed at the reset time. `providerLimits` (step 4) owns this. **A plan limit is never a transient retry.** opencode already refuses to retry `QuotaExceeded`. Anthropic's own docs say a spend-cap 429 "keeps failing until access resumes, so limit your retries after a 429".

### 3.4 Chat supervisor (PR #1949, branch `uw-chat-supervisor`)

This works per turn, for lead chats. After a turn **ended** failed with a transient class (no-route, 5xx, 408/429, network text, interrupted), it wakes the chat at +1, +5 and +30 min. It treats `session.status` `busy` **and `retry`** as running and asks opencode `isRunningNow` before a wake. So it never wakes a chat that opencode is still retrying. The tracker plays the same role for tracker tasks (15/45/120 min).

### 3.5 How they stack (no double-up)

```
seconds   opencode request retry (≤10, 2→10 s ±20%, Retry-After ≤15 min) ─┐  same request
          opencode continuation after a mid-stream drop ──────────────────┘  same turn
minutes   seat-retry watch: long 429 sleep + a seat with room → abort + "Keep going"
          chat supervisor: the turn ENDED failed → wake at +1/+5/+30 min (lead chats)
          tracker relaunch 15/45/120 min (tracker tasks); the lead relaunches failed jobs
hours     usage-resume at the plan's reset time (plan limits only)
```

Each layer acts only once the layer below has given up: the turn has ended, or the sleep is a seat problem. A new request-level layer **inside or beside** opencode would multiply attempts. For example, 5 tries of an outer layer × 11 opencode attempts = 55 requests per failure, then up to 3 supervisor wakes that each repeat that. Google's guidance names this exact anti-pattern (§4).

One interaction to keep honest (risk R3): a seat-retry abort ends a turn as `interrupted`. If the "Keep going" fails to start, the supervisor's uncaused-interrupt rule (1 wake) could then wake the chat as well. The supervisor checks that the chat is running before waking, so the overlap is at most one extra wake. It is already bounded.

### 3.6 Who calls models outside opencode?

All chat, job, subagent, one-shot and routine model calls go through opencode. Manta's server talks to providers directly only for usage meters, sign-in refresh and Gemini video research (`usageAdapters/claude.mjs`, `codexRefresh.mjs`, `accounts.mjs`, `research/sources/geminiVideo.mjs`). None of these is a model turn.

**VoskaAI** (`https://api.voska.org/v1`, OpenAI-compatible) is the user's own self-hosted gateway behind Cloudflare. It is not Manta's proxy, and its source is not on this box. A cantina benchmark note records that it "524s on non-streaming calls once reasoning runs long" and has a shared concurrency cap of 2 (429).

## 4. Best practice and how opencode compares

| Practice | Source | opencode 2.0.30 |
|---|---|---|
| Capped exponential back-off **with jitter**. "Full jitter" does the least work under contention. | AWS Architecture Blog, "Exponential Backoff and Jitter" (Brooker, 2015, updated May 2023) | Capped exponential (2→10 s) with ±20% jitter. Not full jitter, which matters for many clients fighting over one resource. A box runs ≤10 jobs. *Judgement call:* adequate. |
| Retry 408, 429, 5xx and connection drops. Never 400/401/403/404/422. | Google Cloud Storage retry strategy; Anthropic API errors page (SDK retries "connection errors, timeouts, and the statuses 408, 409, 429, and 500 and above") | Same classes, by error type rather than by raw status. 529/overloaded are included. Plan-limit 429s are excluded (stricter than the SDK, and correct). |
| Honour `x-should-retry` and `retry-after` | Anthropic API errors page | Both are honoured. `retry-after` is a floor capped at 15 min. |
| A retry limit and a total time limit | Google: "Ignoring retry limits" anti-pattern | 10 retries, ≈85 s without headers, ≤15 min per wait with headers |
| **Don't layer retries** ("your application retries an operation three times, and the underlying client library also retries it three times … nine retry attempts") | Google Cloud Storage retry strategy, "Unnecessarily layering retries" | This is why nothing is added. |
| Idempotency: retry only what is safe to repeat | Google Cloud Storage retry strategy | A model request is a read with no side effects until a tool runs. Tools run only on a completed tool call, and a continuation never re-runs one (§3.1). |
| Mid-stream: the SDK "doesn't retry an error in a stream" | Anthropic API errors page | opencode goes further: it keeps the partial output and asks the model to continue. That is better than replaying, which would duplicate text and could duplicate tool calls. |

Sources (read 2026-12-17):
- https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/
- https://platform.claude.com/docs/en/api/errors
- https://cloud.google.com/storage/docs/retry-strategy

## 5. Design

### 5.1 Options

| Option | Right on Voska 5xx and its neighbours (Anthropic 529, OpenAI WS drops, Cloudflare 52x) | Cost and limits | Fit | Build / run | Verdict |
|---|---|---|---|---|---|
| A. New retry layer (manta proxy, plugin wrapper or gateway), 5 tries | Adds nothing: opencode already does 10. Multiplies attempts (§3.5). | Up to 55 requests per hard failure, before supervisor wakes | Duplicates opencode. Conflicts with the "don't layer" practice. | M build, permanent upkeep | Rejected |
| B. Tune opencode via the plugin `retry` hook (cap to 5, or longer for Voska) | Changes nothing measured: there were 0 Voska 5xx turn ends in 14 days, and the bursts outlast both 5 and 10 tries | None | Fits the seam | S | Not now; see open question 2 |
| C. Retry inside the Voska gateway | Helps only Voska. Its source isn't here. | — | Outside this repo | ? | Out of scope; open question 1 |
| **D. Keep opencode's retry. Log every retry and its outcome. Pin the behaviour with an e2e on 2.0.30.** | Covers every provider, measures the user's Voska claim, and catches an opencode upgrade that drops it | A few log lines per retry; no model calls | Plugs into the event observer manta-server already runs | S | **Chosen** |

### 5.2 What to build (option D)

1. **A retry observer in manta-server.** It sits on the same opencode event stream the seat-retry watch reads. It follows the per-event observer rule: it returns early for sessions it has no state for, and never queues a full-store write.
   - On every `session.retry.scheduled` (or the existing `session.status {type:"retry"}` translation), it writes one line:
     `[model-retry] session=<id> kind=<chat|job|subagent|routine|other> provider=<p> model=<m> attempt=<n> status=<http|-> type=<error.type> wait=<s>s msg="<first 80 chars>"`
     provider and model come from the step's `session.step.started`. Omit them when unknown.
   - When that same step then ends, it writes **one** outcome line:
     - `[model-retry] recovered session=<id> retries=<n> after=<s>s`: the step ended normally;
     - `[model-retry] continued session=<id> retries=<n>`: the step failed after output and opencode continued;
     - `[model-retry] gave-up session=<id> retries=<n> type=<t> status=<s>`: the step failed and the turn ended with that error.
   - State per session: the open step and its retry count. Drop it at turn end. Bound it with the module's usual pruning.
   - **No decisions. It never aborts, resends or wakes anything.** It only logs.
2. **An e2e on the pinned 2.0.30 binary** (`scripts/opencode-v2/model-retry.e2e.mjs`).
   - Extend `mock-anthropic.mjs` with a per-test fault script: a status sequence, response headers, and "drop the connection after event N".
   - It asserts opencode's behaviour **and** the observer's lines (§6).
3. **A repo note** (`docs/repo-notes/chat-mode-server.md`, a short paragraph):
   - opencode owns request retries (the policy in §3.1);
   - Manta never adds another layer;
   - where the log lines are;
   - the e2e that pins the policy.

**Behaviour on an opencode upgrade:** the e2e fails if the retry classes, the attempt cap or the continuation change. The upgrade then gets a decision; it is never a silent change.

### 5.3 Settled

- **Attempts: keep opencode's 10.** The user asked for "maybe up to five". Ten with a ≈85 s budget is within best practice, and the data shows no failure a cap of 5 would have saved. Reducing it is open question 2.
- **Delays:** 2, 4, 8, 10, 10, … s ±20%, `Retry-After` as a floor up to 15 min. Total cap ≈85 s without headers.
- **Mid-stream:** keep opencode's continuation. No replay of a stream that has started. Tool calls that already ran are never re-run.
- **Logging:** one line per retry and one outcome line, through the server's existing logger. Nothing is persisted beyond the journal, which holds 14 days on this box.
- **What the user sees: unchanged.** The existing retry card shows while opencode waits, nothing extra appears on success, and the existing error appears on give-up. No new control, setting or step.

## 6. Acceptance criteria

All criteria run against the real pinned binary with the scripted mock provider. No API spend.

- **AC1. 500, 500, OK.** The mock answers 500 twice, then streams a reply.
  - The turn ends `succeeded` with the reply.
  - The mock saw 3 requests, about 2 s and then 4 s apart (±20%).
  - The server logged 2 `[model-retry] … attempt=2|3 status=500` lines and 1 `recovered retries=2`.
  - No error card. The retry card showed during the waits.
- **AC2. Give-up.** The mock answers 500 on every request.
  - The mock saw exactly 11 requests.
  - The turn ends failed with `provider.internal` after ≈85 s (60–110 s).
  - One `gave-up retries=10` line.
- **AC3. Retry-After.** 503 with `retry-after: 3`, then OK. The second request comes ≥3 s after the first.
- **AC4. Never retried.**
  - Each of 400, 401, 403, 404 and 422 → 1 request, the turn fails at once, no `[model-retry]` line.
  - A 429 whose body names a usage or plan limit → 1 request, `provider.quota`.
  - A 500 with `x-should-retry: false` → 1 request.
- **AC5. Overloaded.** 529 `overloaded_error`, then OK → 2 requests, the turn succeeds.
- **AC6. Mid-stream drop after text.** The mock streams part of a text block, then drops the connection.
  - The next request carries the partial assistant text and the synthetic "continue" message.
  - The turn ends `succeeded`.
  - One `continued` line.
- **AC7. Mid-stream drop after a tool call.** The mock streams a complete `bash` tool call (the command touches a marker file and appends to it), then drops before `message_stop`.
  - The marker shows the command ran **exactly once**.
  - The continuation request carries that tool's result.
  - The turn ends `succeeded`.
- **AC8. No double-up with the supervisor** (with #1949 merged, or its module wired in the test). During AC2's ≈85 s of retries, the supervisor counts the chat as running and schedules no wake. After the give-up it schedules its +1 min wake: exactly one incident, one wake.

## 7. Test plan

- **Unit** (`src/server/modelRetryLog.test.mjs` or beside the observer):
  - event sequences → lines: retry×2 + step ended; retry + step failed + turn failed; retry + step failed after output + new step;
  - an unknown session is ignored;
  - state is dropped at turn end.
- **E2E:** AC1–AC7 in `model-retry.e2e.mjs`, and AC8 in the supervisor's e2e once both are on main.
  - It runs on a Freestyle VM through `fs-run.sh`, per the box rule. Nothing heavy runs on this box.
  - While iterating, run only this e2e and the observer's unit test. Run the full check once before the PR.
- **No live provider calls.**

## 8. Live check after merge (for the lead)

- **Day 1:** grep the journal for `[model-retry]`. Expect retry lines with a provider, model and status, each followed by exactly one outcome line.
- **Day 14:** count by provider × status × outcome.
  - This answers the user's Voska question with data: how many 5xx opencode recovered, and whether any gave up.
  - Per the box rule, **the lead creates a one-off routine at merge for day 14.**
    - Prompt: count `[model-retry]` lines in `journalctl --user -u manta-server --since "14 days ago"` by provider, status and outcome, and compare with this spec's baseline (§2: 24 transient turn ends in 14 days, 0 from a Voska 5xx).
    - Decision it informs: open question 2. If Voska gives up on more than 1 turn a week after 10 tries, consider a longer budget for Voska through the `retry` hook.

## 9. Risks

| Risk | Mitigation |
|---|---|
| **R1. Duplicate tool calls** on a retry | opencode never replays a stream that has started (§3.1). AC7 pins it. |
| **R2. Cost doubling** | A full retry happens only before any output, so there are no output tokens to pay twice. Input is re-sent and is mostly a cache read. A continuation re-sends the context once. Measured: 21 continuations in 189,907 steps (0.011%). Unverified: whether each provider bills input on a 5xx before output (assumed 0–100% of one request's input). |
| **R3. Retry storms across layers** | Nothing new is added. The supervisor waits until opencode is done (AC8). The seat-retry and supervisor overlap is at most one wake (§3.5). |
| **R4. Log volume** | ≤11 lines per failing step. At the measured rate this is tens of lines a day. |
| **R5. An opencode upgrade changes the policy** | The e2e fails. The upgrade spec has to decide. |
| **R6. A bad observer slows the event loop** | It returns early for unknown sessions, uses no I/O beyond the logger, and holds bounded state (the handoff observer rule). |

## 10. Open questions (for the user)

1. **Where did you see the Voska 500s?**
   - In a Manta chat, "attempt 2" on the retry card followed by success is opencode already retrying, which matches the data.
   - In another tool that calls Voska directly, the fix belongs there. For example, the cantina benchmark client throws on any non-OK status except 400.
   - *Recommended:* ship the logging, then answer this from the day-14 count.
2. **Keep 10 retries, or cap at your 5?** The `retry` hook can cap it, or lengthen it for Voska only.
   - *Recommended:* keep 10.
   - Nothing in 14 days would have been saved by 5, and none would have been lost by keeping 10.
   - Revisit with the day-14 numbers.
