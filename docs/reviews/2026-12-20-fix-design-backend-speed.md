# Fix design: profiling without a budget, the remaining 2–6 s stalls, a fast backend that keeps all opencode history (2026-12-20)

Reviewed: `origin/main` @ 1ace8519 (`src/server/cpuProfile.mjs`, `blockWatchdog.mjs`, `blockProfiler.mjs`, `knowledge/gitRunner.mjs`,
`knowledge/identity.mjs`, `agents.mjs` conversations / needs-you, `opencode.mjs` pools, `ocLane.mjs`, `dbTasks.mjs`,
`docs/opencode-plugins-v2/*`). Live evidence read-only, 2026-12-20 16:30–18:16 CET: manta-server journal (`[cpu-profile]`, `[mem]`,
`[latency] gauge|rpc|oc-req`), the 26 CPU profiles still on disk, the stall recorder, opencode's journal and `opencode.log`, opencode's
DB (`sqlite3 -readonly`), `/proc` sampling of manta-server's children and of opencode's RSS. Nothing was restarted, written or deleted.

**Choices, in priority order**
1. **Profiling:** remove the daily cap, the 30-min cooldown and the 5-min start gap; keep only disk safety (size budget, free-space
   floor, never the root disk); add an on-demand capture route the box token can call. Brief B1.
2. **Stalls:** the main cause is **starting child processes** (git, tmux, gh) from a 1–2 GB process: Linux copies the whole process's
   memory map on every start, on the main thread. Fix with the established remedy, a **small spawn helper process**, plus a per-caller
   spawn counter to cut the volume. Brief B2.
3. **Opencode's memory growth is driven by us:** it grows with every "location" (a per-folder instance) opencode boots, about 5 MB
   each, ~870 a day; every boot reloads our three plugins, and our plugin code keeps a process-wide hook per load. Fix our plugin
   retention, measure with an in-process probe, and stop booting locations just to read lists. Brief B3. **No scheduled restart.**
4. **Screens:** read list views from opencode's DB (as #2040 did) and keep open questions from the event stream, instead of 7–13
   opencode calls per screen load. Brief B4.

---

## 1. Profiling and tracing (Task 1)

### What happens today (MEASURED)
- 12 profiles were taken 19 Dec 17:23 → 20 Dec 01:49; from then until now **every** freeze was refused: 11 freezes of 2.2–6.6 s
  between 16:42 and 18:00 logged `not profiled: daily cap`.
- Profiles are tiny: **12–56 KB each** (26 files read). They already go to the big volume
  (`/mnt/HC_Volume_105783934/dev-cache/agent-trials/cpu-profiles`, via `trialDir`), which has 16 GB free; the root disk has 3.5 GB
  free (96%). The disk was never the real risk at this size.
- **Starting the profiler costs the main thread 1.1–2.4 s** (logged on all 26 profiles; the code comment says 0.5 s, measured on a
  470 MB heap). That is the real cost of each profile, and why the 5-min start gap exists.
- Because the profiler only starts 1.5 s into a freeze and its start eats another 1–2 s, a profile samples only the tail: **0.2–3.8 s
  sampled out of 2.0–5.5 s freezes**. The beginning of each freeze, where its cause usually is, is missed.

### Options
| Option | Right? | Cost | Verdict |
|---|---|---|---|
| A. Keep reactive start, drop cap + cooldown + start gap | Every freeze gets a profile (tail only) | +1–2 s main thread per profiled freeze. At today's rate (~11 freezes in 78 min) ≈ 15–25 s/hour ≈ 0.5–0.7% of the hour. Disk: ~40 KB × ~200/day ≈ 8 MB/day | **Take** |
| B. Always-on profiler, rotated | Whole freeze captured | Each rotation is a new 1–2 s start; sample buffer grows between rotations | Reject: trades a freeze per rotation for coverage |
| C. Linux `perf` from outside | Zero main-thread cost | Not installed; `perf_event_paranoid=4` needs root; JS frames need a restart flag | Reject |
| D. On-demand window (add to A) | A capture of N seconds that is already running when a freeze starts gets the **whole** freeze | One start per request | **Take** |

### Choice
A + D. No budget on how often; only disk safety:
- **No daily cap, no cooldown, no start gap.** One profiling episode at a time (already the case) is the only rule. If profiler
  starts cost more than 5% of an hour's main-thread time, log one warning line; never refuse.
- **Disk:** keep the newest files while the directory's total is ≤ 512 MiB (count no longer matters); one file ≤ 64 MiB; refuse to
  write when the directory's filesystem has < 5 GiB free (unchanged, this already keeps the root disk out: 3.5 GB free). Refused
  write = the summary line is still logged (unchanged).
- **On demand:** `POST /api/diagnostics/cpu-profile {seconds: 1–300, intervalUs?}` with the box token (Bearer, like every `/api`
  route; class-2 body per BET-1460, no UI control). The main thread forwards it to the watchdog worker, which owns the only
  inspector session: start, wait, stop, summarise, write, answer `{file, bytes, summary line}`. A freeze during a capture is
  noted in the capture's line, not profiled twice. `GET /api/diagnostics/cpu-profiles` lists the files (name, size, time).
- "A short trace": a capture with a 250–1000 µs sampling interval is the trace we need for stalls (who ran, when, for how long).
  Node's `trace_events` writes into the process's working directory unless a start-up flag says otherwise, so it is out of scope
  (root-disk risk, needs a restart flag).

---

## 2. The remaining 2–6 s stalls (Task 2)

### Triage (read-only evidence)
- **Frequency (MEASURED):** 17:42–18:00, 10 freezes of 2.2–6.3 s in 18 min; `loopP99` 300–1400 ms in most minutes; `loopMax` up to
  6.3 s. Before the opencode restart and after it the pattern is the same, so it is manta-server's own work.
- **What the frozen thread was doing (MEASURED, all 26 profiles on disk, 18.3 s of sampled freeze):**
  - **56% (10.3 s) is inside `spawn`**, the synchronous part of starting a child process.
  - 94% of that spawn time (9.6 s) comes through `simple-git`, i.e. the knowledge subsystem's git runner (`knowledge/gitRunner.mjs`),
    whose hot caller is the project-identity resolver (`knowledge/identity.mjs:164`: 3–4 git commands per folder, cache 5 min).
  - The rest of the spawn time: tmux (status poller, project list), agents' landed-branch git checks, forge `gh` / login shell.
  - Other profiles: requests store reads (`get`/`all`/`prepare`, sqlite, 2 profiles), model-catalog matching (2), model ledger
    aggregation (1), JSON store reads (`readJsonSync`, several). Each is a minority.
- **Spawn volume now (MEASURED):** sampling manta-server's children for 60 s at 18:08 (RSS 1.77 GB): **465 child processes a minute**
  (~7.8/s). Most lived too short to name; of those named: git, tmux `capture-pane` / `list-windows` / `list-sessions`, `gh auth status`.
- **Why a spawn is so slow here (established, sources below):** Node 22 (we run 22.22.2) bundles a libuv that starts children with
  `fork()` on Linux; the kernel copies the parent's page tables on the calling thread, so the cost grows with RSS. Published
  measurements: 44–61 ms at 1–1.5 GB, 58 ms p50 at 1 GB, 135 ms p50 at 2.5 GB. **Our per-spawn cost is unverified**; range assumed
  40–130 ms (RSS 1.0–1.9 GB, plus swap pressure before the restart). At ~7.8 spawns/s that is 0.3–1.0 s of main-thread time per
  second, which matches the `loopP99` values and the spawn share in profiles. When several spawns are issued in one tick (a
  `Promise.all` over folders, each running 3–4 git commands), they run back-to-back before the loop yields: that is a 2–6 s freeze.
- **General cause (one sentence):** manta-server starts hundreds of short child processes a minute from a 1–2 GB process on a Node
  whose process start costs tens of milliseconds of main thread per call, and starts them in bursts.

Status: HYPOTHESIS → strongly supported. CONFIRMED for "spawn dominates the profiled freezes"; the per-spawn cost on this box and the
burst shape are confirmed by B2's counter and benchmark.

### Options
| Option | Right on the failing case and its neighbours | Cost at 10x | Fit | Build / run | Verdict |
|---|---|---|---|---|---|
| 1. **Spawn helper process** (established: Paseo merged 2026-12-17, T3 Code port; libuv 1.53 moves Linux to `posix_spawn` but no Node LTS bundles it yet) | Fixes every caller at once: git, simple-git, tmux, gh. Cost per spawn ~0.15–0.34 ms regardless of RSS (their measurements at 1.6–2 GB) | A 10x spawn rate stays cheap; helper ~50 MB RSS | One seam at boot; pass-through on libuv ≥ 1.53 (`process.versions.uv`) | Medium; one more process to supervise, falls back to direct spawn when it is down | **Take** |
| 2. Cut spawn volume only (longer identity cache, batch git questions, fewer tmux polls) | Helps the top callers; every remaining spawn still costs 40–130 ms and grows with RSS | Grows with work | Per-caller edits | Small each | **Take as well**, driven by the counter |
| 3. Move spawns to a worker thread | A fork from any thread still copies the whole process's map and holds the memory-map lock the main thread needs for page faults and GC | Same | Same seam | Medium | Reject |
| 4. Upgrade Node | No Node LTS with libuv ≥ 1.53 as of 2026-12-17 | — | — | — | Re-check monthly; the helper becomes a pass-through |

**Choice:** 1 + 2. The helper removes the class (any process start, now and by future code); the counter shows which callers still
spawn too often.

---

## 3. Why opencode grows to 8.5 GB in a day, and what in our code causes it (Task 3, steer)

Scheduled restart: dropped, per the user.

### Evidence
- **Growth shape (MEASURED, stall recorder, three consecutive opencode lifetimes):** +1.4–1.9 GB in the first hour, then
  ~175–250 MB/h, reaching 7.5–8.3 GB at 24–28 h. The same shape every day; nothing levels off.
- **What a "location" is (MEASURED, `opencode.log`):** for each folder a request names, opencode boots "location services": it parses
  the config, **loads all three of our plugins** (`manta`, `manta-claude-max`, `manta-optimizer`: 89/89/88 loads for 86 boots), starts
  file watchers (on `/`, `/etc`, `/home`, `/home/dev` and the folder: 5,226 watcher subscriptions in the log window) and spawns the
  configured MCP servers (axiom, firebase). A boot takes p50 698 ms, max 19 s (30 boots since the 17:59 restart). Idle locations are
  evicted later ("location services evicted": 15 evictions vs 81 boots in the log window).
- **How many (MEASURED, opencode journal, axiom MCP start used as the boot marker):** in the 24 h before the restart, **866 boots over
  474 folders**: 657 in job/session worktrees, **167 in the 11 agent home folders** (each booted ~15 times: evicted, then booted again
  by the next read), 34 in main project checkouts.
- **Growth follows boots, not time (MEASURED correlation, INFERRED cause):** per hour, RSS vs cumulative boots r = 0.986, slope
  **5.3 MB per boot**. Hours with few boots are flat (hours 16–19 of that lifetime: 14–32 boots/h, RSS 5.64 → 5.67 GB) and burst hours
  jump (hour 26: 75 boots, +560 MB). Since the 17:59 restart: 0.86 GB at start → 1.44 GB at 27 boots (11.5 min) → 1.45 GB at
  29 boots (16.6 min) → 1.53 GB at 36 boots (19.8 min). Time and boots move together most of the day, so correlation alone is not proof; the probe in B3 decides.
- **Our plugin is reloaded fresh on every boot and pins itself (MEASURED premise, INFERRED consequence):**
  `manta-claude-max/lib/fingerprint.ts` keeps a module-level counter `generations` that grows on every setup in the same module
  instance. All 24,231 fingerprint lines written by the 28-hour process carry `gen: 1`, while ~870 boots each loaded the plugin. So
  each boot evaluated a **new copy** of the module. Each copy runs `process.on("exit", flushAll)` (its own `exitHooked` flag starts
  false) and adds its recorder to its own module-level `instances` set. The process's exit-listener list is global, so **every copy
  ever loaded stays reachable**: its recorder, its per-session snapshots (up to 256 sessions), and every closure it holds. The
  recorder holds `log`, a closure created in `setup(ctx)` (`manta-claude-max/index.ts:49`); the same scope's other closures capture
  `ctx` (`ctx.session.get`, lines 61 and 63), and JavaScript engines keep one shared scope object per call, so `ctx` of an evicted
  location (and what it references) stays reachable. Evicting the location cannot free it.
- **What is not the cause (MEASURED):** opencode's DB is not missing an index for what we read: the agent-home conversation query
  runs in 23 ms on the live 14 GB DB (`session_v2` has 24,129 rows; messages are index-driven). The DB stays as it is.
- **Our read traffic that boots locations (MEASURED + INFERRED):** the conversations screen asks opencode for the sessions of each
  agent's home folder by folder (`agents.mjs:8927`, ~11 folder-scoped lists per load), so an evicted agent-home location is booted
  again by a screen read. Which other reads boot a location (session-scoped reads of finished jobs' sessions, delegate activity)
  is a HYPOTHESIS: B3's probe logs it.
- **Request load on opencode (MEASURED, `[latency] oc-req`, 18:01–18:03):** ~1,000 requests a minute through a 16-socket pool:
  event pump 235–433/min, conversations 126–183, needs-you 71–108, delegate activity 34–76, requests reconcile 26–28, tracker
  sweep 7–37. At 03:20 also seat-retry sweep 138–182/min and internal-session prune ~200/min. In the 01:46–03:15 UTC log window
  opencode answered **9,671 reads of sessions that no longer exist** (404), 329 distinct ids, most asked 10+ times.

### Root cause, as far as the evidence goes
- MEASURED: growth ≈ linear in location boots; every boot reloads our plugins as fresh module copies.
- INFERRED: our `manta-claude-max` plugin pins every copy through a process-wide exit listener, and with it the location context it
  closes over; opencode's own per-location state (watchers, MCP clients) may also outlive eviction. Which share is ours is what the
  probe measures.
- MEASURED: a large part of the boots (at least the 167 agent-home boots, ~19%) come from our reads, not from agent work.

### Options
| Option | Right? | Cost | Verdict |
|---|---|---|---|
| a. **Make our plugins load-safe**: one process-wide singleton per plugin (state on `globalThis[Symbol.for(...)]`), one exit hook ever, no module-level registry that holds a setup's `ctx` | Removes our retention whatever opencode does; the same rule covers all three plugins | Small | **Take** |
| b. **Probe** in each plugin setup: one line per load with pid, a process-wide load counter, `process.listenerCount("exit")`, RSS/heap and `bun:jsc` `heapStats()` counts (module records, global objects, objects) | Turns INFERRED into MEASURED in a day, no restart (new plugin code loads on the next boot) | `heapStats` walks the heap: rate-limit to once per 10 min | **Take, ship first** |
| c. **Stop booting locations to read lists**: agent-home conversations from the DB; no folder scope on reads that don't need it | Cuts ~19%+ of boots and speeds the screens (B4) | Small | **Take** (in B4) |
| d. Heap snapshot of opencode (`Bun.generateHeapSnapshot`, from inside via our plugin) | Names every retainer | Freezes opencode (all sessions) for seconds to minutes at multi-GB, writes GBs | **Only if b+a don't bend the curve**; needs the user's go-ahead each time; take it early in a lifetime (RSS < 3 GB), to the big volume |
| e. Scheduled restart | — | — | Dropped by the user |

---

## 4. Screens: conversations, needs-you, tasks (Task 3)

### Where the time goes (MEASURED, 17:59–18:03)
| Screen | rpc p50 / p95 / max | opencode calls per load | notes |
|---|---|---|---|
| conversations | 0.8–6.2 s / 8.5–13.8 s / 19.9 s | 11–13 (142–183 per min for 9–19 loads) | one folder-scoped session list per agent home; plus a line read per conversation |
| needs-you | 1.7–8.2 s / 8.3–25.5 s | 7–10 | open questions + open permissions per agent conversation, then box-wide |
| tasks | 1.0–4.3 s / 4.2–16.7 s | ~1 | slow because it waits in the same queue |
Each opencode call itself is p50 0.2–0.3 s; the tail is waiting in the 16-socket main pool behind ~1,000 background requests a minute
(`oc-main-busy` pinned at 16; the queue reached 517–588 before the restart).

### Options
| Option | Right? | Cost | Verdict |
|---|---|---|---|
| 1. **DB reads for list views** (`dbTasks.mjs`, the #2040 seam, in the DB worker): conversations = one query over `session_v2` for all agent homes (23 ms measured) | Removes 11–13 calls and ~167 location boots/day; HTTP stays as fallback | Small | **Take** |
| 2. **Open questions and permissions kept from the event stream** (`form.created` / reply / session idle), reconciled by one box-wide read at most once a minute | needs-you becomes an in-memory read | Medium (correctness on reconnect: the reconnect path already resyncs) | **Take** |
| 3. Screen reads on the interactive lane | Cuts the wait, keeps the load | Trivial | Reject as the fix: it would hand the list storm to the lane meant for a person's click |
| 4. More caching (`agentReads` memo already coalesces) | Hides the tail, not the work | Small | Keep what exists |

Background volume (event pump, seat-retry sweep, internal-session prune, the 404 storm on deleted sessions) is the next item after
B1–B4; B2's and B4's counters will rank it. Not specced here.

---

## Briefs for @dev, in priority order

Rules for every brief: no new user-facing control or workflow step (the diagnostics route is API-only, used by the lead with curl).
Heavy work runs on Freestyle VMs: `~/.local/bin/fs-run.sh mantaui <worktree> '<cmd>' dev-manta-base`; while iterating run only the
related tests; the full check once at the end. Never restart manta-server or opencode, never delete opencode data. Each brief is
its own branch and PR. **When @dev returns a branch, send it to @tech-lead for owner review.**

### B1. Profiling without a budget, plus on-demand capture (S–M)
- **Build:**
  - `cpuProfile.mjs`: drop `cooldownMs`, `dailyCap`, the count-based `keep`; add `maxTotalBytes` (512 MiB): after a write, delete
    oldest files until the directory total fits. `maxBytes` → 64 MiB. Keep `minFreeBytes` 5 GiB and the 0700/0600 modes.
    `mayProfile` keeps only "directory usable" and "room on that filesystem".
  - `blockWatchdog.mjs`: drop `START_GAP_MS` / `minGapMs`, the cap and cooldown branches and their log lines. Keep one episode at a
    time, the start-cost subtraction and the idle check. Add a rolling hour sum of start costs; above 5% of the hour, one warning
    line per hour; never refuse.
  - Worker message `{type:"capture", id, seconds, intervalUs}` → start (unless an episode is running: then answer `busy` with the
    current episode), wait, stop, summarise, write, post `{type:"captured", id, file, bytes, line}`. The watchdog's freeze detection
    keeps running; a freeze inside a capture is noted in the capture's line.
  - Routes (see `docs/repo-notes/server-and-auth.md`, box-token auth): `POST /api/diagnostics/cpu-profile {seconds 1–300, intervalUs
    250–10000, default 1000}` → waits and answers `{file, bytes, line}`; `GET /api/diagnostics/cpu-profiles` → list. Class-2 bodies
    with the BET-1460 marker. No UI.
  - Fix the comments that say 0.5 s start cost: measured 1.1–2.4 s on this box.
- **Out of bounds:** heap snapshots of manta-server, `trace_events`, any UI, any change to where profiles go (`MANTA_PROFILE_DIR` →
  `trialDir/cpu-profiles` → state home stays).
- **Settled:** no rate limit of any kind; the only refusals are disk ones. The route goes through the worker so one inspector session
  owns the profiler.
- **Acceptance:** unit tests under a fake clock: 3 freezes 10 s apart are all profiled; 600 files of 1 MiB → total trimmed to
  ≤ 512 MiB, newest kept; < 5 GiB free → summary line, no file; capture during an episode → `busy`; capture of 2 s returns a file.
  Live (lead, after deploy): every `[cpu-profile] main thread frozen` line for an hour has a file or a disk reason, none says cap or
  cooldown; `curl -X POST …/api/diagnostics/cpu-profile -d '{"seconds":60}'` with the token returns a file on the big volume.

### B2. Spawn helper process + spawn counter (M–L; split into B2a counter, B2b helper)
- **B2a – counter (ship first, small):** at boot, wrap `child_process.spawn` / `execFile` / `exec` (CJS object +
  `module.syncBuiltinESMExports()`, before other imports) to time the synchronous part of each call and attribute it to the first
  `src/` frame of the stack (simple-git calls: attribute via the knowledge git runner's own label). One `[latency] spawn 60s | caller
  n= p50= p95= max= sum=` line per minute, top 12. No behaviour change.
- **B2b – helper:** a small Node helper process started at server boot (while RSS is small), builtins only, that starts children on
  manta-server's behalf; stdio over a private 0700 Unix socket per child; pid/exit/signal reported back; kill and timeouts honoured;
  `detached` and process-group kill kept. Install it under the same `child_process` seam so every caller (20 modules, simple-git)
  goes through it. Fall back to a direct spawn when the helper is down or the options can't be proxied (`stdio: "inherit"`, `ipc`,
  uid/gid); restart the helper on crash and kill what it had started; if manta-server dies, the helper kills its children and exits.
  Pass-through when `process.versions.uv` ≥ 1.53.0. Read Paseo's process-launcher (github.com/getpaseo/paseo PR 13676) as the
  reference design; write our own (licence and fit), keep it in one module.
- **B2c – volume, from the counter:** for the top callers: the identity resolver asks 3–4 git questions per folder every 5 min →
  serve expired answers while one background refresh runs (`staleMs` exists, set it), and resolve a folder's identity once per
  worktree lifetime (a worktree's remote doesn't change); tmux status polling: one `list-windows -a` per tick, not per project.
- **Out of bounds:** node-pty (terminal) stays as is; no Node upgrade; no change to what git commands do.
- **Settled:** a worker thread is not an option (a fork from any thread copies the whole process); patching the builtin is the
  seam because simple-git and 20 modules import it directly.
- **Acceptance (corpus gate):** benchmark on Freestyle: a process filled to 1.5 GB RSS, `spawn("git", ["--version"])` blocks the
  caller p50 > 30 ms direct and < 2 ms through the helper; behaviour tests for stdout/stderr bytes, exit codes, ENOENT as an error
  event, kill, timeout, detached group kill, helper crash mid-run, fallback when the helper is missing. Independent case: tmux
  `list-windows` from the status poller goes through the helper (not only git). Live (lead, 24 h after deploy): `[cpu-profile]`
  tops no longer led by `spawn`; freezes ≥ 2 s per hour from today's ~33/h (10 in 18 min) to < 5/h; `loopP99` from 300–1400 ms to
  < 100 ms in most minutes; spawn line shows the per-call block < 2 ms.

### B3. Opencode growth: probe, then make our plugins load-safe (M)
- **Step 1 – probe (ship first, alone):** in each of the three plugins' setup, append one JSON line to
  `statePath("plugin-loads.jsonl")` (size-capped like the fingerprint file): `t, pid, plugin, loadSeq` (a process-wide counter on
  `globalThis[Symbol.for("manta.plugin.loads")]`), `moduleGen` (module-local), `directory` of the location, `exitListeners`
  (`process.listenerCount("exit")`), `rss`, `heapUsed`, and every 10 min at most `heapStats()` from `bun:jsc`: `objectCount`,
  `heapSize`, `objectTypeCounts.ModuleRecord`, `GlobalObject`, `FunctionExecutable`. Wrapped in try/catch; never throws into setup.
  New code is picked up by the next location boot (MEASURED: plugins load per boot), so no restart.
- **Step 2 – fix our retention (all three plugins, same rule):** process-wide state lives once on
  `globalThis[Symbol.for("manta.<plugin>")]`, created on first load, reused by later loads: one fingerprint recorder per process, one
  `process.on("exit")` per process, no module-level registry (`instances`, file caches, warned-sets) re-created per load. Nothing
  process-wide may hold a setup's `ctx`, `client` or hooks: per-location things are passed per call or kept in a `WeakRef`/map keyed
  by directory that a new setup for the same directory replaces. Count the boots a plugin sees and keep at most one entry per
  directory.
- **Out of bounds:** opencode's code and config (MCP servers, watchers) — those are the user's; no restart; no DB writes.
- **Settled:** the fix ships even if the probe shows opencode holds most of it: our retention is a bug either way. If after step 2
  the probe shows RSS still rising ~5 MB per boot with our exit listeners flat, the remaining retention is opencode's: B4's cut in
  boots is then the lever, and a heap snapshot (option d) is a decision for the user.
- **Acceptance:** unit test: loading the plugin module 50 times (fresh module copies) adds 0 exit listeners after the first and keeps
  one recorder; fingerprint lines keep their content. Probe test: setup never throws when `bun:jsc` is missing. Live (lead): within
  a day, `plugin-loads.jsonl` shows `loadSeq` rising with `moduleGen` = 1 (fresh copies, confirms the premise) and, after step 2,
  `exitListeners` flat; opencode RSS per boot (slope of RSS vs `loadSeq`) below 1 MB, and RSS at 24 h well under today's 7.5–8.3 GB.
  Baseline to compare: 5.3 MB/boot, ~175 MB/h, 8.2 GB at 28 h, 866 boots/day.

### B4. Screens from the DB and the event stream (M)
- **Build:**
  - `dbTasks.mjs` + DB worker: `sessionsInDirectories(dirs, {topLevelOnly})` → the fields `buildAgentConversations` needs, one
    query (`parent_id IS NULL AND directory IN (…)`; also each spelling `homeSpellings` gives). `conversationsOfAgent` uses it; the
    HTTP list stays as the fallback when the DB is unavailable (same pattern as #2040's `sessionsById`). Keep `isMarkedInternal`
    and the agent-of-directory filter.
  - Open questions / permissions: a box-side index fed by the events manta-server already reads (`form.created`, the reply / reject /
    dismiss events, session idle / deleted), rebuilt by one box-wide `listQuestions()` + `listPermissions()` on connect/reconnect and
    at most once a minute as a reconcile. `openChatQuestions` / `openChatPermissions` read it.
  - Count opencode calls per rpc (the `oc-req` line already attributes them) and record before/after.
- **Out of bounds:** changing what the screens show or their order; new caches beyond the index; the interactive lane.
- **Settled:** DB first, HTTP fallback, as #2040. A question's truth after a reconnect comes from the reconcile read, not the index.
- **Acceptance:** parity script like `scripts/led-chats-parity.mjs`: the conversations list from DB vs HTTP on the live box
  (read-only), 0 mismatches. Tests: index add/remove on events; reconnect rebuild; a missed event fixed by the next reconcile.
  Independent case: the profile's Conversations tab (same reader) matches too. Live (lead): `oc-req` for `rpc:agents:conversations`
  → 0 per load (from 11–13), `rpc:agents:needs-you` ≤ 2 per load (from 7–10); conversations p50 < 300 ms and p95 < 1 s, needs-you
  p50 < 300 ms; agent-home location boots/day from ~167 to < 20 (opencode journal, axiom MCP starts with an agent-home cwd).

## Decisions for the user (recommendation first)
1. **Profiler start cost:** each profiled freeze costs 1–2 s of extra main-thread time (measured). Recommend: accept it, no limit
   (your call already); a warning line if it ever passes 5% of an hour.
2. **Heap snapshot of opencode** (only if B3 doesn't bend the curve): it pauses every running session for seconds to minutes. Recommend:
   ask first each time, take it early in a lifetime (< 3 GB), at a quiet hour.
3. **MCP servers start once per folder opencode opens** (axiom, firebase crashlytics ~160 MB each): 24–36 axiom copies run right
   now. Scoping them to the projects that use them is a config choice (yours); not in these briefs.

## Unverified
- Per-spawn block on this box (assumed 40–130 ms at 1.0–1.9 GB RSS from published measurements); B2's benchmark measures it.
- That `ctx` of an evicted location is reachable from our exit listener (inferred from the code path); the probe and, if needed, a
  heap snapshot confirm it.
- That opencode's own per-location state (watchers, MCP clients) is released on eviction.

## Sources (outside facts)
- t3code issue 21289 (2026-10-18 → 2026-11-06): fork-based spawn on Linux, cost grows with RSS; 58 ms p50 at 1 GB, 135 ms at 2.5 GB;
  spawn host 0.34 ms. github.com/pingdotgg/t3code/issues/21289 (fetched 2026-12-20).
- Paseo PR 13676 (merged 2026-12-17): process-launcher helper for libuv < 1.53 (Node 22/24 LTS); 67 ms → 0.155 ms at 1.6 GiB.
  github.com/getpaseo/paseo/pull/13676 (fetched 2026-12-20).
- Bun docs, Benchmarking → memory: `bun:jsc` `heapStats()` and `Bun.generateHeapSnapshot()`. bun.com/docs/project/benchmarking
  (fetched 2026-12-20). Saved to the research library (shelf life 60 days).
