# Claude Code version claim, OOM heap snapshot, deploy verification

Read this on demand: ANTHROPIC_CLI_VERSION, heap snapshots, verifying a deploy. Moved out of the root AGENTS.md with the text unchanged.

<!-- from "## Release & CD pipeline — TAG-DRIVEN, one manual step" -->

### The box tells Anthropic which Claude Code version it is (BET-1503)

opencode reaches Anthropic through the Claude auth plugin — on V2 the
`manta-claude-max` plugin (it replaced `opencode-claude-auth`; the mechanism is
the same) — which authenticates **as Claude Code** and therefore sends a Claude
Code version in its user-agent and billing headers. The plugin's built-in
default lags badly (the V1 plugin's hardcoded claim was `2.1.185`, and even the
newest published release claimed `2.1.217`), hence the env override below.

**Anthropic gates new models on a minimum client version and refuses anything
below it.** So a stale claim makes a model the user is entitled to simply
unusable, with an error that misdirects: *"Claude Code 2.1.185 does not support
this model; version 2.1.251 or newer is required. Run 'claude update'"* — which
sends the user to update a CLI that is already current and has nothing to do
with it. That is the whole reason this exists; the box's real `claude` binary
was 2.1.257 at the time.

`manta-claude-max` honours `ANTHROPIC_CLI_VERSION` from its environment
(`lib/config.ts`), so the box sets it on the opencode service. Four things about how:

- **The value is DERIVED, never pinned.** `resolve_anthropic_cli_version` in
  `scripts/lib/release.sh` reads the box's own `claude --version` and uses it
  when it meets `manta_claude_cli_version_floor`, else the floor. Since
  self-update already keeps that CLI current (unpinned, upgraded every run),
  the claim tracks it on its own. **Do not replace this with a constant** —
  Anthropic raises the floor with every model launch, and a constant means a
  release each time plus a window where every box is broken again. The floor is
  only the fallback for a box with no CLI (install.sh no longer installs one —
  the app does, lazily, on first Claude sign-in) or one older than the gate.
- **Three supervisors must agree.** The systemd unit, the LaunchAgent plist and
  install.sh's `nohup` fallback all set it, exactly like
  `OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS` — otherwise behaviour would
  depend on which one happened to start opencode. A test pins the templates and
  install.sh's substitutions together, so a template that loses its placeholder
  goes red instead of rendering a literal `@@ANTHROPIC_CLI_VERSION@@`.
- **Existing boxes are patched IN PLACE, because self-update never re-renders
  units.** `ensure_opencode_cli_version` edits the installed unit (or plist)
  and reloads before the restart — same shape and same reasoning as
  `ensure_server_kill_policy`. It is monotonic: a stale claim is replaced, a
  higher one is never walked back. On macOS it uses PlistBuddy and must
  bootout+bootstrap, since `launchctl kickstart -k` restarts the job from
  launchd's STALE in-memory definition and would silently change nothing.
- **self-update re-sources the lib after a payload swap.** The script sources
  `release.sh` at the top — i.e. the copy from BEFORE the swap — so without the
  re-source a helper shipped by the very release being installed would not be
  defined, and the fix would land one update late. install.sh already had the
  same re-source for the same reason.
- **The resolver ships in install.sh's inline `curl | bash` fallback**, via
  `HELPER_NAMES` in `scripts/sync-release-fallback.mjs`. Piped mode has no
  local lib to source, so a resolver missing there would render an EMPTY value
  on the primary install path. The patcher functions are deliberately absent
  from that list: only self-update calls them, and it always sources the lib.

- **The box updates Claude Code by itself** (`src/server/claudeAutoUpdate.mjs`; Claude Code is the only CLI in
  `cliCatalog.mjs` — Codex and Kimi plans sign in through opencode, and their CLIs are neither tracked, updated nor
  offered as terminal choices; a box's installed copies are left alone). An hourly check; at most one attempt a day,
  only when npm has a newer version, `nice -n 19`, state in `~/.manta/claude-auto-update.json`. One upgrade at a
  time across processes (`~/.manta/claude-upgrade.lock`, also taken by `upgrade-clis.mjs`), none while
  `~/.manta/self-update.pid` names a live process. The lock names the updater itself, which leads its own process
  group and is terminated, then killed, after 10 minutes even if its starter is gone. An interrupted
  `claude update` on an npm install deletes `claude`, so a spare (`~/.manta/claude-previous`) is kept until the
  attempt is settled and put back if nothing works (`claudeSpare.mjs`). An attempt that leaves the old version, or
  a `claude` that was there and is now missing or broken, counts as a failed day; only a working, current version
  clears them.
  Until 3 of them the `server:update-check` target is `available:false, auto:true` (not in the update bar; About
  says "Updates automatically"); then the ordinary update row returns. Homebrew installs are never touched and stay
  `manual`.
- **The claim is also LIVE — the service env only moves on an opencode restart,
  and a CLI-only update restarts nothing (issue #1684).** `claude update` via
  the About row, self-update's CLI step (restart plan `none`), a manual update
  or Claude's own auto-update all changed the CLI while the running opencode
  kept claiming the old number, so new models failed with "Claude Code 2.1.207
  does not support this model" next to a current About row. So manta-server
  keeps `~/.manta/claude-cli-version` (the real `claude --version`) current —
  `src/server/claudeCliVersion.mjs`: at boot, hourly, on every CLI-detector
  probe, after `upgradeCli("claude")`; atomic, only on change — self-update
  refreshes it right after its CLI step (`write_claude_cli_version_file`), and
  the plugin's `cliVersion()` claims the HIGHEST of env, that file and
  `CC_VERSION_FALLBACK`, re-read per request (mtime-cached, never throws). No
  opencode restart per CLI update — **do not "fix" a stale claim by restarting
  opencode, it kills every in-flight turn.** The plugin floor
  (`CC_VERSION_FALLBACK`) and `manta_claude_cli_version_floor` are kept equal
  (2.1.293, the Haiku 5.5 gate); raise both together. A stale env claim is now
  lifted to that floor rather than honoured.

If a model starts failing this way again, check what the box actually claims
(`systemctl --user show opencode-serve -p Environment`) before touching
anything else — and note the number in the error is the plugin's claim, never
the CLI's real version.

### GPT-6.2+ system prompt as a developer message (Brief R2) — ON by default for `gpt-6.2`+ on the ChatGPT-login (Codex) path only (live-checked 2026-12-12)

OpenAI bills top-level `instructions` at the uncached rate on every request from GPT-6.2 on (prompt-caching guide), and OpenCode 2.0.30 puts
the WHOLE system prompt there (recorded in `scripts/opencode-v2/fixtures/gpt62-bodies.json`). `manta-claude-max` can move that text, verbatim,
into a leading `developer` message of `input` (`rewriteResponsesBody` in `lib/codex.ts`, called from `lib/exchange.ts`): ChatGPT Codex
requests (`chatgpt.com/backend-api/codex/`, any identity: seat or live login) keep a short `instructions` (`CODEX_INSTRUCTIONS_STUB`); API-key
requests to `api.openai.com/v1/responses` lose the field. Other hosts (a proxy `baseURL`), other models and Anthropic requests are never touched.

- **Only models at or above a minimum version; the Codex default list is `["gpt-6.2"]`** (`DEFAULT_SYSTEM_AS_DEVELOPER`, on since 2026-12-12). A model below it
  (gpt-6.1, gpt-5.x, anything unparseable) is never rewritten, and its API-key request is not even read; a Codex request is read as bytes only, and the
  plugin sends the original bytes untouched when it does not rewrite. The plugin decodes a Codex body to text when the list is non-empty OR the R3
  fingerprint log is wired (`deps.fingerprint`, always so in production). A seat request's model id therefore comes from the body when decoded, from OpenCode's event otherwise (same value in normal use).
  Rules look like `gpt-6.2` (that version and every later `gpt-N.M`).
  **Env override `MANTA_OPENAI_SYSTEM_AS_DEVELOPER` in opencode's environment:** a comma-separated rule list replaces the default; **`off` or an empty value turns the rewrite off**
  (nothing is rewritten, no request is decoded for it). The env value applies to BOTH paths.
- **Automatic fallback when the endpoint refuses the rewrite (tracker #35).** The Codex endpoint is undocumented, so a rewritten request that
  comes back **400 or 422** is resent ONCE with the exact bytes OpenCode built (still compressed, `Base.original` in `lib/exchange.ts`), on every
  path: a seat request as the first step of the recovery ladder (a later 429 retry or seat switch then sends the original too), a live-login
  or API-key request through a separate `fallbacks` map so those paths gain no seat ladder. The status alone decides (no error text is read); an
  aborted request or any other status is not resent; if the original is refused too, its answer is what OpenCode gets and nothing is paused.
  When the original answers 2xx the plugin **stops rewriting for one hour** (`DEVELOPER_PAUSE_MS`, memory only and one per opencode process, so a
  folder reload keeps it and a restart starts with the rewrite on), then tries again; a second refusal pauses it again. No setting, no restart; `MANTA_OPENAI_SYSTEM_AS_DEVELOPER=off` stays the
  permanent off. **Where to look:** opencode's journal, printed without `MANTA_CLAUDE_MAX_DEBUG`:
  `journalctl --user -u opencode-serve | grep system_as_developer_` (`system_as_developer_fallback` per resend with `via` seat/live/api,
  `status` and `fallbackStatus`; `system_as_developer_paused` once with `until`). A fallback line means the endpoint is refusing the rewrite:
  read its `status`, then decide whether to set the env switch to `off` for good. Not covered: a failure reported inside a 200 stream
  (`response.failed`). Proof: `scripts/opencode-v2/gpt62-developer-system.test.mjs` and `gpt62-body.e2e.mjs --plugin --reject-developer`.
- **The OpenAI API-key path (`api.openai.com/v1/responses`) is OFF by default** (`DEFAULT_SYSTEM_AS_DEVELOPER_API = []`, passed as the defaults of
  `systemAsDeveloperRules` in `systemAsDeveloperForApiKey`), so with no env set those requests are not even read; only an explicit
  `MANTA_OPENAI_SYSTEM_AS_DEVELOPER` turns it on. It was never probed live: the 2026-12-12 probe hit the Codex endpoint, and this path also drops
  `instructions` entirely, which was never sent anywhere. **To make it default-on, on a funded API key:** in ONE session send two requests with the
  system prompt as the first developer message and no `instructions`; both must return 200 and the second must report `cached_tokens > 0`. And decide
  the one-shot cost: per OpenAI's prompt-caching guide a cache write is billed at 1.25x on GPT-5.6+, so a hidden one-shot session (title, summary,
  label: one request) pays 25% more on the system text and never reads it back; either skip sessions with no tools or accept the measured number.
- **Live probe, 2026-12-12** (`scripts/opencode-v2/live-codex-instructions.probe.mjs --use-live-login`, box ChatGPT login, `gpt-6.2-sol`, Codex endpoint, run twice, each run one new session):
  `control` (system prompt in `instructions`): HTTP 200, input 2184, cached 0 on both runs (the control was the first request of each session, so its 0 is expected; that `instructions` are not cached is OpenAI's prompt-caching guide for the public API, not something this probe shows). `stub` (`instructions` = `CODEX_INSTRUCTIONS_STUB`
  + the system prompt as the first developer message): HTTP 200, input 2193, cached 0 (first request of a session). `none` (no `instructions`, developer message) sent right after `stub`
  in the same session: HTTP 200, input 2184, cached 1920 — the developer-message prefix is cached. So Codex accepts the current stub and the moved prompt caches; that is why the default is on.
  Codex seat 2 cannot use any 6.x model on its ChatGPT account, so only the seat-1 / live login was probed. Limits of the probe: the bodies had no `tools`,
  `reasoning` or `prompt_cache_key` (real OpenCode bodies do); `stub` followed by `stub` (the production pattern) was not sent, only `stub` then `none`; one
  account, one model id (`gpt-6.2-sol`), one day.
- **Codex bodies are zstd-compressed by OpenCode** (`content-encoding: zstd`, OpenCode 2.0.30 sets it for the ChatGPT login); the plugin decodes and
  re-encodes with `node:zlib` (present in the Bun runtime, proven by `gpt62-body.e2e.mjs`) and sends the original bytes untouched when it does
  not rewrite. Before this the seat path re-sent that body as TEXT, which corrupts a compressed body (shown by a unit test with the old behaviour; not observed on a live seat).
- Proof: `scripts/opencode-v2/gpt62-developer-system.test.mjs` (unit, recorded bodies) and `node scripts/opencode-v2/gpt62-body.e2e.mjs --plugin
  [--enable gpt-6.2|off] --codex-model gpt-6.2-sol` (real pinned binary, local recording server; re-record the fixture with `--fixture`). Re-run the e2e on every OpenCode pin bump.

### Out-of-memory heap snapshot (2026-11-30) — automatic, every box, only when the disk has room

manta-server crashed twice on 2026-11-30 with "JavaScript heap out of memory" and left only a stack trace. V8 can write ONE heap
snapshot just before it dies of that. No setting, no manual step; `--max-old-space-size` is deliberately NOT touched.

- **The server arms it itself, per start** (`handleHeapSnapshotsAtBoot` in `src/server/heapSnapshots.mjs`, called from `index.mjs`): after the
  retention sweep it reads the free space of the snapshot directory's filesystem (`fs.statfs`, `bavail × bsize`) and calls
  `v8.setHeapSnapshotNearHeapLimit(1)` only if free ≥ heap limit × 1.5 + 1 GiB (a snapshot is about heap-sized, ~4.3 GB here, and a snapshot onto a
  nearly full disk makes a crash worse). Otherwise it stays off and ONE `[heap-snapshots] out-of-memory snapshot DISABLED: free X … needs Y` line
  says so. Decided once per start, not re-checked. A statfs failure counts as "no room". A static `--heapsnapshot-near-heap-limit` flag cannot
  make that decision, which is why it is NOT used. Proven on node 22 and the box runtime (24): the runtime call writes into `--diagnostic-dir`.
- **`--diagnostic-dir` is required** (argv or NODE_OPTIONS): without it V8 writes the snapshot into the working directory, so a process started
  without one never arms it (and says so in one line).
- **Three supervisors agree** (same rule as `ANTHROPIC_CLI_VERSION`): `scripts/systemd/manta-server.service` and
  `scripts/launchd/com.mantaui.server.plist` carry `--diagnostic-dir=@@HEAP_SNAPSHOT_DIR@@`, install.sh substitutes it in the systemd render AND in
  `install_launchd_agent` (`$(heap_snapshot_dir)`), and its nohup fallback passes the same flag. `heap_snapshot_dir` lives in
  `scripts/lib/release.sh` and ships in install.sh's piped fallback (`HELPER_NAMES`); a drift-guard test in `release.test.mjs` pins all of it
  (including that no static snapshot flag appears anywhere).
- **Existing boxes converge through the update**, no extra restart: `restart_server` in self-update.sh calls `ensure_server_heap_snapshots`
  (release.sh) right before the restart it already does. systemd: the `ExecStart` is patched in place (`--diagnostic-dir` inserted before the
  script path; an operator's own `--diagnostic-dir` left alone), then `daemon-reload`. macOS: PlistBuddy inserts the `ProgramArguments` entry, then
  bootout+bootstrap (never kickstart: it would restart the STALE definition); that reload already restarts the agent, so it sets
  `MANTA_SERVER_RESTARTED_BY_PATCH=1` and `restart_server` skips its kickstart. Idempotent, never fatal; self-update re-sources the lib after a
  payload swap, and the call is guarded on the function existing.
- **The snapshot is the process's memory — it may contain secrets, box tokens and conversation text.** Directory `~/.manta/heap-snapshots`
  (0700, tightened if looser), files are never read, uploaded or sent anywhere by Manta; it is for a person on the box. Do not add a
  diagnostics-upload path for it.
- **Retention** (runs at every start, before the room check): keeps the newest 1 snapshot, deletes any older than 14 days, touches only regular
  `*.heapsnapshot` files (never follows symlinks), and logs ONE `[heap-snapshots] a heap snapshot from a previous crash is on this box: <path>
  (<size>, written <time>)` line so it gets noticed.
- Tests: `src/server/heapSnapshots.test.mjs` (child node with a tiny `--max-old-space-size` runs the real boot and then out of memory: a
  `.heapsnapshot` appears in `--diagnostic-dir`; with no room, or without the boot call, none; the room rule with injected statfs and heap limit,
  sweep and boot cases), and the heap cases in `scripts/lib/release.test.mjs`.

### Seeing the main thread (2026-12-17) — freeze profile and latency lines, automatic

Spec `docs/superpowers/specs/2026-12-17-send-responsiveness.md` (step 2). manta-server's one thread freezes for seconds and the `[mem]` gauge only says that it did.

- **`[latency]` lines, once a minute** (`src/server/latencyStats.mjs`): `[latency] rpc|http|poller 60s | <name> n= p50= p95= max= sum= | ...`, busiest name first, at most 20
  names per line (the rest folded into `(rest)`). `rpc` = **handler time**: from the handler being called to the response being written, per channel (only channels the server has a
  handler for; any other is `(unknown)`). It does not include reading the body or waiting in the event loop before the handler ran, so a request that queued behind a frozen thread
  looks fast here; the freeze shows in the `[cpu-profile]` line and the `[mem]` gauge's `loopMax`, not in this number. `http` = request → response finished per
  `METHOD /first/three/segments` with ids masked and the query dropped (`/events`, `/pty`, `/rpc/*` excluded); `poller` = one tick of every `startPoller` label plus `sync-state`,
  `chat-supervisor`, `foreign-resume`, `stopped-reconcile` (hand-rolled timers; the others are not timed yet). **A tick or handler that blocks in a native call** (a big `JSON.parse`,
  a sync sqlite read) is timed correctly as long as it, not the queue, is slow, but its duration lands on whoever was running, and every other request's wait is invisible here.
  A name is never a body, header, token or query value; names per kind are capped (80, the rest `(other)`).
- **`[latency] gauge 60s` (2026-12-19, box saturation F5)**: once a minute, only when something was non-zero: the peak and latest of `oc-main-queue` / `oc-interactive-queue` (requests waiting for
  a socket to opencode, sampled each second) and `oc-main-busy` / `oc-interactive-busy` (sockets in use; caps 16 and 8). A main queue above 0 is the saturation signal: sweeps skip their
  tick while it is (`[backoff] <sweep>: skipped this tick, N opencode requests queued in the main pool`, `src/server/ocBackoff.mjs`). The interactive lane (`ocLane.mjs`) carries a person's
  send, answer, Stop and the pending permission/question reads; the rpc dispatcher puts those channels on it, everything else uses the main pool.
- **Automatic CPU profile of a freeze** (`src/server/blockProfiler.mjs`; decisions in `blockWatchdog.mjs`, the worker thread in `blockWatchdog.worker.mjs`, files in `cpuProfile.mjs`): the main
  thread stamps a heartbeat every 200 ms into shared memory; a worker thread (`connectToMainThread`) starts the V8 profiler on the frozen main thread once the stamp is **1.5 s** stale
  (2 ms sampling) and stops it when the stamp moves. A freeze of 2 s or more is logged as ONE `[cpu-profile] main thread frozen 5.2s …; top self time: fn file:line 41% | … ; file=<path>` line
  (top 10 by self time) and written as `cpu-<UTC>-<ms>ms.cpuprofile` (Chrome DevTools → Performance → Load profile). A freeze under 2 s, or a profile that is mostly idle (the machine
  slept), is discarded. Healthy process: one shared-memory read per 200 ms, no profiler, no disk.
- **No budget (owner decision 2026-12-20: "if we need a profile and if we need some tracing, we should be able to do it").** There is no cooldown, no start gap, no daily cap and no count
  limit: every freeze of 2 s or more is profiled, however often. The price is paid and watched, not rationed: starting the profiler is main-thread work, **1.1–2.4 s on the prod box** (26 profiles
  measured; about 0.5 s at a 470 MB heap in a test VM; it grows with the heap and code size), and it runs inside a freeze that is already over 1.5 s. The cost is measured (ack time minus V8's
  `profile.startTime`, i.e. the main thread's own time, not the wait for the interrupt) and **taken out of the freeze length** the line and the 2 s threshold use; the line says `(starting the profiler
  cost 490ms, not counted)`. When those costs add up to **more than 5% of an hour** (rolling hour), ONE `[cpu-profile] starting the profiler cost the main thread …s in the last hour` warning
  line is logged per hour; nothing is ever refused for it. One episode at a time (a freeze is one episode). Inside a native-heavy freeze (JSON.parse, sync sqlite) V8 can also take up to ~0.9 s to
  serve the first command, so the profile starts late into such a freeze (it samples only the tail). One limit of the data: a hot function V8 has already optimised and inlined is attributed to its caller.
- **Where it writes, and the bounds — the disk's only** (`cpuProfile.mjs` `DEFAULT_LIMITS`): `MANTA_PROFILE_DIR`; else `cpu-profiles` inside `trialDir` of `~/.manta/config.json` (the existing big-disk
  setting, a folder for agent-trial copies; the prod box has it on the data volume); else `~/.manta/cpu-profiles`, which on the prod box is the 95%-full root disk. To pin it, set
  `Environment=MANTA_PROFILE_DIR=/mnt/HC_Volume_105783934/manta-cpu-profiles` in a service drop-in. **With under 5 GiB free there (or a directory that cannot be used) only the file is skipped**:
  the profiler still samples and the `[cpu-profile]` line is logged, ending `file=not written (no room: free …)`. Each file at most 64 MiB (over it: not written, the line still is); after every write
  the oldest files are deleted until the directory's profiles total at most **512 MiB** (the file just written always stays; the count no longer matters). Typical file ≈ 12–56 KB at 2 ms sampling.
  Directory 0700, files 0600. A profile holds function names, script paths and timings, no memory contents.
- **On-demand capture** (`cpuProfileRoute.mjs`; box-token auth like every `/api` route; no UI, no opencode tool): `curl -sX POST -H "Authorization: Bearer $(jq -r .box_token ~/.manta/auth.json)"
  -d '{"seconds":60}' http://127.0.0.1:8787/api/diagnostics/cpu-profile` waits `seconds` (1–300) and answers `{file, bytes, line}` (`intervalUs` 250–10000, default 1000: the 250–1000 µs captures are the
  "short trace" of who ran, when and for how long). The watchdog worker owns the only inspector session, so the capture is taken there: it answers **409 `busy`** (with what is running) while a freeze
  is being profiled or another capture is running, and a freeze that begins during a capture is NOT profiled twice, it is noted in the capture's line (`; 1 freeze during the capture (3.2s)`). The
  capture's line is also in the journal. Starting and stopping the profiler cost the main thread time as above (the stop serialises the profile on the main thread; a 300 s capture at 250 µs is large,
  and over 64 MiB it is not written, the line says so). `GET /api/diagnostics/cpu-profiles` → `{dir, files: [{name, size, mtime}]}`, newest first. Errors are 4xx/500 with the reason in `error`
  (class 2). Run long captures from `127.0.0.1` on the box or over the tailnet: Cloudflare cuts a proxied request at about 125 s (unverified, one source), and a 524 does not mean the capture failed, it may still finish, so check `GET …/cpu-profiles` for the file. If the profiler's worker has stopped, a capture fails at once with 500 "the CPU profiler worker stopped"; every capture also has a deadline of its length + 60 s. `trace_events` is not used: it writes into the process's working directory (the root disk) and needs a start-up flag.
- `MANTA_BLOCK_PROFILER=off` in the service environment starts neither the worker nor the heartbeat (an operator switch; there is no UI control).
- Tests: `latencyStats.test.mjs`, `rpc.latency.test.mjs`, `startPoller.test.mjs`, `cpuProfile.test.mjs`, `blockWatchdog.test.mjs` (the decisions under a fake clock: start after 1.5 s,
  three freezes in 30 s all profiled, freeze length without the start cost, no room, the 5% warning, capture / busy / freeze inside a capture), `cpuProfileRoute.test.mjs`, `blockProfiler.test.mjs` (a real child freezes its own thread; the profile must name the function that did it),
  `observability.wiring.test.mjs`.

### Starting child processes: the spawn counter and the spawn helper (2026-12-20, brief B2)

Why: 56% of sampled freeze time was inside `spawn`. On Linux Node 22 (libuv 1.51) starts a child with `fork()`, which copies the page tables on the calling thread, so the cost grows
with the process: measured on Freestyle (Node 22.22.2, uv 1.51.0, 1.55 GiB resident) **`spawn("git", ["--version"])` blocks the caller 60 ms p50 / 75 ms p95 direct, 0.21 ms p50 / 0.58 ms p95
through the helper** (`node scripts/bench-spawn-helper.mjs 1.5 40`, run it on a VM, not the dev box). 94% of the sampled spawn time came through the knowledge git runner (project identity).

- **One seam, first import of `index.mjs`**: `src/server/spawnSeam.mjs` patches `child_process.spawn` / `execFile` (and counts `exec`) and calls `module.syncBuiltinESMExports()`, so every caller
  (20 modules, simple-git) is covered without edits. It must stay the first import: modules bind `promisify(execFile)` when they load.
- **Spawn counter** (`spawnCounter.mjs`): times the SYNCHRONOUS part of each start (what the event loop waits for) and prints once a minute
  `[latency] spawn 60s | server/status.mjs:120 tmux n= p50= p95= max= sum= | …` (top 12 callers by total cost, one decimal). The caller is the first `src/` frame of the stack that is not a shared runner
  (`tmux.mjs`, `gitExec.mjs`: they run commands for other modules) plus the program (never an argument); simple-git spawns from `node_modules`, so the knowledge git runner labels its calls (`knowledge/gitRunner.mjs git rev-parse`, `withSpawnSource`). Read it to see which
  caller still spawns too often; with the helper active the per-call numbers should be < 2 ms.
- **Spawn helper** (`spawnHelper.mjs`, one module; the same file run as `--helper` is the helper process, builtins only): forked at boot while the server is small (~50 MB), starts children on the
  server's behalf. A private directory `<tmpdir>/manta-spawn-<serverpid>-XXXXXX` (0700) holds one Unix socket; each child gets its own connection (spawn request, stdin/stdout/stderr, kill, exit).
  The pipe on the helper's stdin closing (the server died, however) makes it stop listening and **let its children finish** (output discarded, stdin closed; `KillMode=process` exists so a restart does not cut a
  `git add` in half and leave `.git/index.lock`): a child still running after its own `timeout` (10 min ceiling when it has none) gets SIGTERM, 5 s later SIGKILL; the helper exits with its last child. Only on Linux with libuv < 1.53 (`needsHelper()`); libuv ≥ 1.53 spawns with
  `posix_spawn` and the seam is then counter-only. `MANTA_SPAWN_HELPER=off` in the service environment disables it (operator switch, no UI).
  - **Goes direct (unchanged)**: helper not ready or down, `shell`, `uid`/`gid`, `signal`, `argv0`, `stdio` other than pipe/ignore on the three standard streams, and a daemon (`detached` with nothing piped:
    the self-update script and opencode itself must outlive the server). `exec` always goes direct (it passes `shell`).
  - **Helper dies**: what it had started gets SIGTERM from the server (the caller sees exit signal SIGTERM); a call whose connection was refused is started directly, a call whose request may have reached
    it fails with an `ESPAWNHELPER` error event (a second start could run it twice); calls go direct meanwhile, and the helper restarts after 1 s, 2 s, 4 s … (max 60 s; the delay restarts after a stable minute). Every change is a `[spawn-helper]` line in the journal.
  - **Helper hangs** (frozen, not dead): no confirmation of a start within 2 s → declared down, SIGKILLed, restarted (`[spawn-helper] did not confirm a start …`); a kill or timeout the helper does not answer within 2 s
    ends the call with that signal and the server signals the child itself.
  - **Known differences**: `child.pid` is set at the `spawn` event, not synchronously (nothing in `src/` reads it earlier); stdout/stderr have flow control (the helper stops reading a child while the connection is backed up, the client stops reading the socket while a 128 KB stream buffer is full).
  - Stale socket directories of dead servers are swept at the next boot; the directory is removed on `process.exit`.
- **Fewer git runs**: the project identity resolver asks `git remote -v` once instead of `git remote` and then `git remote get-url <name>` (3 runs per folder instead of 4; same answer, insteadOf applied).
  Its cache already serves an expired answer for an hour while one lookup renews it (`staleMs`).
- Tests: `spawnCounter.test.mjs`, `spawnHelper.test.mjs` (real helper process, real children; run them on a Node 22 Linux: libuv 1.53 or later has no need of the helper), `latencyStats.test.mjs`,
  `knowledge/identity.test.mjs`.

### Plugin loads and opencode's growth (B3)

OpenCode boots a "location" per folder a request names and loads all three Manta plugins into it as a **fresh module copy** (~870 boots a day); the process grew ~5 MB per boot.
Two things came out of it (`docs/reviews/2026-12-20-fix-design-backend-speed.md` §3, B3):

- **Probe:** every plugin setup appends one JSON line to `~/.manta/plugin-loads.jsonl` (0600; rotated at 4 MB to `.jsonl.1`): `t, pid, plugin, loadSeq` (that plugin's setups in this process),
  `moduleGen` (setups in this module copy: `1` on every line = every boot got a fresh copy), `directory`, `exitListeners`, `liveReaders` (event readers alive in the process), `rss`, `heapUsed`, and `heap`
  (`bun:jsc` `heapStats`: `objectCount, heapSize, ModuleRecord, GlobalObject, FunctionExecutable`). The walk stops the whole process (1.2 s at a 1.3 GB heap, 4.6 s at 4.8 GB), so it runs at most hourly and only while `heapUsed` is under 1 GB; `MANTA_PLUGIN_PROBE_HEAP=1` allows it on a bigger heap. The code is `manta/lib/loadProbe.ts`; the other two plugins
  import it from `../manta/lib/loadProbe.ts` (dynamic, so a missing file costs only the probe). Read: slope of `rss` against `loadSeq`, `exitListeners` over time, `heap` counts over time.
- **Load-safe plugins:** a plugin keeps NOTHING process-wide in a module variable (the copy is new per boot, so it is a new one per boot, and anything registered process-wide from a copy pins that copy and its setup's
  context). State a plugin needs process-wide lives once on `globalThis[Symbol.for("manta.<plugin>")]`: `manta-claude-max` has ONE fingerprint recorder and ONE `exit` listener per process
  (`processFingerprinter`); the `manta` plugin keeps one WEAK entry per folder (`takeOverEventStream`, `manta.event-streams`) and a new setup for a folder releases the previous event reader of that folder. The reader is a plain `await iterator.next()` loop (a `Promise.race` against a long-lived promise leaks per event, per reader, and every reader takes every event).
  A new plugin-level `process.on`, module-level registry or timer needs the same treatment. Tests: `plugin-load-probe.test.mjs`, `plugin-load-safe.test.mjs`.

### Verifying a deploy actually landed

Never trust "the workflow was green" alone for the FIRST run of a new pipeline —
check the live artifact:
```
curl -s -o /dev/null -w "%{http_code}\n" https://mantaui.com/llms-install.md   # web
curl -s -o /dev/null -w "%{http_code}\n" https://mantaui.com/downloads/Manta-latest.dmg  # desktop
# server — there is NO `manta-latest-<arch>.tar.gz`; those URLs 404. The only
# stable name is the manifest, which names the VERSIONED tarball per arch:
curl -s https://mantaui.com/releases/manta-latest.txt   # version= + file_/sha256_ per arch
curl -s -o /dev/null -w "%{http_code}\n" https://mantaui.com/releases/manta-<version>-linux-x64.tar.gz
curl -fsS https://gateway.mantaui.com/healthz    # gateway → {"ok":true}
node scripts/release/asc.mjs   # (on the box) — ASC build state for iOS (VALID = really uploaded)
```
For byte-parity, `sha256sum` the live file vs the repo copy (the web workflow
already does this and fails red on drift).

