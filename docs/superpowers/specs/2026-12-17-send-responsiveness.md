# Send responsiveness: question answers, chat messages, voice notes

Status: root-cause spec, no code. Author: tech lead, 2026-12-17. Box measured: `alphaclaw`, manta-server at `9e914fed` (#1945, deployed 12:13 CET), `main` at `88fa2e53`.

## The user's words

> "I'm noticing more and more issues around replying to questions. For example, sometimes the send button is kind of unresponsive, or like doesn't do anything in the UI, but then you actually send. I think there is something to prevent sending twice, but still like the feedback is very long. Sometimes it's put an error message saying that it could not send, but it was actually sent. Also, sometimes when sending voice notes, I get a fail to fetch. I've been getting elevated errors of all that kind more recently."

Desktop app (Electron renderer, `file://` origin, talking to manta-server over HTTPS). The iOS app uses the same client (`httpApi.ts`) and the same box routes, so every finding below applies to it too.

## 1. Summary

Three causes stack up, in order of weight:

1. **The box's main thread is saturated, so every request waits in line.** manta-server's single JavaScript thread is busy about 70% of wall-clock time and stops for 3–7 seconds every 2–3 minutes, day and night. Since 2026-12-11, 27–58% of minutes have an event-loop p99 above 500 ms (it was 0–11% on Dec 4–10). Nothing the user sends can be answered faster than this queue lets it.
2. **The send paths do their slow work before answering.** A question answer now runs a full message delivery (and sometimes a task continuation, behind a lock that the settle pass holds for 60–119 s) before the response; a chat message makes up to six serial calls to opencode, which is itself slow (p95 2–4 s per trivial call), before the response. The client gives up first (20 s per attempt for a message; the network or tunnel for the others) while the box finishes the job: that is "error shown, but it was sent".
3. **The UI does not show that it heard the press, and failures are not reconciled.** The Needs-you question card has no pending state by design ("the card is synchronous and has no busy state: ignore a second press while the first is out") and neither has the in-chat question card; the double-press guard silently swallows the second press. A chat message that timed out is removed from the transcript and put back in the composer even when it was delivered. A voice upload that fails at the network level drops the clip and shows the browser's raw "Failed to fetch".

Restarts add to all three: manta-server restarted 3 times on Dec 17 and 4 times on Dec 16 (one crash), each a ~25 s outage that also restarts the Cloudflare tunnel, and no restart drains in-flight requests.

## 2. Evidence

### 2.1 The main thread (read-only measurements on the live box)

| Measure | Source | Value |
|---|---|---|
| manta-server main-thread CPU | `top -H`, pid 2468292, 15:07 | 123 min CPU in 174 min uptime (70% of wall time); 4 GC threads 36 min together |
| Process CPU, lifetime average | stall-recorder dumps, Dec 9–17 | 86–137% every day (one core is the main thread) |
| Event-loop p99 > 500 ms, share of minutes | `[mem]` gauge (1-min window, `monitorEventLoopDelay`) in Axiom | Dec 4–10: 0.2–11%; **Dec 11: 37%, Dec 12: 43%, Dec 13: 58%, Dec 14: 49%**, Dec 15: 31%, Dec 16: 27%, Dec 17: 28% |
| Minutes with a single block > 3 s | same | Dec 4–6: 38–87/day; **Dec 7 onward: 278–619/day**; today 364 of 857 minutes (42%) |
| Night-time blocks | journal 03:00–04:00 Dec 17 | a 5–7 s block every 2–3 minutes with no user activity |
| Heap swings | `[mem]` | 340 → 1060 MB within one minute (large transient allocations, then GC) |
| Cheapest possible request (unauthenticated probe, answered 401) | stall recorder, every 5 s | p95: Dec 9–10 1.2 s; **Dec 11–14 4.0–6.2 s**; Dec 15–17 1.9–2.5 s. ≥10 s timeouts: 17–25/day before, 203–373/day on Dec 11–14 |
| opencode trivial request | same recorder | p95 2.2–4.2 s, ≥1 s on 8–10% of probes (opencode at 78–116% CPU, 1.9–3.7 GB RSS) |

The 2-hour breakdown of Dec 10–11 shows the lag follows daytime activity (0–2% of minutes at night, 62–99% from 10:00 to 20:00 UTC on Dec 11): the cost scales with how many jobs, agents and windows are active, on top of the fixed periodic blocks.

**Known main-thread work (measured):**

- `delegate-jobs.json` (3.4 MB, 171 jobs, 10 running) is rewritten **17 times a minute** (sampled `stat` over 60 s). On this box a full parse takes 76 ms, a stringify 49 ms and a read 43 ms; each load–change–save cycle blocks the thread ~170 ms, and every write invalidates the shared snapshot so the next readers parse it again (`readOwnerIndex` uses `readFileSync` + `JSON.parse`; `loadJobs` uses `readJsonSync`). That is ≥3 s of blocking per minute from one file.
- Other whole-file JSON stores: `handoffs.json` 8.5 MB (read 115 ms, parse 62 ms, stringify 134 ms per cycle), `routines.json` 3.2 MB, `usage-history.json` 3.3 MB, `agents/.changes.json` 3.0 MB.
- Synchronous sqlite on the main thread: the requests store (82 MB, `requests/store.mjs`) and the topics store (9.4 MB, `topics/store.mjs`) open `DatabaseSync` in-process; the request store is written in the send path (`reserveSend`).
- Wasted opencode traffic: **~36 failing reads a minute** (`listQuestions` + `listPermissions` → `LocationNotFoundError` for deleted worktrees, 19,035 lines today, 17–19 k/day). Each is retried forever ("treating as no pending items"); the log line does not name the caller.
- The opencode connection pool is shared and small: one `http.Agent` with `maxSockets: 16` (`opencode.mjs:120`) carries user sends together with every sweep (settle pass, foreign-resume reading up to 100 sessions every 30 s, question rescue every 30 s per running session, status reconcile, per-agent question reads). A user send queues behind them.
- Reused-connection resets: 2–10 a minute (`[oc] reused connection reset`). The pool keeps idle sockets with no timeout, while opencode's server (Bun) closes idle connections after 10 s by default (Bun docs, `Bun.serve` `idleTimeout`, fetched 2026-12-17: "closes connections after 10 seconds of inactivity … That includes in-flight requests where your handler is still running"). Only GET/HEAD are retried; a POST (message, form reply) on a stale socket fails.

**Not yet attributed:** the single biggest block (5–7 s every 2–3 min). The `[mem]` gauge shows that it happens, not who causes it; there is no CPU profiler in the server. Build step 2 adds one. Candidates, all HYPOTHESIS: a sweep that loads a large store or sqlite result in one go (heap +500 MB in a minute), the tracker's continuous sort/chase (stall count jumps on Dec 7, the day tracker v1 landed, #1856/#1857/#1859), the topics engine (lag step-up Dec 11, #1885–#1899).

### 2.2 Chat message (composer)

Client (`ChatPanel.tsx` submit, idle branch): the optimistic row and the running state appear at once (good). Then, before the message is posted, the renderer awaits the Auto model choice (`routing:choose`, no timeout) and then sends with `sendWithRetry`: 20 s per attempt (`PROMPT_ATTEMPT_TIMEOUT_MS`, `httpApi.ts:240`), 3 attempts with 2.5 s and 5 s waits, same message id each time.

Server (`rpc.mjs:1713` → `opencode.mjs` `sendPrompt`/`postPrompt`), all before the response:
1. writable check (job list), 2. `keepViewWindowsOpen` (tmux listing, optionally a chain lock), 3. request-tracking reserve (sync sqlite), 4. handoff admission, 5. topic hook, 6. `readMessageStrict` (opencode), 7. `syncSessionControls` (opencode `getSession`, then `switchAgent` / set model when they differ), 8. request tracking `beforePrompt` (waits up to 2 s by design), 9. the opencode prompt POST, 10. `afterPrompt`.

With opencode at p95 2–4 s per call and 5–7 s main-thread blocks, one attempt regularly exceeds 20 s. The retries are safe (opencode answers a repeated id with the original message) but after the third the client shows "Couldn't confirm it was sent", **removes the row from the transcript and puts the text back in the composer** (`ChatPanel.tsx` catch block). The message was in fact posted, so the user sees an error for a sent message, and sending again mints a new id: a real duplicate.

### 2.3 Question answers

Two kinds of card, same component (`QuestionCard`):

- **opencode form** (inline in chat): the card disappears at once (optimistic), then `opencode:question-reply` does two opencode calls (`getForm`, `reply`). No client timeout. A lost response after the reply landed shows the error and refetches; a retry would fail with "no pending question". Not idempotent.
- **Captured task/lead question** (Needs-you card, and inline in chat for tasks started from that chat), the path #1934 made the norm for questions: `agents:question-answer` → `taskQuestions.answer` (`taskQuestions.mjs:571`): store write (claim, `delivering`), then `deliver` **before the response**: a full prompt send into the session, or for a task `delegate.deliverToTask` (`delegate.mjs:5510`), which loads and parses the job store several times, writes it (`patchJob`), takes the session lock (`withSessionResources`, shared with the settle pass that logs 60–119 s passes today), asks opencode which sessions are busy, may sleep 2 s on purpose, and may start a task continuation (`continueJob`, which can wait for a free slot). Then a second store write, then a milestone write.
  - Needs-you (`agents/NeedsYou.tsx` `QuestionItem`): a ref guard ignores further presses; **no busy state**, so the button looks dead for the whole call.
  - In chat (`ChatPanel.tsx` `answerAnyQuestion` → `Transcript.tsx:451`): no busy state, no optimistic removal; the card stays until a refetch.
  - The existing `QuestionCard` already has the pending state ("Sending…" / "Dismissing…", buttons disabled), but it is wired only for the item-wait answer (`answerInline`).
  - Double-send guard: the `delivering` claim refuses a second answer with "Already sending your answer". It works, but the second press gives no feedback in Needs-you, and in chat it surfaces as an error.
  - A dropped connection (restart, tunnel, gateway) while the box is still delivering shows an error although the answer goes through: "error, but it was sent".

### 2.4 Voice notes, "Failed to fetch"

Client (`hooks/useVoice.ts` → `httpApi.ts` `voiceUploadNote`): one `POST /api/voice` with the raw clip; the composer is free at once and a pending row shows (good). No timeout. On a network-level failure (status 0) the pending row is **dropped**, the clip is gone from the client, and the raw message ("Failed to fetch") is shown. Only a 409 (stored, transcription failed) keeps the row and offers the existing Retry.

Server (`index.mjs` `handleVoiceUpload`, `voiceNotes.mjs` `uploadVoiceNote`): read body (16 MB cap, fine for a clip), write the audio file, call Groq **with no timeout** (`shared/groq.mjs`), write the whole `voice-notes.json` (1 MB), answer. A write error (ENOSPC: 80/39/15 log lines on Dec 15/16/17; empty `voice-notes.json.tmp-*` files from Dec 15) is not caught: the async handler rejects and **no response is ever sent**, so the client hangs until the connection is cut.

Why the browser says "Failed to fetch" instead of a status: the renderer is a `file://` page, so every box call is cross-origin. Any response not written by manta-server (a restart gap, a Cloudflare 502/524 page) carries no `Access-Control-Allow-Origin` header, and Chromium reports it as a network failure. Cloudflare's own limits (docs fetched 2026-12-17): Proxy Read Timeout 125 s (524), Proxy Write Timeout 30 s (524, not adjustable). So "Failed to fetch" covers: a box restart, a tunnel restart, a stalled box past the tunnel's limits, and a handler that never answers.

### 2.5 Restarts

| Date | manta-server restarts (journal) | Other |
|---|---|---|
| Dec 15 | 12:15, 14:24 | |
| Dec 16 | 11:45 (crash, SIGBUS, core dump), 14:45, 15:43 | opencode 14:40 |
| Dec 17 | 02:22, 10:21, 12:13 | opencode 12:17 |

Each restart: the probe sees ~25 s of refused connections, then 9 s responses while the server warms up. `manta-tunnel.service` has `Requires=manta-server.service`, so the tunnel is stopped and restarted with every server restart (tunnel log: "Connection terminated … no more connections active and exiting" at each one). manta-server has no SIGTERM handler: in-flight requests are cut (exit 143). The plugin tools inside opencode (Bun) see these gaps as "The socket connection was closed unexpectedly" and "Unable to connect", Bun's wording for a reset and a refused connection: the errors in the lead's brief.

### 2.6 What regressed, by date

| When | What changed | Effect seen |
|---|---|---|
| Dec 7–8 | Tracker v1 (#1856, #1857), continuous sort/chase (#1859) | >3 s blocks go from 38–87 to 278–619 minutes/day (HYPOTHESIS on cause, confirmed timing) |
| Dec 10–11 | Topics engine and migration (#1885–#1899), one-row sidebar (#1896) | share of minutes with p99 > 500 ms: 11% → 37–58% (timing only) |
| Dec 15 | Questions never stop a session (#1934); answer inline in Needs-you (#1926) | answering became a full delivery done before the response, on a card with no pending state (CONFIRMED by code) |
| Dec 15–17 | Disk at 95–100% | ENOSPC in store writes; unanswered voice uploads (CONFIRMED by code + log) |
| Dec 17 | Question rescue every 30 s per running session and placeholder retries (#1945), foreign-resume sweep every 30 s (#1944) | more opencode reads in the shared 16-socket pool; deployed 12:13, too recent to show in daily numbers |
| Every day | 2–4 deploy restarts, tunnel tied to the server | ~25 s outages, in-flight sends cut |

Gap: the renderer sends no telemetry (`ship()` is a no-op without a client token; the Axiom dataset holds only server events), and the server logs no per-route latency. Client-side timings are therefore inferred, not measured. Build step 2 closes the server half.

## 3. Root causes

- **RC1, saturated main thread.** Whole-file JSON stores rewritten and re-parsed many times a minute, sync sqlite, a growing set of sweeps, and an unattributed 5–7 s periodic block keep manta-server's one thread ~70% busy. Every request, including each send, waits behind them. (CONFIRMED for the store churn and the lag; HYPOTHESIS for the biggest single block.)
- **RC2, slow work on the response path.** Each send path finishes all its work (several opencode calls, store writes, locks, sometimes a task launch) before acknowledging, and user sends share a 16-socket pool with background reads. (CONFIRMED by code.)
- **RC3, client timeouts shorter than the box's real work, with no reconciliation.** The client stops waiting (20 s per message attempt; the network or tunnel for answers and voice) while the box completes the send, and the client then reports failure without asking the box what happened. (CONFIRMED by code.)
- **RC4, missing pending feedback.** The question cards don't show that a press was taken, and the double-press guard is silent. (CONFIRMED by code and its own comment.)
- **RC5, failures that aren't answers.** Uncaught write errors leave requests unanswered; restarts cut in-flight requests and the tunnel; a POST on a stale opencode socket isn't retried. (CONFIRMED.)

## 4. Design

Principle: **show the press at once, acknowledge once the intent is durable, do the heavy work after the response, and make every send idempotent so a retry or a reconnect can only confirm, never duplicate.** No new control: every state below reuses a surface that exists (the question card's "Sending…" / "Submit again", the composer's optimistic row and pending card, the voice pending row and its Retry, the existing send-error line).

### 4.1 Instant feedback on existing controls (renderer)

- `QuestionCard` gets `busy` from every host, not only the item-wait answer: Needs-you `QuestionItem`, the in-chat task question (`answerAnyQuestion`) and the in-chat opencode form. The press sets "Sending…" and disables the buttons in the same frame; a second press is impossible rather than ignored.
- After the box acknowledges, the card leaves (Needs-you: the existing `onDone` line "Answer sent to …"; chat: removed like an opencode form today). If delivery later fails, the box's hint brings it back with the existing failed state ("Submit again" and the error).
- Pending state is pure local state set before any `await`; no work before it on the click path (performance guide: keep the input handler under 50 ms).

### 4.2 Fast acknowledgement, work after the response (box)

- **Question answers** (`taskQuestions.answer`): keep the claim (it is already the durable record: `delivering`, `sent.messageID`) and **respond right after it is written**, `{state: "sending"}`. Run `deliver` and the bookkeeping after the response, in the same order as today; on completion send the existing hint so the cards refetch. The sweep that settles lost claims stays the backstop for a restart mid-delivery. Same answer twice → `unchanged` (already true), never an error.
- **opencode form reply**: make it idempotent: if the form is already gone and the session's timeline shows it answered with the same answer, return success, not "no pending question".
- **Chat message**: the box answers once the message is **durably queued** for delivery, keyed by the message id the composer already mints. Delivery (writable check, window promotion, tracking, handoff admission, controls sync, the opencode POST) runs right after the response, with retries on transient errors, and its outcome (`delivered` / `failed: reason`) goes out on the existing `/events` stream for that session. A repeated POST with the same id returns the current state of that id. The canonical message replacing the optimistic row (existing behaviour) is the normal "delivered" signal; the `failed` frame restores the draft and shows the existing error copy.
  - Refusals that must stay synchronous (read-only session, unknown topic, idempotency conflict, no healthy model) are cheap checks and are answered before queueing.
  - Assumption: a small per-message durable record is enough (the requests store already reserves by message id; reuse it or a tiny append-only file). The design choice of store is the builder's, bounded by: no whole-file rewrite per send, no sync sqlite on the main thread.
- **Voice note**: the client mints the note id and sends it (`x-note-id`). The box stores the audio, then transcribes with a deadline (30 s, `AbortSignal.timeout`) and answers. A repeat with the same id returns the stored note (transcribing again only if the transcript is empty). Every handler error, including ENOSPC, becomes a JSON error with CORS headers ("The box's disk is full; the clip is kept on this device, try again").

### 4.3 Matching timeouts, retries and reconciliation (client)

- One rule: a client deadline is a moment to **ask the box**, not to declare failure. On a transient failure or deadline, the client looks the item up by its id: a message (`opencode:message` by id, existing channel), a question (its state from the questions list), a voice note (`voiceListNotes` for the session, by note id). Found → show it as sent, no error. Not found and the box reachable → retry with the same id. Box unreachable → keep the row in a pending state (composer: the optimistic row stays, marked unconfirmed in the existing pending card; voice: the pending row stays with its existing Retry, clip kept in memory) and reconcile when `/events` reconnects.
- The optimistic chat row is never stripped while the outcome is unknown; the draft is restored only on a definite refusal or a `failed` outcome.
- Deadlines, all native (`AbortSignal.timeout` / `AbortSignal.any`, JS guide): ack calls 10 s (box ack budget is 0.5 s; 10 s means the box or the path is down), voice upload 45 s (30 s transcription + transfer), and the existing retry spacing kept (2.5 s, 5 s). Unbounded `rpc()` stays only for genuinely long operations, never for a send.

### 4.4 Main-thread blockers (box)

1. **Attribution first (built, step 2, as shipped in #1951):** a watchdog worker thread samples the frozen main thread from outside (a forward 30 s sample after the `[mem]` gauge fires would mostly miss a block that comes every 2–3 min). The main thread stamps a heartbeat every 200 ms; when it is 1.5 s stale the worker starts the V8 profiler through an inspector session on the main thread (2 ms sampling), and stops it when the heartbeat moves. A freeze of 2 s or more is kept: one `[cpu-profile]` line with the top 10 functions by self time, and a `.cpuprofile` file. Measured on Node 22 (Freestyle): starting the profiler is itself main-thread work, **about 0.5 s at a 470 MB heap** (start ack 488–565 ms), and V8 can take up to ~0.9 s to serve the first command inside a native-heavy freeze. So: at most one start per 5 minutes (kept or thrown away), the start cost is taken out of the reported freeze length, at most one kept profile per 30 minutes and 12 per day, at most 8 MiB per file, newest 12 kept, in `MANTA_PROFILE_DIR` (else `cpu-profiles` inside the config's `trialDir`, else `~/.manta`). With under 5 GiB free there, the sampling and the log line still happen and only the file is skipped. Plus per-poller durations and per-route latency, one `[latency] rpc|http|poller 60s | name n= p50= p95= max= sum= | ...` line per kind per minute (`docs/repo-notes/release-box-runtime.md`).
2. **Job store churn:** stop rewriting the whole 3.4 MB job list for progress and activity updates (17 writes/min). Options for the builder: keep the churny fields (activity, progress, milestones) in their own small per-job files or a store off the main thread, and keep `delegate-jobs.json` for state changes only; and make readers use the shared parsed snapshot instead of `readFileSync` + `JSON.parse`. Target: ≤1 job-list write a minute in steady state, no main-thread block > 50 ms from it.
3. **The top blockers the profile names**, fixed by the established rule (`docs/repo-notes/opencode-v2-upgrade.md`: a read that can't be answered in ~100 ms runs in `dbTasks` behind a time budget, never on the main thread); sync sqlite writes in the send path move off it.
4. **Wasted opencode reads:** a read that answers `LocationNotFoundError` / `SessionNotFoundError` marks that session gone for the caller (negative cache) instead of "no pending items" forever; the log line names its caller.
5. **opencode pool:** a separate small pool for user-initiated calls (sends, answers, form replies) so they never queue behind sweeps; idle sockets closed before opencode's 10 s idle limit (e.g. after 4 s); a POST that carries an idempotency id (message, answer) is retried once on a reused-socket reset, like GETs are today.

### 4.5 Restarts

- manta-server handles SIGTERM (built, step 7, `src/server/drain.mjs`): stop accepting (a new request gets a readable 503 + Retry-After + CORS), let in-flight requests finish for up to 6 s, end the `/events` streams and close every WebSocket with 1012 (up to 1 s), flush pending store writes (3 s cap), exit. 6 + 1 + 3 = 10 s fits the unit's existing 10 s stop timeout, so a box whose unit was never patched (updated by git and restart) still finishes its flush before systemd's SIGKILL. A crash does not drain. Durable send queue (4.2) means a send acknowledged before the restart is delivered after it.
- Decouple the tunnel from server restarts (`Requires=` → `Wants=` or a `BindsTo`-free ordering) so a deploy doesn't also drop and re-establish the Cloudflare connections. The installer owns the unit file (`docs/repo-notes/release-box-install.md`); the change goes there, not by hand on the box.

## 5. Acceptance criteria

Measured on the live box at today's load (≥10 running jobs, daytime), over one working day, from the server logs added in step 2 and the existing `[mem]` gauge:

| # | Criterion | Budget |
|---|---|---|
| A1 | Pressed Send / Submit / mic-release shows its pending state | same frame, < 100 ms (Playwright, box mocked with a 10 s delay) |
| A2 | Box acknowledgement of `opencode:prompt`, `agents:question-answer`, `opencode:question-reply` (handler entry → response) | p95 < 500 ms, p99 < 1.5 s |
| A3 | Voice upload: audio stored and answered | p95 < 1 s plus transcription; transcription deadline 30 s; total p95 < 5 s for a 30 s clip |
| A4 | Event loop | p99 < 100 ms in ≥ 95% of minutes; no block > 1 s in ≥ 99% of minutes |
| A5 | Unauthenticated probe (stall recorder) | p95 < 200 ms; zero 10 s timeouts outside restarts |
| A6 | "Error but sent" | 0 in the load replay: every send that reached the box ends shown as sent |
| A7 | Duplicates | 0: a retry, a reconnect, a double press or a restart never produces a second message, answer or voice note |
| A8 | Restart mid-send | the send is delivered once and shown as sent after reconnect, or shown failed with the draft or clip kept; never both, never lost |
| A9 | A box write error (disk full) on any send route | a JSON error with CORS headers within 1 s, never an unanswered request |
| A10 | Wasted reads | `LocationNotFound` lines < 10 a day |

## 6. Test plan

- **Unit (box):** answer returns after the claim and delivers after; repeat answer → `unchanged`; form reply idempotent; send queue dedupes by id and reports state; voice upload dedupes by note id; ENOSPC → 507/500 JSON with CORS; negative cache on `LocationNotFound`; POST retry on a reused-socket reset only when an id is present.
- **Unit (renderer):** every `QuestionCard` host passes `busy`; reconcile-by-id before showing an error (message, question, voice); the optimistic row survives an unknown outcome; the voice pending row survives status 0 with Retry.
- **Integration:** a fake opencode that answers in 3 s with a 10 s idle reset, a fake Groq that hangs; assert A2, A6, A7.
- **Load replay** (Freestyle VM, never this box): a box started with copies of today's store files (`delegate-jobs.json` 3.4 MB, `handoffs.json` 8.5 MB, `routines.json`, `usage-history.json`), 10 fake running jobs, all pollers on, the fake opencode above, and a client driving 1 send/s mixed (60% messages, 30% answers, 10% voice), double presses and two clients on one session; one manta-server SIGTERM mid-run. Report A2–A8 before and after each build step; the "before" run on current `main` is the baseline.
- **Live check after each merge:** a day of the new latency lines and the `[mem]` gauge against A2, A4, A5, A10; the lead runs it (a `routine_create` one-off the day after each deploy, per the "check later" rule).

## 7. Build order (smallest, highest value first)

1. **Question answers respond fast and show it.** `busy` on every `QuestionCard` host; `taskQuestions.answer` acknowledges after the claim and delivers after the response; form reply idempotent. Fixes the user's first complaint without touching the box's load.
2. **See the box.** Auto CPU profile of freezes over 2 s (watchdog worker, one start per 5 min, ~0.5 s start cost at a 470 MB heap), per-route and per-poller latency lines. Small, and it names the 5–7 s block for step 6.
3. **Reconcile instead of failing.** Client reconcile-by-id for messages, questions, voice; keep the optimistic row and the voice clip on an unknown outcome; client-minted voice note id; Groq deadline; catch write errors on send routes with a CORS-bearing JSON answer.
4. **opencode pool and wasted reads.** Separate user lane, idle-socket timeout under 10 s, POST retry with id, negative cache for gone locations.
5. **Chat message acknowledged once queued.** The durable send queue, delivery after the response, `delivered`/`failed` frames.
6. **Main-thread blockers.** Job-store churn (≤1 write/min), then the top three from the profile.
7. **Restarts.** SIGTERM drain (6 s deadline, inside the existing 10 s stop timeout), tunnel decoupled from the server unit.

Steps 1, 3 and 4 are independent and can be built in parallel; 5 depends on 2's latency lines to prove A2; 6 depends on 2.

## 8. Risks

- **Acknowledging before delivery moves failures later.** A send shown "sent" (box-accepted) can still fail at delivery. Mitigation: the `failed` frame and hint bring the card or draft back with the existing error; the acceptance test A8 covers it. The copy must say "sending" until delivered, never "delivered" on ack.
- **A durable queue adds a second source of truth** next to opencode's message list. Keep it a delivery log keyed by message id, pruned once opencode has the message; opencode stays the record.
- **Profiler overhead.** Starting the profiler is a pause of about 0.5 s on the main thread at a 470 MB heap (measured), taken inside a freeze that is already over 1.5 s; capped at one start per 5 minutes. Sampling itself (2 ms) adds a few percent while a freeze lasts, and nothing otherwise.
- **Store change for jobs** touches the most-read file on the box; readers must keep the "unreadable is not empty" rule (`loadJobsStrict`).
- **Opencode's idle limit is inferred** from Bun's default; whether opencode overrides `idleTimeout` is unverified. The reused-reset counter (2–10/min) is the live evidence; step 4 measures it before and after.
- **Desktop path through the tunnel is assumed** for the "Failed to fetch" mechanism. A tailnet-direct client would see a reset instead of a CORS-less gateway page; the fixes are the same.

## 9. Open questions (for the user)

1. **New status wording on a message that is queued but not yet delivered.** The design reuses the pending card's existing "sending…" row; if the box is unreachable for longer than ~10 s, should the row say so ("waiting for the box") in that same place? That is new copy on an existing surface, not a new control; it still needs your yes.
2. **Deploy restarts.** Two to four restarts a day each cut sends for ~25 s. Is it acceptable to batch box deploys (for example at most twice a day) until step 7 lands?
3. **Disk.** The root disk at 95–100% causes real write failures (ENOSPC daily). Freeing it is outside this spec; who owns it?

## Modern web guidance consulted

- `js`: native deadlines with `AbortSignal.timeout(ms)` and `AbortSignal.any([...])` for the client deadlines in 4.3; a timeout rejects with `TimeoutError`, not `AbortError`, which the existing `isTransientSendError` already relies on.
- `performance`: keep the click path under 50 ms so the pending state paints in the same frame (A1).
- `spinner` checked: not applied, the design reuses the card's existing "Sending…" label rather than adding an indicator.
