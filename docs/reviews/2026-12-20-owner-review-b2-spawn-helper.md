# Owner review — B2 spawn counter + spawn helper (2026-12-20)

Spec: `docs/reviews/2026-12-20-fix-design-backend-speed.md` §2 and brief B2 (d3f101b95).
Branch `b2-spawn-counter-spawn-helper` @ **36563f89f** (B2a 123e5c973, B2c 709120dfc, B2b 36563f89f), against origin/main 1ace8519.
Evidence: `docs/reviews/evidence/b2/` (probe script, job script, run output). Runs on a Freestyle VM, Node **22.22.2 / libuv 1.51.0** (the box's version).

```
VERDICT: FIX FIRST (CHANGES)
COMMIT: 36563f89f   CORPUS: bench + 6 adversarial probes + 72 related tests, evidence/b2/run.txt
UNVERIFIED: @dev's "full suite and typecheck green" (not re-run; related tests only); mutation claims (not re-run)
```

## Verdict in one paragraph
The speed gain is real and the parity work is careful: re-measured **54 ms → 0.2 ms p50** per start at 1.55 GiB (spec: >30 ms direct, <2 ms helper),
72/72 related tests green on Node 22.22.2, the daemon exclusions hold, the socket is private. Two failure modes are not acceptable to ship:
**(1) when the server exits (every restart, every self-update) the helper SIGKILLs every command still running** — measured, it leaves a stale
`.git/index.lock` that breaks git in that repository until someone deletes it; before this branch those commands finished (the unit runs with
`KillMode=process` precisely so children survive). That rule came from my own spec ("if manta-server dies, the helper kills its children"); the
measurement shows it was wrong. **(2) A helper that hangs instead of dying is never noticed: every call through it waits forever, timeouts
included** (measured: an `execFile` with a 1 s timeout still pending after 8 s). Both are small fixes.

## Findings

| # | Severity | Finding | Where | Evidence |
|---|---|---|---|---|
| 1 | **Blocking** (data/broken git) | Server exit → helper SIGKILLs children mid-run | `spawnHelper.mjs:118-131, 154-162, 203-207, 295-301` | MEASURED |
| 2 | **Blocking** (unmet spec "timeouts honoured", hang) | Hung helper: no liveness check, timeouts never fire | `spawnHelper.mjs:337-341, 455-469, 581-586` | MEASURED |
| 3 | Should | ESPAWNHELPER is not a narrow race: every call made while the server is busy after the helper died fails | `spawnHelper.mjs:292-307, 455-458` | MEASURED |
| 4 | Should | No back-pressure: 400 MB output, paused reader → +610 MiB in the server, 440 MiB held by the helper (direct: +1 MiB) | `spawnHelper.mjs:186-188, 264-265, 274-276` | MEASURED |
| 5 | Should | Counter labels name the shared runner, not the caller (all tmux = `tmux.mjs:47`, 11 modules = `gitExec.mjs`) | `spawnCounter.mjs:37-48, 90` | INFERRED (code read) |
| 6 | Nit | A future `spawn()` caller without an `error` listener crashes the server on ESPAWNHELPER | `spawnHelper.mjs:305` | MEASURED (20/20 uncaught); no current caller affected |
| 7 | Nit | Sweep stops at the first undeletable dir; an explicit `shell: false` sends the call direct | `spawnHelper.mjs:600-616, 226` | INFERRED |

### 1. Blocking — a server exit kills every command still running (SIGKILL)
- **What happens:** the helper's stdin closing (server exited: crash, `systemctl restart`, self-update) runs `killAll()` with SIGKILL; each caller's
  socket closing also SIGKILLs its child. Before B2b, with `KillMode=process` (scripts/systemd/manta-server.service), those children ran to the end.
- **Measured** (probe `server-dies`): a mini server starts `sh -c 'sleep 2 && touch mark'` and `git add -A` over 60k files, then is SIGKILLed after 150 ms.
  Direct: mark written, no lock. Helper: **mark never written, `.git/index.lock` left behind**. Git refuses every later index write in that repo
  ("Another git process seems to be running") until the lock is removed by hand. At ~465 starts a minute, some git command is in flight at most restarts.
- **What would pass:** when the server is gone, the helper stops listening and lets the children it has finish (output discarded), then exits;
  bounded: after each call's own `timeout` (or a ceiling, e.g. 10 min) send SIGTERM (git removes its locks on SIGTERM), SIGKILL 5 s later. A caller's
  connection closing while the server is alive (not a path today) may keep SIGKILL. On a helper crash, the client side sends SIGTERM, not SIGKILL.
  Test: the `server-dies` probe as a real-process test — late child finishes, no `index.lock`; plus "helper exits once its last child ends".

### 2. Blocking — a helper that hangs is never noticed; timeouts don't fire
- **Measured** (probe `hang`, helper SIGSTOPped): `execFile("sleep", ["30"], {timeout: 1000})` **still pending after 8 s**; a plain `spawn("true")`
  still pending after 9 s; status still `ready`. A kill or a timeout is only a frame written to the helper; nothing ever ends the call locally.
- Consequence: every simple-git call (120 s block timeout), every `gitExec`/`execFile` with a timeout, `getVcsBranch` (no timeout) hangs for as long as
  the helper does — project identity, Fleet, branch footer, forge checks. tmux survives only because `spawnRun` has its own rejecting timer.
- **What would pass:** (a) a start deadline: no `spawned`/`fail` frame within ~2 s of a request → the helper is declared down (SIGKILL it, restart with the
  existing back-off; the pending calls take the "lost" path); (b) a timeout/kill not followed by an exit frame within a grace (~2 s) ends the call
  locally with the kill signal, as Node's direct call would have. Test: the `hang` probe — the 1 s timeout call ends by ~3 s, later calls go direct,
  the helper is restarted.

### 3. Should — the ESPAWNHELPER window is as long as the server's freeze
- Asked: "is the race acceptable?" **Not as built.** The window is not the microseconds between a check and a connect: it is everything the server does
  between the helper's death and the moment its event loop processes the exit event — and the server is slowest exactly when it is busy.
  **Measured** (probe `connect-race`): helper SIGKILLed, main thread busy 50 ms, then 20 `execFile` calls: **20/20 failed with ESPAWNHELPER**.
- Callers mostly treat it as transient (identity → unresolved, tmux → failure), so one bad answer per call, not lasting damage; hence Should.
- **What would pass:** a connection that is refused (or whose socket path is gone) has delivered nothing, so the call is safe to start directly:
  do that inside the look-alike child (forward the direct child's events and streams) and count it. Keep ESPAWNHELPER only when the request may have
  reached the helper (a second start could double a non-idempotent command). Test: `connect-race` → 20/20 ok, 0 errors.

### 4. Should — no back-pressure; memory follows the slowest reader
- **Measured** (probe `slow-reader`, `head -c 400M /dev/zero`, reader paused 3 s): direct +1 MiB (the pipe fills and the child blocks); helper
  **+610 MiB in the server and 440 MiB resident in the helper**.
- No current caller pauses a child's output (all read in flowing mode; execFile stops at `maxBuffer`), so nothing breaks today; but a future
  "stream git output to the client" path would load the whole output into a 1–2 GB process, and the helper, whose whole point is to stay small (a
  larger helper forks slower), keeps that memory.
- **What would pass:** per-connection flow control, ~20 lines: helper pauses the child's stream when `sock.write` returns false and resumes on `drain`;
  client pauses the socket when `push()` returns false and resumes in `read()`. Test: `slow-reader helper` < 20 MiB in both processes.

### 5. Should — the counter can't tell the callers B2c needs apart
- The caller is the first `src/` frame, which for most starts is a shared runner: every tmux command is `server/tmux.mjs:47 tmux`, every git command
  through `tmux.run("git")` is `server/tmux.mjs:47 git`, 11 modules share `gitExec.mjs`. The remaining B2c work (status poller's tmux calls, landed-branch
  checks) needs to know *which* caller. This follows my spec's wording; the spec was too coarse.
- **What would pass:** label = first `src/` frame plus the first frame in a *different* `src/` file (`tmux.mjs:47 ← status.mjs:120 tmux`); calls are
  synchronous down to the start, so the stack has it. Cardinality stays bounded by the recorder. Test: two callers of `tmux.run` get two labels.

### 6. Nit — no-listener crash
- A `spawn()` caller without an `error` listener gets an uncaught ESPAWNHELPER (MEASURED: 20/20 uncaught in the window). All current direct `spawn`
  sites have one (checked: local.mjs:649, opencode.mjs:3068 and :3363, tmux.mjs:47, cliUpdates.mjs:130, upgradeV2.mjs:1139, claudeCliVersion via
  cliUpdates; execFile and simple-git always listen). Finding 3's fix removes most of the exposure; a line in the header for future callers suffices.

### 7. Nit
- `sweepStaleDirs`: an `rmSync` that throws (another user's dir in a sticky /tmp) aborts the rest of the sweep; wrap it per entry.
- `planSpawn` treats an explicit `shell: false` (research/skillsCli.mjs:153) as unproxiable; `false` is the default and could be accepted.

## Focus questions, answered
1. **Behaviour parity** — late `child.pid`: no `src/` reader (only `resourceSnapshot` sorts its own rows); OK. Back-pressure: finding 4. Signals: names
   and numbers pass through; group kill by real pid works (test). Env/cwd: the caller's env (or the server's `process.env` at call time) and
   `process.cwd()` are sent; tests cover both. Error codes and execFile shapes (code, killed, signal, cmd, maxBuffer RangeError, ENOENT then close −2):
   covered by the tests, re-run green. stdin: `git check-ignore --stdin` (files.mjs) is the real stdin user; `end(input)` → data frame then end frame,
   test green. tmux send-keys uses arguments, not stdin. Through-the-seam test proves tmux `spawnRun` and simple-git go through the helper (the spec's
   independent case). **Broken features found: only under findings 1 and 2.**
2. **Socket security** — `mkdtemp` makes a 0700 directory with a random suffix (no collision, no symlink race); only the same user (or root) can connect,
   and that user can already run anything: no privilege gained. Malformed frames can crash the helper, which then restarts; same-user only. OK.
3. **Hangs and races** — finding 2 (hang: Blocking), finding 3 (race: not acceptable as built, Should).
4. **Daemon exclusions** — self-update (opencodeAdmin.mjs:258, execFile `detached` + `stdio: "ignore"`), the V2 upgrade script (upgradeV2.mjs:1009) and
   the nohup opencode start (upgradeV2.mjs:1134) are all detached with nothing piped → direct (planSpawn:239, test). opencode normally runs as its own
   systemd unit. The tmux server daemonises itself and is not tracked by the helper. **No daemon goes through the helper.** But non-daemon children did
   outlive the server before this branch: finding 1.
5. **Counter labels** — correct per my spec and stable (simple-git labelled with the subcommand; exec counted once); too coarse to rank callers: finding 5.

## Spec check
- B2a counter: met (format, top 12, one decimal; label caveat 5).
- B2b helper: met except "kill and timeouts honoured" under a hung helper (2), and the exit behaviour my spec asked for is wrong (1). Bench re-measured
  on the box's Node: direct 54 ms p50 / 59 ms p95, helper 0.20 / 0.53 ms — passes.
- B2c: partial (identity 4 → 3 git runs; `remote -v` reads the rewritten URL, real-git test). The tmux and once-per-worktree parts wait for the counter's
  data, which the spec allows ("from the counter"); not blocking. Note: `staleMs` was already set in production (engine.mjs:166), as @dev says.

## NEXT — brief for @dev (round 2, same branch)
- **Goal:** the helper never makes a command end differently from a direct start: commands finish when the server exits, and a stuck helper is detected.
- **Fix:** findings 1 and 2 (blocking), 3, 4, 5 (should); nits 6–7 if trivial. No new control or setting (the env switch stays the only one).
- **Tests:** turn the four probes in `docs/reviews/evidence/b2/review-probe.mjs.txt` (`server-dies`, `hang`, `connect-race`, `slow-reader`) into
  real-process tests that go red on today's code; one test for two `tmux.run` callers getting two labels. Freestyle only, Node 22.22.2
  (`npx -y node@22.22.2`), related tests while iterating, the full suite + typecheck once at the end; re-run the bench.
- **On return:** send the branch to @tech-lead for owner review (round 2).

## After merge — live check (lead, 24 h after deploy)
- Journal: a `[spawn-helper] ready` line per boot, no repeating `lost`/`not ready` lines; `[latency] spawn` lines show p50 < 2 ms per caller.
- Spec targets: `[cpu-profile]` tops no longer led by `spawn`; freezes ≥ 2 s from ~33/h to < 5/h; `loopP99` < 100 ms in most minutes.
- After the first restart/self-update following deploy: no `index.lock` older than a minute under the box's worktrees
  (`find <roots> -path '*/.git/index.lock' -mmin +1`).
