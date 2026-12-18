# delegate tool and the background-job engine

Read this on demand: delegate.mjs, background jobs, job cap, worktrees, Fleet task rows. Moved out of the root AGENTS.md with the text unchanged.

## Background delegation — MantaUI-native AI tool (`src/server/delegate.mjs`)

The sixth **MantaUI-native opencode tool**: the remote AI can kick off a
long-running task in a BACKGROUND opencode session (its own git worktree +
chat-mode tmux window) so the main conversation is NOT blocked, and the
result is delivered back as a separate later message when the job finishes.
Same "MantaUI tools" pattern as schedule/serve-page/peers/notify/secrets
(`docs/manta-tools-scheduler.md`). Key facts:

**TERMINOLOGY — "subagent" means three different things, and conflating them
sends you to the wrong half of the codebase.** All three are colloquially "a
subagent"; only the third one is this section.

| Term | Started by | Surface | Owns |
|---|---|---|---|
| **inline subagent** | the `task` tool (foreground) | the TRANSCRIPT — collapsed card, expand for the child's turns (see "Subagent rendering") | nothing: no tmux window, no worktree, no branch, and **no sidebar row, ever** |
| **backgrounded subagent** | the `task` tool with `background: true` | a nested SIDEBAR ROW under the session that started it | its own opencode session + tmux window, but **no worktree** |
| **background job**, a.k.a. **delegated subagent** | the `delegate` tool | a nested SIDEBAR ROW under the session that started it | its own opencode session, tmux window, git worktree + branch |

All three coexist deliberately (the model picks per task) and nothing about
one implies the other. So "delegated subagents don't show in the rail" is a
bug report about THIS section, while "inline subagents don't show in the
rail" is very likely someone looking at `task` children run in the
foreground, which are working as designed — they never get a row. A
backgrounded subagent and a background job DO both get a rail row now; the
difference between those two is the worktree. When writing user-facing copy
prefer **"background job"** for the `delegate` kind — the rail row, branch
and worktree all belong to it.

- **OpenCode tool** — the installed V2 plugin and standalone V1 registrar
  share the implementation (`docs/opencode-tools/INSTALL.md`). Five tools:
  `delegate`, `delegate_list`, `delegate_send`, `delegate_stop`, `delegate_extend`.
  The tool description carries the usage guidance; `docs/opencode-tools/GUIDANCE.md` only holds the never-merge / no-polling boundaries (see `guidance-sync`).
- **Thin registrar** — `fetch`es manta-server (no SSH hop). `delegate` POSTs
  `/api/delegate {prompt, model?, sessionID, directory}` → `{ok, id, job}`;
  `delegate_list` GETs `/api/delegate?sessionID=`; `delegate_stop` POSTs
  `/api/delegate/:id/stop`; `delegate_send` POSTs
  `/api/delegate/:id/send {prompt, sessionID}` and returns the server's error
  text (not a throw) on a refusal. `execute` returns promptly; the engine owns
  the lifecycle.
- **A chat stops the jobs it started, and only those.** `delegate_stop` POSTs
  `/api/delegate/:id/stop {sessionID, messageID, callID}` → `delegateStopResponse`
  (`delegateRoute.mjs`). **The caller is verified before anything else:** the box token
  only says "something on this box", so `sessionID` is believed only when
  `verifyRequestCall` (`requests/delivery.mjs`, the check the launching tools use) finds
  the RUNNING `delegate_stop` call `messageID`/`callID` in that session's own transcript
  with exactly this job id as its input; a forged, replayed or mismatched caller is a
  403 and the engine is never asked (an unreadable transcript is a 503, also no stop).
  Then `stopOwnedJob` (`delegate.mjs`): the verified session must be the job's parent or a
  session of its handoff chain, earlier or later part alike (`callerOwnsJob`, also used
  by `delegate_send` / `delegate_extend`, which do NOT verify the calling tool call: send
  does only for request-tracked chats, extend not at all), else 403; a job that is not
  running or paused is a 409 "not running (<status>)", so stopping twice is harmless;
  then `stopJob`'s semantics. **If opencode can't interrupt the job's session (anything
  but "session not found") the job is NOT recorded as stopped**: it stays running with its
  slot, nothing is delivered, `delegate_stop` answers 502 "couldn't interrupt … still
  running" and the tool relays it. The UI (`delegate:stop`) calls `stopJob` directly and shows
  that error; the sweeper's orphan and paused-too-long stops try again on their next pass.
  **Job ids are 8 hex characters OR
  `job_<uuid>`** — a request-tracked job (every `agent_handoff` / `agent_start_task`
  task) takes the id its durable reservation minted — and `matchDelegateJobPath`
  (`delegateRoute.mjs`) is the one matcher of the `/api/delegate/:id[/action]` route.
  Before it accepted `job_<uuid>` those jobs answered 404 to stop / send / extend.
  `delegate_list` shows the job's `displayTitle` and agent (never the slug in `name`).
- **Who is "the same chat" (2026-12-15).** `callerOwnsJob` asks `deps.replacementChain(parentSessionID)`, which the box wires as `chatChainOf` (`chatChain.mjs`): the session's handoff chain PLUS its project chat's lineage (`topics.lineageOf`: the live session, every handoff part and the sessions a `/clear` left behind). So a lead chat can stop, steer, extend and continue (`agent_handoff` `continueJob`, `agents.mjs` `continuationTask` → `ownsJob`) any task its project chat started, from any part of it; another chat of the same project, a topic's old source session and a task's own session are not in the chain. `delegate_list` lists the whole chain's jobs. Known gap: a chat cleared twice loses the middle session from the lineage (`topics/core.mjs` `lineageOf`: key + the live session's chain), so a task that middle session started isn't reachable from the newest one. Tasks the tracker's dispatcher starts have the hidden tracker conversation as parent, so a lead chat does not own them (stop them from Fleet).
- **`delegate_send` to a RUNNING job steers it.** `POST /api/delegate/:id/send` first asks `delegateSteerResponse` (`delegateRoute.mjs`): a job that is `running` gets the message through `steerOwnedJob` → `deliverToTask(root, text, {steerOnly})` (the same steer the user's answers use; no new round, no new record, the job's one result still comes back). Like a stop, the calling chat is verified from its own running `delegate_send` call (same input). A task between steps or ending answers 409 "can't take a message right now"; a paused / queued / finished job falls through to the follow-up-round path. Before this a running job answered "still working — its result will arrive on its own", so a lead could not redirect a task.
- **One run = one record; `delegate_send` starts another round.** A record is
  never brought back from a terminal state. `delegate_send` (only for the
  caller's own finished, Manta-owned job) appends a NEW record on the same
  child session, worktree and branch (`attempt` + 1, `continues` → the old id)
  and marks the old one `supersededBy`; superseded records are hidden from
  `delegate_list`, the background cards and the sidebar, so a late settle of an
  old run can never touch the new one. Per-session resource lock guards every
  window/worktree side effect for a session.
- **Active-session reconciler.** The 15s reconciler adopts only background
  `task` children, as window-less `origin:"subagent"` records. API-driven
  sessions are rows derived by `sessionStatus`, not new observed records.
  Existing observed records still settle (including lost runs and inherited
  worktrees); `completionOwner:"opencode"` means no Manta result, cap, timeout
  or Pause. Adoption reuses an existing stamped window but never creates one
  or changes its owner. Opening a virtual row materialises a `user` holder;
  automatic cleanup closes only `job` holders and re-bases retained user
  holders after worktree removal. Explicit job deletion keeps its semantics.
- **Three-way mode selection is the model's choice.** `delegate`'s
  description steers it: use the built-in `task` tool in the foreground when
  you need the answer before you can continue, or with `background: true`
  for long independent work that will not edit files; use `delegate` when
  the work WILL edit files, since it is the only one that gets its own git
  worktree and branch (see the TERMINOLOGY table above). Every job costs a
  full extra model session, so the description forbids speculative fan-out
  and nested jobs.
- **The "you do NOT have the result yet" return string is load-bearing.**
  `delegate` returns immediately with the job's name + id and an explicit
  reminder that the result is NOT available yet and will arrive as a later
  message — the model must not report or guess the job's findings before
  then (this is the exact bug Claude Code had to fix). Do not soften it.
- **Server-owned engine** (`src/server/delegate.mjs`, dependency-injected
  pure logic + injected I/O, mirrors `capabilities.mjs`). **Every job is
  `engine:"v2"`** (opencode-v2-next, Stages C1–C2); the old idle/busy-pairing completion path (`sawBusy`,
  the legacy `finishJob`, legacy pause/resume/stop branches) is gone. `startJob`
  creates a worktree (an `isolationRequired` failure refuses and never falls
  back to the repository), registers the record FIRST with a client-minted child
  session id and result id, then creates a real V2 child under the parent with
  the preflight ruleset, moves it into its worktree when it was created
  elsewhere (`POST /api/session/{id}/move`; the child's own reported directory
  decides; the launch waits for the move's own short execution to end, which
  must never read as the job finishing), gives it a window (in `targetProject`
  when the caller names one), and sends its opening prompt. It completes from the child's RAW execution outcome
  (`settleV2Job`, the same evaluator Stage B's background command runs use —
  never the lifecycle adapter, which reads an interrupt as success) and reports
  exactly ONE result to the parent, whatever route it takes to a terminal state
  (done / failed / stopped / timed out): a V2 `synthetic` (`delivery:"queue"`,
  persisted `completionMessageId`, retried until delivered) to the parent. A pause
  interrupts at the next tool boundary and the
  `interrupted` outcome parks the job (a pause, like a resume, emits nothing);
  resume makes a fresh child (`attempt++`, same job id, result id and worktree).
  An uncertain launch is never rolled back AT ONCE, but it is never left unconfirmed either (below, "Launch visibility"). `observeEvent` (the lifecycle
  stream) only adopts background `task` subagents and finds a pausing job's tool
  boundary. **Pre-C2 records** (no `engine`) can only be leftovers of an
  upgrade and are settled once by `reconcileJobsOnBoot` (also run first by every
  sweep, so the boot call and the sweeper's first tick can overlap): a `running`
  one becomes `failed: "interrupted by upgrade"`, its child interrupted, and it
  ends through the normal terminal transition — one result to its parent,
  worktree cleanup; a `paused` one is upgraded in place to a V2 paused record
  (minted result id, `executionDirectory`, `launch.model` from its recorded
  model) and can be resumed on the V2 path; finished ones are inert history.
- **Cap of ten concurrent `running` jobs** box-wide (`MAX_RUNNING_JOBS`, `delegate.mjs`);
  an eleventh from the tracker, the inbox or the forge is refused with a clear error. **A launch a chat asks for
  (`agent_handoff`, `agent_start_task`, `delegate`: `queueIfFull`) is QUEUED instead of refused — see "The queue" below.** There is no fixed 30-minute
  timeout any more (spec `docs/superpowers/specs/2026-11-14-background-job-liveness-and-progress.md`):
  a Manta-owned job runs while it works. The 60 s sweep ends it `failed` when it
  passes its per-segment `ceilingMs` (default 4 h, `delegate.maxDurationMinutes`
  10–720; `delegate_extend` adds 15–480 min, 12 h
  at most; `endReason:"time-limit"`) or has made no progress for 15 minutes
  (`endReason:"stalled"`). Progress is the stream interpreter's activity tap
  (`streamInterp.onActivity` → `jobLiveness.mjs`, in memory): any text / reasoning
  / tool record of the job's sessions or its subagents, with a running shell
  alive until its own timeout + 5 min (or 60 min of silence when it has none).
  After a restart a job is never judged until the sweep has rebuilt its live
  picture from opencode (fail open). The end re-checks the LIVE record under
  `jobsLock` (`finishV2Job`'s `onlyIf`), so an extension can't be overtaken.
  Terminal jobs retained 7 days or 50 records, whichever bites first; the
  window + worktree are NEVER removed by the sweeper — only by an explicit delete.
  **The store is kept SMALL, and read once per change (2026-12-03: a 10.6 MB pretty-printed file, 271 superseded copies, parsed on the main thread
  until the server answered in seconds).** Retention (`applyRetention`): a superseded record counts toward no cap, only ONE survives per session
  (the one a rollback hands back) and only while its successor is in the store — a leftover whose successor was pruned goes in the same pass. A
  finished record whose launch is confirmed is slimmed (`slimJobRecord`): the child's creation `permission` and `launch.text` (read only while a
  launch is unconfirmed) go at once; once its successor's launch is confirmed it also drops `basePermission` / `projectPatterns` /
  `autonomyPolicy` / `activity`. **Kept on purpose:** `prompt` and `result` (the round's own text), `launch.messageId` / `continuation` / `model`,
  and `basePermission` / `projectPatterns` / `autonomyPolicy` on a record nothing supersedes yet — a continuation inherits them and a paused
  continuation's resume recomputes its rules from them. The file is compact JSON. `compactJobsStore` (`engine.compactStore()`) applies the same
  rules and removes stale `delegate-jobs.json.tmp-*` files (`removeStaleTempFiles`, jsonStore.mjs) at every boot — idempotent, never throws, a
  store it can't read or write is left as it was; the 60 s sweep keeps it there. **The first rewrite is preceded by a one-time copy of the original**
  (`createStoreBackup`, jsonStore.mjs: `delegate-jobs.json.pre-compact-<date>` beside the store, never overwritten by a later start, not made when the
  disk has less than the file's size + 64 MiB free): no copy → nothing is rewritten, by the boot pass or by the sweep, until one can be made (logged once). Reads: anything that only LOOKS uses the shared frozen snapshot
  (`loadJobsShared`; `loadRecordsStrict` / `jobSessionState` via `loadJobsStrictShared`, which still throws for an unreadable store); a writer keeps
  its own fresh `loadJobs` / `admitLoader`. `observeEvent` decides from the event and the live index (`liveness.jobIdOf`) before any read: only
  a finished tool of a running job's own session can be a pause boundary.
- **The store is TWO files: the list is rewritten only for a change that matters (2026-12-17, spec `docs/superpowers/specs/2026-12-17-send-responsiveness.md` §4.4.2).** `delegate-jobs.json` (3+ MB) used to be re-read, re-parsed and rewritten ~17 times a minute by progress traffic (~170 ms of frozen main thread each). Now what a RUNNING job changes by itself (`VOLATILE_KEYS`: `activity`, `model`, `lastProgressAt`, `jobProgress`: to-do list, reports, milestones, usage, file count) is written to the small `delegate-jobs.json.live` (running records only, ~7 KB), and the big file only for a launch, an end, a result, a slot, a stop, a pause (every `save(jobs)` of the engine is still a FULL save of both). **Nothing is debounced:** a progress change is on disk (atomic rename) before its writer returns, so a crash loses nothing. A reader sees one list: `loadJobs` / `loadJobsStrict` and the shared snapshots (`loadJobsShared`, `loadJobsStrictShared`) lay the live file over the running records; the overlay counts only when its `gen` equals the main file's (each full save writes a fresh `gen` into both, main first), so a crash between the two renames leaves a live file that is ignored, never a mix of two saves; an unreadable live file is warned and the main file's own copy is used. **Writing rules:** a writer that changes ONLY progress fields of running records goes through `updateRecords` (`tickActivity`, `mutateJobProgress`: the activity poller, progress reports, the to-do tap, usage/files in the sweep); it reads the shared snapshot (no parse) and writes the live file; any change outside `VOLATILE_KEYS` (and a store with no `gen`, written by an older release) is a full save. Only the real store takes that path (the defaults, or the `boundStore` pair `startSweeper` makes); a `load`/`save` a test injects is read and saved as a whole. Periodic read-only passes (sweep, liveness sweep, settle pass, delivery retry, task-question reconcile) read through `peekJobs` (the snapshot), never `load()`. Anything that reads the raw main file (scripts, `handoff/jobStore.mjs`, `readOwnerIndex`) sees a running job's progress as of the last full save: use only its non-progress fields. Tests: `delegateJobsWrites.test.mjs` (write counts, every reader, torn pair, legacy record, SIGKILL durability); numbers: `node scripts/bench-jobs-store.mjs [--root <checkout>]`.
- **A session whose folder is gone is not asked again (2026-12-17, same spec §4.4.4).** A deleted worktree answers every pending-items read (`listPermissions` / `listQuestions` / `listQuestionForms` of a session) with 404 `LocationNotFoundError`, which used to be retried and logged ~36 times a minute. `fetchPendingList` (`opencode.mjs`) remembers the session and its folder from the first such answer and answers later reads from it ("nothing pending", or the same failure for a `strict` reader) with no request, until `existsSync(folder)` is true again (a resumed job's worktree). Test: `opencodeGoneLocations.test.mjs`.
- **A job's question doesn't stop it (2026-12-15, spec `docs/superpowers/specs/2026-12-15-non-blocking-questions.md`; supersedes "Jobs can't wait on a person").** Every Manta-owned `delegate` child is created with `question` allowed (`normalizeJobRuleset(…, {allowQuestion:true})` grants it right under a leading catch-all deny; a plain job's preflight ruleset would otherwise deny it). The pump's A5 backstop (`handleQuestion`) captures the form of the job's own session OR of a subagent below it (`taskQuestions.capture`: stored, the form answered at once with `PLACEHOLDER_ANSWER`, the job keeps working) — a specialist's task, a plain job, a tracker handler, a routine run alike. A form that forbids typing, a failed reply or a 4th open question takes the old path: the question is the job's stored decision, the turn is interrupted and it ends "needs a decision" (a subagent's is just rejected). A job that ends its own turn after asking is `done` (never blocked), its result names the open question (`waitingFor`, for every job now), it holds no slot, and the user's answer continues it (`deliverToTask`: steer while it runs, else a continuation round, queued when the box is full). The ending gate (`runEndingGate`) runs for every Manta-owned job. The job prompt, `GUIDANCE.md`, the delegate tool text and the lead brief all say so; nothing tells a job it "cannot ask".
- **A question is never dropped after one failed reply (2026-12-17, spec `docs/superpowers/specs/2026-12-17-unattended-work-reliability.md` §4.D).** The placeholder reply can fail on a hiccup of opencode's HTTP surface ("socket hang up"). `taskQuestions.store` then keeps the record `open` with `pendingReply`, answers `captured:true` (so the old blocking path is NOT taken, for a job's, a chat's or a subagent's question alike) and retries the reply at 2, 5, 15, 30, 60 s, then on every 60 s sweep, logging `[supervise] question-reply-retry`. Only a form that is definitely no longer pending (opencode: `FormAlreadySettled` / not found, or absent from its session's pending forms) takes the old path at capture time; during the retries a settled form just leaves the question `open` (it outlives its turn: the user's answer still reaches the chat). 15 minutes of failed replies gives the record up as `failed` (Needs you then lists the pending form itself). Needs you hides the pending form of a record still owed its reply (`pendingReplyFormIds`). Beside the capture: `chatQuestionRescue.mjs` — the capture sweep (every 30 s: each running session's pending forms, one read per session, because opencode's box-wide form list is scoped to ONE folder; a form pending >60 s with no stored question is captured, `[supervise] capture-sweep`) and the aborted-question keeper (a form the box could not capture is remembered; when its tool call then fails as `aborted` (not "The user dismissed this question") the question is stored from the form: `taskQuestions.keepAborted`, no reply, no 3-open limit). E2E on the pinned binary: `scripts/opencode-v2/durable-question.e2e.mjs`.
- **A lead chat that died with work in flight is woken, or its user told once (2026-12-17, spec `docs/superpowers/specs/2026-12-17-unattended-work-reliability.md` §4.C, level 1 of the supervision tree).** `chatSupervisor.mjs` (pure, injected reads, no model call) is fed the lifecycle events (`observeLifecycleEvent`, right after the usage-stop engine) and judges every chat Manta leads (`agents.supervisedChat`: a project's chat, or the lead's own conversation; never a task or a specialist's chat). It acts only when BOTH hold: the last turn ended abnormally (failed; interrupted by something that is not the user; or aborted by the supervisor after 30 min with no event and no tool running: a running tool is never cut, and a turn whose start the box never saw is never cut) AND the chat still has work in flight (`chatSupervisorReaders.mjs`: tasks it launched running/queued across its handoff chain, results finished since its last normal turn with `completionDelivery` pending/delivered/deferred, check-ins, tracker items on a step only Manta handles for the project's lead chat, tracker posts and answers that arrived since its last normal turn, or a turn cut mid-step). Transient failures (no-route, 5xx, network, an interrupt) are woken at +1, +5, +30 min from each failed end, at most 3 per incident (an interrupt nobody can explain: once, since a Stop from a client the box doesn't see looks the same); a plan limit with a known reset (`providerLimits.limitOf`, read when the chat is judged) is woken at the reset; anything else (auth, "Agent not found", context overflow, unknown) or retries/budget used up is reported ONCE to the user's Manta conversation (`notify` for that conversation itself, and one `notify` when 3 chats stop for the same reason inside a minute). The wake is a "Keep going" with a note of what is pending, sent through `promptDelivery` with NO model: the platform never picks or swaps one. Budgets: 3 per incident, 6/hour and 30/day per chat, never two prompts to a chat within a minute, one wake a second box-wide, one report per incident (a chat over its hourly/daily budget is reported once an hour). **The user's Stop** (`opencode:abort` in `rpc.mjs`) is recorded BEFORE the interrupt is sent (`noteUserStop`); a turn ending within 60 s of one is the user's and is never woken or reported until the user writes again (`noteUserPrompt`, from the prompt-origin recorder). Other inputs: a foreign resume (`foreignResume.mjs` `onForeignResume`: a wake event, and ANY failure of that chat is transient: the night's 401s), a result/post/answer reaching the chat (`noteArrival`, wrapped around `postSynthetic` / the agents' `postPrompt` / the question answer send), a 60 s sweep, and — at boot and on every stream (re)connect, then every 10 min — a read of the newest 20 timeline records of the chats the box has work for (`oc.readLastTurnEnd`; opencode's timeline `type` filter has no "idle"), an abnormal end older than 12 h being history. Log lines (one per action): `[supervise] wake session=… class=… attempt=n/3 pending=…`, `escalate session=… to=… reason=…`, `abort-stuck session=… idle=<min>`, and a daily count line. **Durable state (review round 1):** `chatSupervisorStore.mjs` keeps `~/.manta/chat-supervisor.json` (atomic write): the user's Stops (kept 24 h; a Stop covers an end up to 60 s after it and any end before it, so a restart reading the stored `interrupted` end never takes it for a crash; `noteUserStop` resolves only once the file is written and `opencode:abort` awaits it before the interrupt; cleared when the user writes) and, per chat, the wake times (the hourly/daily budgets), the budget-report time and the incident (`{ endAt, wakes, escalated }`: wakes used carry over a restart; an escalated end, matched within 2 min, is neither woken nor reported again; cleared by a normal turn). A write that fails is warned (throttled), never silent. Memory: a chat whose abnormal end is older than 12 h is dropped from the live map (not a plan-limit wait whose reset is still ahead). **Known limits (not fixed):** (1) a foreign resume is told to the supervisor when `foreignResume` logs it, which can be before the failure it causes is written; the supervisor re-reads the store at every sweep, and a takeover whose failure lands after the chat was last judged is found one sweep later, and a foreign-resume mark is kept 10 min; the replay does not exercise it on the real binary. (2) `readLastTurnEnd` reads only the newest 20 timeline records (opencode's timeline `type` filter has no `idle`), so a chat with more than 20 records after its last end looks like it has no end, and `succeededAt` is null when no normal end is in that window (the "results since the last normal turn" cut then falls back to 24 h). (3) A plan-limit wait is not adopted after a restart if its end is older than 12 h (the user's armed usage-resume entry covers those). E2E (the night replayed on the pinned binary): `scripts/opencode-v2/chat-supervisor.e2e.mjs`.
- **Progress on the record.** `job.jobProgress` (label, checklist from the
  job's `todo_write`, reported steps, plan revision + bar, milestones, files,
  usage) is persisted under `jobsLock`; `listJobs` / `delegate.updated` carry
  the computed wire `view` (`jobViews.mjs`, `jobProgressView.mjs`; `rev.n`
  bumps on semantic change, publishes coalesced to 5 s per job). The evidence
  log `~/.manta/delegate-liveness.jsonl` records every Manta-owned terminal
  segment for the follow-up routine.
- **Lost runs.** V2 records no outcome for a turn killed by an opencode restart/crash and never resumes it — the child just leaves the active set, so a job (opencode-owned ones have no timeout) would stay `running` forever. `settleV2Job` (driven by the 60 s sweep and the reconnect reconcile) judges a run lost only when the child was seen not-active with no fresh outcome on ≥ 2 checks spanning `LOST_RUN_GRACE_MS` (90 s), `time.updated` unchanged, no active descendant and no pending permission/question; it then ends through `finishV2Job` (stopRequested → stopped, Manta-owned pauseRequested → paused, else `failed` "the run was cut off — opencode stopped before it finished"). The absence record is in memory (a restart only restarts the grace); a failed read leaves it unchanged; unconfirmed launches and handoff-pending jobs are never judged. Tests: `delegateLostRuns.test.mjs`.
- **A job's own background shell command keeps the job running (tracker #9).** A shell started with `background: true` (or moved there with ctrl+b)
  returns at once and the agent ends its turn, so the turn's outcome used to finish the job with "running on the VM, I'll report" and no result.
  opencode posts the command's result as a `synthetic` (`metadata.shellID`, `state` completed|error|cancelled) into the SAME session and wakes it, so
  `settleV2Job` (`judgeBackgroundShells`, after the descendant check) holds the job (`reason:"background-shell"`) while a backgrounded shell in the
  child's assistant records has no result (still listed by `GET /api/shell` → `listShells`, or the inbox is not empty), and folds the result's time
  into the same `reply-pending` rule as a background subagent's. Completion evidence is the synthetic in the timeline, never the shell list (a finished
  shell leaves it). A command that is neither listed nor reported, or whose `cancelled` result (a restart posts it with `resume:false`) was never
  answered, ends the job after `LOST_RUN_GRACE_MS` over ≥ 2 checks with "Its background command "…" was cut off before it finished." added to the result.
  Liveness counts the waiting commands as running shells with no timeout (`setBackgroundShells`; 60 min of silence, and the sweep reads their output by
  cursor, only for those jobs, so growth is progress). A job that ends without them finishing — Stop, pause, time limit, stall — terminates its own
  (and its descendants') commands (`killJobShells` → `removeShell`, best effort, logged). The brief gets one paragraph (end your turn; you are woken with
  the result; never report one you haven't seen). Live proof against the pinned binary: `scripts/opencode-v2/background-shell.e2e.mjs`; unit tests:
  `delegateBackgroundShells.test.mjs`. The judgement itself lives in `src/server/sessionShells.mjs` (`judgeSessionShells`, one per-session function; delegate's `judgeBackgroundShells` is a thin wrapper that adds the liveness picture), shared with routine runs (see `docs/repo-notes/tool-routines.md`).
- **A finished job gives its slot back within a minute, even while opencode is slow (2026-12-14, spec `docs/reviews/2026-12-14-slots-queue-needs-you-topics.md` §D).** The settle step (`reconcileV2Jobs`) runs on its OWN 30 s poller with its own guard; the 60 s sweep (result retries, cleanup, liveness, retention) no longer contains it, so neither can delay the other. Every opencode read on the settle / sweep path (`limitReads` in `delegate.mjs`: `readSession`, `listActiveIds`, `listChildSessions`, `listRawTimeline`, `listInbox`, `listMessages`, …) and the git reads of a job's end (`limitGit`) give up after 15 s — "unknown", which settle already treats as "not decided yet" — and abort their request. A running job whose event-path settle was inconclusive (`RECHECK_REASONS`) is looked at again alone 15 s, 45 s, 2 min and 5 min after the event (in memory, one chain per job; the sweep stays the backstop); the re-check is the same `settleV2Job`, so nothing new decides an end. The liveness line carries `settledBy` (`event` | `recheck` | `sweep`) and `idleAt`, and a settle pass over 60 s logs `[delegate] settle pass took Ns (n jobs)`. `node scripts/settle-lag-report.mjs --log <copy of delegate-liveness.jsonl>` prints the per-day lag (p50 / p90 / max / over 10 and 30 min). Do not special-case reviewer or tracker jobs, and do not change what counts as finished. **A job that finished well but whose transcript read times out** is left running (`result-unread`) rather than written `done` with no result: the first such read stores `resultUnreadSince` on the record (persisted), which exempts the job from the stall rule for good (only a read that works, or the job's time-limit ceiling, ends it); the re-checks and the 30 s poller keep re-reading. There is deliberately no separate recovery path: while the transcript keeps timing out the job HOLDS ITS SLOT until the ceiling. Each re-read logs `finished well but its result is still unread (held …)`, and one `WARNING … held its slot for …` is logged once past 30 min. Settle also runs (and may end the job) before a stall verdict, and the settle pass reads up to 4 jobs at once.
- **The queue (2026-12-14, spec `docs/reviews/2026-12-14-slots-queue-needs-you-topics.md` §C; reverses the old "no `queued` state — a job either starts or is refused").** A launch that a chat asked for (the three chat tools pass `queueIfFull`) and that finds the box full is kept in the job store as `status:"queued"` (`queuedAt`; `launchState:"queued"`, or `"request-reserved"` for a request-bound one) instead of being refused with `CAP_ERROR` / `HANDOFF_BUSY`. The record is made by `registerJob` (`startJobV2`) under `jobsLock`, with its ids minted then (job id, child session id, launch and result message ids), and holds **no slot** (`countsTowardCap` counts `running` only) and **nothing else**: no child session, worktree, window, ruleset or opening prompt. Its `queued.input` is the launch's input as plain data (the functions of it — the specialist's autonomy check, an agent chat's ownership check — are dropped; `autonomyFlags` / `chatOwner` let the agents engine's `restoreQueuedInput` give them back at the start, wired with `delegateEngine.setQueueRestorer`; a record that needs them waits until that is wired). `startQueued(deps)` runs after every terminal write (`notifyJobEnded`), on every 30 s settle pass and at boot (`reconcileV2`, after the re-check), and starts the OLDEST queued record (`queuedAt`, across every project) while `running < MAX_RUNNING_JOBS`: it calls the ordinary `startJob` with `queuedJobId`, which re-asks only the cap under the lock, reuses the record's ids and replaces the record by the real one (same id), then `launchDelegate` as for any launch — the start re-routes the model, re-reads the autonomy settings and makes the worktree then, never at queue time. A start that is refused or fails ends the record `failed` (`endReason:"never-started"`) with the reason and the asking chat gets that ONE result; a record queued longer than `QUEUE_MAX_WAIT_MS` (24 h) ends the same way ("waited 24 h for a slot"). `deps.queuedStartGate(record)` (`engine.setQueuedStartGate`, `{ ok }` / `{ ok:false, reason }`) is the background budget asked again at the start: a refusal leaves the record queued with `waitReason:"budget"` (and does not hold back the tracker) and the next pass asks again. **It is not wired in production today:** a chat's task is not budget-gated when it starts immediately, so there is nothing to ask again. Fairness: a new chat launch never jumps older queued work (it queues behind it while a pass has not started them yet); the tracker's own launch (`trackerRefOf`) never queues, is refused with `CAP_ERROR` (→ `CAPACITY`, its wording unchanged) once `TRACKER_MAX_RUNNING` (`MAX_RUNNING_JOBS − 2` = 8) tracker tasks run, and is refused while a slot-waiting queued chat task exists, so the chat task takes a freed slot first. The same chat asking for the same work again (`parentSessionID` + agent + `briefKey`) gets the record it already has, with its place in line. **Stopping** a queued record (`stopJob` / `stopOwnedJob` / `delegate_stop`, the UI's stop and delete, a parent that is gone: `cancelQueuedJob`) deletes it and posts nothing; the stop answer says `queued:true` and the tool says nothing ran. A request-bound one keeps its reservation: the operation stays `launching` (`requestDelivery.dispatch` answers `status:"queued"`), `jobPrepared` runs when it starts, `queuedStarted` then moves the operation to `started`, and a cancel / expiry settles it `never_started` (`cancelQueued`, `settledBy:"queue"`: the lead is not told to retry what was cancelled). Lists say where a queued task stands with one sentence (`waitingWords`, `src/shared/jobQueue.mjs`): `delegate_list` rows carry `queuePosition` + `waiting`, `delegate:list` `statusLabel`, and Fleet shows the task as a row whose one-liner is that sentence ("Waiting for a slot · 3rd in line"). A queued record is not a live job for the session tree (`sessionStatus` `isLiveJob`: it has no session yet). **A follow-up round** of a finished task that `agent_handoff` / `agent_start_task` send with `continueJob` is queued too (`queueIfFull` on `continueJob`): without request tracking the round is a queued SUCCESSOR record of the same task (`continues`, same child session, branch and worktree; its predecessor is `supersededBy` it, and a stop gives the predecessor back); `startQueued` finishes it through `continueJobRecord(…, { stub })` (the session is checked again, the specialist's settings are read again and a change refuses it). With request tracking a continuation is a new launch (`startJob({...old, ...input})`), so it queues like one, with `continuationAutonomy` kept as data. **Not queued:** `delegate_send`, a resume, the tracker, the inbox and forge launches — they are still refused at the cap. **The tracker's lane covers its resumes:** `resumeJob` of a paused tracker task asks the same `trackerLaneFull` question as a new tracker launch (8 slots, never a slot a queued chat task waits for). The queued dedupe key includes the project (as a running duplicate's does: the resolved project when both sides have one, else the folder). The lead brief, the three tool descriptions and `GUIDANCE.md` tell the model never to create a retry schedule for a refused or queued handoff. Tests: `src/server/delegateQueue.test.mjs`.
- **Shell-output cap trial (token savings 6, 2026-12, spec `docs/superpowers/specs/2026-12-16-token-savings-wave1.md`).** Every job `startJobV2` makes is put in an arm ONCE: `shellCap: "on" | "off"` on the record, from the parity of the first byte of the SHA-256 of its own child session id (`shellCapTrial.mjs`, `shellCapArmOf`); a resume keeps the record's arm (its fresh child gets the same stamp), a record from before the trial has none and is never capped, a queued record gets its arm when it starts (the ids are the ones it was queued with). `launchDelegate` stamps the child's metadata `manta.shellCap`. The manta plugin's `execute.after` hook (`docs/opencode-plugins-v2/manta/lib/shellCap.ts`) reads that stamp (once per session) and, for "on" only, rewrites a built-in `shell` result over 20,000 characters, once, as it arrives: first 4,000 characters, one note (characters cut + path of the full output), the failure lines of the cut middle (up to 3,000 characters), last 12,000. Never history, never another tool, never without a file to point to (a result OpenCode already cut whose own file can't be read stays as OpenCode cut it; otherwise OpenCode's own `shell/<project>/<id>.out` when it already cut the result; else a copy in `tool-output/tool_<hex>`, which OpenCode's cleanup removes after 7 days). A tracked follow-up round (a new launch, new session id) takes its task's arm and key from the round it continues (`shellCapFrom`), never a fresh draw; the child's metadata also carries `shellCapTask` (the task's first round id), `shellCapRound` (this job record) and `shellCapItem` (tracker item). `runtime-report.mjs` §6b splits by arm and counts per JOB (sessions sharing a task key, subagents included, are one job) plus rounds per tracker item (`scripts/audit/tokens/shellCapArms.mjs`). To end the trial make `shellCapArmOf` answer "off" and record why (spec AC6.4); there is no date in the code. Tests: `scripts/opencode-v2/shell-cap.test.mjs`, `shell-cap.e2e.mjs` (real binary), `src/server/shellCapTrial.test.mjs`, `delegateV2Jobs.test.mjs` ("shell cap trial").
- **No `peers`-style status/inspect tool here** — background jobs are
  ordinary sibling sessions, so `peers_inspect` already covers "what is that
  job doing", and the tool description says so. `delegate_list` is for
  answering a user's "what's running?" question, not for waiting (do NOT
  poll).
- Jobs appear in the session graph's sidebar tree, with or without a window.
- **A routine run is a job of the project chat** (`routine:{routineId,runId}` on the record, stamped on the child's metadata as `manta.routineId/runId`;
  routines-as-jobs spec `2026-12-14-…`). It launches with `premint` ids, which a QUEUED record now keeps (`queuedRecordOf`), so the run's session is known while
  it waits. At the end `deliverJobResult` asks `deps.routineResult(job)`: `null` (not a run's) → the ordinary result; `{post:false}` → the record ends
  `completionDelivery:"withheld"` and nothing is posted (clients show a "settling" card only for `pending`, so the running card just goes); `{post:true,…}` →
  the routine's findings card replaces the task's result text (`buildResultSynthetic(job, card)`); a throw keeps it `pending` for the retry (never posts the
  task's own text). `deps.afterRoutineCard(job, "delivered"|"abandoned")` tells the run's status line. A round Manta adds later (`continueJob`) drops `routine`.
  A read-only routine's job prompt says it can run commands (`canRun`), only its edit tools are denied.
- **Roles and the clean sidebar (consolidated work, phase 1, 2026-12-10).** Every row the box sends has `role` (`sessionRole`, `src/shared/sessionRail.mjs`: a delegate record naming the session — superseded ones too — is `job`; else an opencode parent is `subagent`; else a routine run, by the run store or `metadata.manta.routineId`, is `routineRun` — unless the person has typed a message of their own in it (the box's one founder test, `routineRunPerson.mjs` over `core.personTest`, read in the db worker, cached once true; the routine's own and scheduled prompts don't count), then it is a `chat` and keeps its row; the routine record and the session's metadata are untouched; else a folder `<agents folder or agents-removed-*>/<slug>/home` of a non-lead slug, by PATH so a deleted agent's old conversation counts, is `agentConversation`; no session is `terminal`; the rest, Manta's own conversations included, `chat`), `live` (running, asking, or a live job: `isLiveJob`) and, on a chat root with no message at all, `empty` + `createdAt` (one indexed read per root in the db worker, `sessionEmptiness`, cached; unknown is never empty). The desktop draws only `chat` / `terminal` roots; live non-chat work is one folded "Agent work · N" line under its chat (`buildRailGroups`, `AgentWork.tsx`); the open window keeps its row; an empty chat older than an hour has none; ⌘1..9 / ⌥⌘↑↓ follow what is drawn (`flatSessions(projects, open)`). Nothing is closed or deleted. `scripts/sidebar-roles-report.mjs` prints the before/after rows of a real box, read-only. **Work a hidden session started (the tracker's own conversation) hangs under the project's led chat:** the box (`layoutTree`) nests it under the most recently active chat Manta leads in that project (`agents.ledChatsByProject`, the same rule `trackerLedChat` uses to pick where a question is posted; read in the background, once a minute per project), wherever that chat's row is. With no such chat row it stays root-less and the desktop folds ALL of a workspace's root-less live work into ONE "Agent work · N" line (`LOOSE_WORK_KEY`).
- Nesting is the session graph (`sessionStatus.mjs`) and nothing else: Manta-owned job records, opencode's own `parentID`, and explicit `session_link`s. Nothing is inferred — an API-driven session with none of them is a root, and `session_unlink` records a suppression that makes it a root even if a link existed. `parentSessionID` on a record keeps its job listing/result routing meaning only. Records written before stage (c) may still carry a `displayParentID`; it is ignored and stripped from every wire read.
- **A task has a plain-language TITLE; `name` is only a slug.** `job.name` names the branch and the tmux window (it is slugified, e.g.
  `you-are-implementing-pr`) and must never be shown. Every row/card that shows a task (Fleet rows + Ended today + Details, Needs you, the
  recap, the chat's task cards and result card, the task panel, the sidebar row of a window-less job) reads `displayTitle(job)`
  (`src/server/jobTitle.mjs`): `job.title` → a routine task's routine name (`Refresh @x`, `Team check-up`) → a task subagent's / command's
  own name → the first sentence of `request` → a non-slug `name` → the first sentence of the prompt (up to the project brief) → "Untitled
  task". `delegate:list` rows carry it as `title`. At start `startJobV2` stores `title` + `titleSource`: a caller's own (a handoff's title,
  a refresh / check-up) is `given`; else the first sentence of the request is stored at once (`fallback`) and one `generateText` call
  (the `generateTitle` dependency: Summary model, else the asking conversation's own — same writer as auto-rename) replaces it in the
  background (`generated`), never delaying the launch; a failure or a slug answer keeps the fallback. Do not show `name` anywhere new.
- **Fleet rows are working SESSIONS, not jobs** (spec `docs/superpowers/specs/2026-11-28-fleet-redesign.md` §5b). `agents:tasks` shapes
  (`shapeFleetTasks`, `agentsFleetTasks.mjs`) one row per busy top-level session of the sidebar's session tree (`syncState.snapshot().projects[].tree`
  + `sessionStatus.windowStatusMap()`); a plain subagent beneath a session is never a row, it is in that row's `subs` (title + status, shown in
  Details), but every running or paused AGENT task (specialist job: a handoff from Manta, an agent-chat task, a routine run) is its OWN `task` row, the
  agent's, with its own title and line (amended 2026-11-29: folding them into the starting chat made the page read "Manta" for work Dev and the Architect
  were doing); the starting chat is a row only while its own turn runs (`running`), a `busy` caused only by lifted agent tasks doesn't count. A row's title is the session's own title; its one-liner (`sessionLine.mjs`) is the job card's line for any session: the fresh `progress_report`
  label, else the in-progress to-do, else the last short assistant line. A job whose session isn't placed in a tree is its own `task` row; with no tree the
  rows are jobs (older boxes). Ended today groups ended jobs per top-level session. `fleetHints.mjs` turns session status frames and progress reports into
  the throttled `agentFleet` hint. Rows carry `key`/`kind`/`window` so Open session selects a chat's window; Stop and Resume belong to `task` rows only.
- Tests: `src/server/delegate.test.mjs` (model routing at spawn, nesting/cap
  refusal, finishV2Job result assembly, buildJobPrompt/buildCompletionText,
  sweep retention, stop/delete, approvals), `delegateV2Jobs.test.mjs` (the
  launch, undo, raw-outcome completion, pause/resume, exactly-one-result for
  the parent, boot reconcile of pre-C2 records),
  `delegateV2.test.mjs` (wrapped command runs, adoption), and the live-binary
  `scripts/opencode-v2/c1-smoke.mjs` — pure/IO-injected logic only, no live
  HTTP/tmux outside the smoke's sandbox.

