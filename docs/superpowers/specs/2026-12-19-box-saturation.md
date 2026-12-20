# Box saturation, 2026-12-19: heavy reads multiply until the opencode pool queues everything

Author: @tech-lead · Status: fix design (CONFIRMED cause), ready for @dev · Base: `origin/main` 90e3ac952

## 1. Verdict

Not a regression of today's release and not opencode being slow. A **positive feedback loop inside manta-server**:

1. On a busy box the Fleet hint fires about **once a second** (a throttled 1 s hint on every session start/stop/progress, plus every task update).
2. Every client read subscribed to it (Sidebar and chat conversations, App Needs-you, App tasks, agent profile) refetches after a 1 s debounce. **Client reads have no in-flight guard**: a new read starts even while the last one is still running.
3. On the server, **`agents:conversations` has no memo and no in-flight sharing**. Each call lists every agent home in opencode: **13 opencode requests** (the lead's home alone is 3 pages of 100 sessions). The **Needs-you memo exists but is defeated**: every Fleet hint invalidates it *and discards the read in flight*, so the next caller starts a new full read (about once a second).
4. All of that goes through the **one 16-socket pool** to opencode. Demand (~25–30 req/s) exceeds what 16 sockets serve at opencode's current 0.3–1.5 s per request (~11–50 req/s, falling as opencode itself gets busier from this load). The queue grows; every proxied call, including tiny ones (permissions, questions, messages, prompt), waits in the same FIFO queue: **9–80 s for a call opencode answers in <1 s**.
5. Slow answers mean more overlapping client reads (step 2), so more opencode requests, so slower answers.

The same pattern was already visible on 18 Dec (conversations p50 5–20 s at 10:00, **125–470 s at 20:00**). The 11:39 restart only made it worse: every client reconnected at once and the replay-on-connect fan-out joined the queue.

## 2. Evidence (read-only, live box, 11:40–11:56 CET)

| Observation | Value | Source |
|---|---|---|
| Connections manta-server → :4096 | **17** = 16 pool sockets (all in use) + 1 event stream | `ss -tni dport :4096` |
| Requests sent to opencode | ~**29/s** (864 request segments in 30 s) | `ss` `data_segs_out` delta |
| Bytes received from opencode | **~1 MB/s** (693 → 724 MB in 30 s; 724 MB since the 11:39 restart) | `ss` `bytes_received` |
| `agents:conversations` calls | 115/min at 11:50; 42/min avg 11:00–11:30 | `[latency] rpc` lines |
| Opencode requests per conversations call | **13** (12 agent homes; lead home = 3 pages) | code (§3) + direct page walk |
| Opencode latency for one list page, direct | 0.3–1.5 s (even a 1-session list: 0.7–1.5 s) | `curl` against :4096 |
| Arithmetic | 115/min × 13 = **~25 req/s from this read alone** ≈ the 29 req/s measured | |
| Server-local RPCs (no opencode) | `delegate:job-for-session` p50 0 ms, max 9 ms; `schedule:list` 1 ms | `[latency] rpc` |
| Event-loop lag | p99 130 ms–1 s, max 0.65–4.9 s | `[mem]` lines |
| Main thread | ~100% CPU, RSS 1.2 → 2.1 GB in 20 min; 4 GC worker threads at 20–40% each | `top -H`, `ps` |
| Sweeps | `missed-question-sweep`, `status-reconcile`, `foreign-resume`: "The operation was aborted" (their opencode reads time out in the queue) | journal |

So: the queue is the pool (local work is fast); the main thread is busy but it is a **consequence** (parsing ~1 MB/s of session lists and building the same conversation list ~2×/s), not the cause.

### Hypotheses

1. **Pool exhausted** — CONFIRMED, but by user-facing reads, not mainly by sweeps. Sweeps are victims (their reads abort).
2. **Main-thread saturation** — PARTLY: real (p99 lag up to 1 s, 100% CPU), but a symptom of the redundant work; it does not explain 80 s waits on calls whose local part takes 0 ms.
3. **`agents:conversations` more expensive** — CONFIRMED as the largest single consumer: 13 opencode requests per call, no sharing. Not new this week (the per-agent listing predates it); what grew is the lead's session count (3 full pages) and the number of running agents (more hints).
4. **Clients poll more than they should** — CONFIRMED: hint-driven refetch at ~1/s per read per client, with no in-flight guard, so concurrency grows with latency.

### Why no `[cpu-profile]` line since the restart

Not refused, **capped silently**: the profile folder holds 12 profiles from the last 24 h (18 Dec 18:20 → 19 Dec 01:38) and the daily cap is 12. The cap refusal returns without logging. It frees up from ~18:20 today. Those 12 profiles all point at another, separate freeze source: **child-process spawns** (git, tmux) taking 55–66% of each 2–4 s freeze. Spawning a child from a 1.5–2 GB process is expensive. A follow-up, not today's cause.

### What this week's merges changed

- 17 Dec #1950/#1952 (box responsiveness, question answers): no new opencode load on these paths.
- 17 Dec #1944–#1949 (unattended work, chat supervisor, question rescue): more sweeps hitting opencode (`missed-question-sweep`, `foreign-resume`). They add load to the same pool, and they abort in its queue.
- 18–19 Dec Work modes W1–W7 / UI P0–P8: added consumers of the Needs-you read (status counts, project summaries), sharing the memo that every hint defeats. More running agents and runs (backfill of 2612 runs) mean more hints. The new shell keeps the Sidebar's and App's subscribed reads mounted on every screen.
- None of them introduced the loop. It needs (hint rate × subscribed reads × clients) × opencode requests per read to exceed the pool, and a busy day crossed that line on 18 Dec evening and again today.

## 3. Where it lives (for the builder)

- Pool: `src/server/opencode.mjs` `ocAgent` (`maxSockets: 16`), `pooledOcRequest`.
- Conversations: `src/server/agents.mjs` `conversations()` → `conversationsOfAgent()` → `oc.listSessions(home)` per agent (up to 5 pages each); RPC `src/server/rpc.mjs` `"agents:conversations"`.
- Needs-you memo: `src/server/work/needsMemo.mjs` `createNeedsMemo`. `invalidate()` sets `inflight = null`, so after a hint a new full read starts. Wired in `src/server/index.mjs` (`needsYouMemo`, `bus.subscribe(observe)`).
- Tasks: `"agents:tasks"` → `agents.fleetTasks()`, not memoised.
- Hint: `src/server/index.mjs` `createFleetHint({ intervalMs: 1000 })` + `delegate.updated` → `agentFleet`.
- Client: `src/renderer/agents/useAgentsRead.ts` `load()` (no in-flight guard), `FLEET_REFETCH_DEBOUNCE_MS = 1000`; `useAgentConversations.ts` (30 s poll + hints + window changes).

## 4. Fix plan, ordered by impact

### F1 (build now, server only, protects against every client version): one shared read in flight, never more

Generalise the existing Needs-you memo into one **single-flight memo** (extend what exists, do not add a second mechanism) and put the three heavy reads behind it: `agents:conversations` (one memo per `lines` value), `agents:needs-you` (replaces `createNeedsMemo`'s logic) and `agents:tasks`.

Semantics (the one rule the tests pin):
- **At most one computation of a read runs at a time.** Callers that arrive while it runs share its answer.
- A fresh answer is served for `ttlMs` (3 s, as the current Needs-you memo).
- `invalidate()` (hint) **does not start a second read and does not discard the running one.** It marks the running read as stale: callers that arrived *before* the invalidation get its answer; callers that arrive *after* it wait for **one trailing read**, started when the running one ends, which all of them share. So an answer the user just gave is never read back stale (the current guarantee), and a burst of N hints costs at most one extra read, not N.
- A failed read is not kept; waiting callers get its error (as today).
- No new user-facing control, no change to any answer's shape.

Bound: one small module (the Needs-you memo file becomes the generic one, its existing tests kept green), wiring in `index.mjs`/`rpc.mjs`. No change to opencode calls themselves.

Expected effect (inputs shown): today conversations runs ~115×/min × 13 requests ≈ 25 req/s. With single flight and a 3 s TTL, each key computes at most once per (TTL + compute time). Even with a trailing read after every hint (≤ 1/s), that is ≤ 2 keys × 13 requests / ~2–4 s ≈ **6–13 req/s worst case, ~3–4 req/s typical**: below the pool's capacity, so the queue drains and the small proxied calls go back to opencode's own latency (<1.5 s). Needs-you and tasks go from one read per caller per hint to at most one running plus one trailing.

### F2 (next app release): client reads never overlap

`useAgentsRead.load()`: while a read is in flight, a hint or poll only marks it dirty; one trailing read runs when it ends. Same rule as F1, on the client. Cuts inbound RPC volume by the latency factor and removes the client half of the loop. It only reaches users when the app updates, hence second.

### F3: user-facing calls get their own lane to opencode

A second small pool (e.g. 8 sockets) for interactive single-session calls (permissions, questions, messages, prompt, replies, abort); lists and sweeps stay on the shared 16. Then a sweep or a list storm can't delay a send or an answer card again. Measure after F1: if the queue is gone, this becomes insurance rather than a fix.

### F4: sweeps back off when opencode is queued

`missed-question-sweep`, `foreign-resume`, `status-reconcile`, `delegate-activity`, `internal-sessions-prune`: skip a tick when the previous one is still running or the pool has a queue (`ocAgent.requests` non-empty). Today they pile their timed-out reads onto the queue.

### F5: observability

- Log the profiler's daily-cap / cooldown refusal once (today it is silent, which is why the incident had no profile). Consider a higher cap or a separate budget for freezes over 4 s.
- Add pool queue depth (`ocAgent.requests` total) and in-use sockets to the per-minute `[latency]` line, so the next incident shows the queue directly.

### F6 (separate follow-up): spawn freezes

Child-process spawns (git, tmux) from the 1.5–2 GB server cause the 2–4 s freezes in all 12 recent profiles. Move hot git/tmux calls behind a small long-lived helper process or reduce their frequency. Separate spec.

## 5. Tests that must fail without F1

1. **Concurrent callers share one computation**: 50 concurrent `get()` calls on a read that resolves after a delay → the read function was called exactly once; all 50 get the same value.
2. **Invalidation during a running read starts no parallel read**: start a read (pending), `invalidate()` 10 times, call `get()` 10 times → the read function has been called once so far; when it resolves, exactly **one** trailing read starts; the callers after the invalidation get the trailing read's value, the callers before get the first.
   - Fails today: `createNeedsMemo.invalidate()` drops the in-flight read, so the next `get()` calls `read()` again (11 calls).
3. **Stale answers are never served after an invalidation**: an answer that resolved before `invalidate()` is not returned to a caller after it (keeps the current guarantee).
4. **Errors are shared and not kept**: a failing read rejects all waiting callers; the next `get()` reads again.
5. **Wiring**: 20 concurrent `agents:conversations` RPCs with `lines:false` against a stub opencode → the stubbed session list is requested 13 times (one per agent home/page), not 260. Same for `lines:true` as its own key. `agents:tasks` likewise calls `fleetTasks` once.

Independent case (not the trigger): the same rule must hold for Needs-you under a burst of `agentFleet` hints. Test 2 on the Needs-you wiring proves the principle on a read other than conversations.

## 6. Live check after release (the lead runs it)

Within 10 minutes of the restart, in `journalctl --user -u manta-server`:
- `[latency] rpc`: `opencode:permissions` / `opencode:questions` p50 **< 2 s**; `agents:conversations` and `agents:needs-you` p50 **< 5 s**.
- `ss -tni '( dport = :4096 )'`: `data_segs_out` delta over 30 s **< 300** (≈ < 10 req/s, from ~860).
- No `"The operation was aborted"` from `missed-question-sweep` / `status-reconcile` for 10 minutes.
If p50s stay high with the request rate down, the remaining load is in F3/F4 and opencode itself.

## 7. Decisions for the user

- None needed for F1 (no user-visible change; data can be up to 3 s old, as Needs-you already is).
- F2 and F3 ship with the next app / box release. Your call on whether F3 goes in now or after measuring F1.

## 8. Built: F2–F5 (PR #1989) and what stays where

- **F2 (client):** reads never overlap (`singleFlight.ts`): one in flight, one trailing. Applied to the agent reads (`useAgentsRead`: conversations, needs-you, tasks), to a panel's permissions and questions reads, and to the background sync, which now reads only the chat sessions no earlier run finished reading and forgets them when a new transport is installed. The sync's reads carry `{ background: true }`.
- **F3 (server):** a second pool of 8 sockets (`ocLane.mjs`) for a person's send, Stop, answer, reject and the pending permission/question reads. The rpc dispatcher decides per call: those channels, except a permissions/questions call flagged `background`, which stays on the main pool (the start-up fan-out over every session must not fill the lane a click needs).
- **Transcript reads stay on the main pool.** `opencode:message` and `opencode:messages` (and the interpreter's history hydration) are NOT on the lane. They are the biggest bodies the box moves (a page of up to 100 messages with tool output, often hundreds of KB), one open chat issues several, and the same reads are made by background paths (stream hydration, delegate, supervisor). Eight sockets held by a few slow transcript reads would delay a send or an answer, which is the one thing the lane exists to prevent. The price is that opening a chat's transcript still waits behind a busy main queue; F1, F2 and F4 are what shrink that queue.
- **F4 (server):** sweeps skip a tick while the main pool has a queue (`ocBackoff.mjs`): the delegate settle pass and the missed-question rescue only above a queue of 4; every sweep runs anyway after 5 skips in a row; the journal gets the first skip, then at most one line a minute per sweep.
- **F5:** pool queue depth for both lanes in a `[latency] gauge 60s` line; the profiler's daily-cap refusal is logged once.

## 9. Round 3: bursts (hundreds of requests at once) and who makes them

Evidence after #1988/#1989: `oc-main-queue` peaked at 172–266 a minute while `last` was ~0. The F4 back-off checks the queue at the START of a pass; a pass then fans out all its reads at once. So the bound has to sit where the requests are made, not where the tick starts.

**Mechanism (`src/server/ocSource.mjs`).** Every opencode request is attributed to a *source* by call chain (AsyncLocalStorage, like the interactive lane): `startPoller` runs each tick as its poller's label, the rpc dispatcher runs each channel as `rpc:<channel>`, the event pump as `event-pump`, a (re)connect as `opencode-reconnect`. A source may have a cap: at most that many requests in flight; the rest wait in the source's own queue, **never in the pool's**. Pollers default to 4 (`startPoller({ ocCap })`); the app's start-up fan-out (`opencode:permissions`/`questions` with `{ background: true }`) is capped at 4; other rpc channels are counted, not capped. The slot is held until the response body has ended (the socket's life), so the pool sees at most `cap` requests per source.
**Counting.** `[latency] oc-req 60s | <source> n= p50= p95= max= sum=` (n = requests, the time = how long each held its slot) and `oc-source-waiting` in the `[latency] gauge` line (requests held back by a cap).

**Fan-out found by reading the code (requests per pass, unbounded before):**

| Source | Per pass | Fix |
|---|---|---|
| `agents.chatWindowsByActivity` (behind `ledChatsByProject`: chat supervisor every 30 s, sidebar nesting, tracker's lead-chat posts) | one `readSession` per chat window, all at once: **one per open chat (hundreds)** | 4 at a time; callers that arrive during a pass share it; background callers use the last pass for up to 30 s |
| `foreign-resume` | one read per running or recently-running session, up to 100, sequential but every 30 s | 25 a sweep, the rest first in line next sweep |
| `status-reconcile` (periodic) | 2 ask reads per active/ask-holding session, 4 at a time but unbounded count | 40 sessions a pass, the rest first in line (a connect/reconnect pass still reads all) |
| `delegate-activity` | one `listMessages` per running task, all at once, every 10 s | covered by the poller cap (4) |
| `tracker-sweep` | a few reads per handler end (active list, shells, last report) plus the sorter/settle model asks; **not measured**: its 465 s is mostly waiting for those model asks | poller cap (4) + back-off above a queue of 4 |
| `requests-reconcile` | up to 20 sessions a pass, each a page read plus a read per unfinished message; **not measured** | poller cap (4) + back-off |
| `research-sweep`, `research-used-sweep`, `outbox` | no opencode requests (disk only). The 149 s / 126 s are file walks; they were wired to the back-off as asked and cost nothing | back-off wired |
| (re)connect | resync, hydrate, reconcile, supervisor adopt, delegate and routines re-reads started at once | one source, cap 4 |

Not done: the 465 s of `tracker-sweep` is model-ask time, not fan-out; the 149 s / 126 s of the `research-*` sweeps are file walks. Neither adds to the pool queue; they need their own look. The `[latency] oc-req` line settles the real per-source counts after release.

## 10. Round 4: the remaining ~20 s tail

Not opencode and not the pool. Once per tracker pass, one SQL statement freezes manta-server's main thread for 15–19 s; the planner walks the
event log by kind instead of by item. Reproduced offline (15 s to 0.2 s with one index). Fix design and @dev brief:
`2026-12-20-fix-design-tracker-pass-freeze.md`.
