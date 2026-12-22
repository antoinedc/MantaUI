# Fix design: spawn helper, a killed command is reported ended only when it has exited (2026-12-21)

Item #188 (B2 follow-up F2 / R3-1). Owned area: backend speed (`docs/reviews/area-log-backend-speed.md`).
Reviewed: `src/server/spawnHelper.mjs`, `spawnHelper.test.mjs` at origin/main **39f527b1** (B2 merged as #2045, round-4 state); round-2/3 reviews and
probes on branch `owner-check-b2-round-3-freeze` (070f93320); callers of `exit`/`close` in `src/server`.
Choice: **mirror Node's own two-event end over the helper protocol** (the command's exit and its streams' close are reported separately; the call
ends the way a direct call ends), plus a kill acknowledgement so the 2 s grace only catches a frozen helper, and no early re-signalling of a
command that is already dying. One option fixes all four symptoms below; the others leave at least two.

## Triage (by cause)
Records: the helper is not live anywhere yet (no `[spawn-helper] ready` line in this box's journal since 2026-12-19), so there is no production
failure; the records are the review probes, re-run on main today (`docs/reviews/evidence/b2/item-188/base-39f527b1.txt`, Node 22.22.2).

| Case (probe) | Direct | Helper @39f527b1 | First thing that goes wrong |
|---|---|---|---|
| Timed-out command cleans up 4 s, then removes its lock (`slow-sigterm`, `lock-probe`) | ends 4.5 s, code 1, lock removed at 4.6 s | ends **2.5 s, SIGTERM**, lock **never removed** (still there at 14 s); cleanup trap ran **twice** | the call is ended by the 2 s grace clock, not by the command's exit |
| Timed-out command, 2 s cleanup, no lingering child (`orphan-pipe` noOrphanSlowTrap) — **independent case** | ends 2.5 s, **code 1** | ends 2.5 s, **SIGTERM** (wrong outcome reported) | same: the grace ends the call and invents the result |
| Timed-out command whose own child holds the pipe (`orphan-pipe` orphanHoldsPipe, ssh under `git ls-remote`) | ends 0.5 s | ends 2.5 s | the helper reports an end only when the pipes close (child `close`), never at the exit |

**General cause (CONFIRMED, traced and measured):** the helper reports one event, "the command and every holder of its pipes are done"
(`spawnHelper.mjs:240-245`), so the server cannot end a call at the command's exit the way Node does once the caller has stopped reading; to bound
the call it ends it on a clock instead (`:379-382`, `:512-523`), which reports a still-running command as ended, with a signal it never died of.
**Consequence that makes it lasting:** ending on the clock also re-signals the command from the server (`:516`) and drops the connection (`:522`);
the helper treats the dropped connection as "caller gone" and runs its server-death escalation on a command already dying: SIGTERM again after
`min(timeout, ceiling)` and **SIGKILL 5 s later** (`:157-170`), which kills the cleanup half-way. Measured: the lock is left for good.

Cause group: "process starts from a 1–2 GB server" (B2). Earlier fixes in the group for this symptom: round 3 (wait for the pipe after an
acknowledged kill) — overfit to the slow-cleanup case, broke the orphan case (R3-1), reverted; round 4 (end at the grace) — narrow, accepted as a
Should. This note replaces both.

Variant search (where the same mistake lives):
1. Every `execFile` with `timeout` or `maxBuffer` through the helper (git through simple-git and our own runners; about a dozen call sites pass a timeout, rough grep count).
2. `spawn` with the `timeout` option and `stdio: "ignore"` (the Claude credentials refresh, `opencode.mjs:3369-3377`, resolves on `exit`): today
   resolved at the grace while `claude` may still be writing its credentials file.
3. The proxy emits `exit` only at the pipes' close (`:474`), later than Node does; a caller acting on `exit` waits for orphans.
4. Server death while a killed command is cleaning up: the abandon escalation applies the command's own `timeout` again from the moment of
   abandonment and then SIGKILLs it, where a direct child is never signalled again.
5. A helper that hangs on its way out waits for every pipe holder, even after its own child exited (`live` only shrinks on `close`; read from the code, not measured).

## Options
| Option | Right on failing + neighbouring cases | Cost / limits | Fit | Build / run | Verdict |
|---|---|---|---|---|---|
| A. Mirror Node's end: helper sends EXITED at the child's `exit` and an ACK on a kill; the proxy emits `exit` then, and `close` when the command has exited AND each output stream has closed (a stream the caller destroyed counts as closed: execFile's timeout/maxBuffer path); the grace only fires when the kill is not acknowledged; an already-killed or exited command is not re-signalled early | all 3 triage rows = direct; variants 1-5 covered | 2 small frames per killed call; nothing per normal call except one EXITED frame (~20 bytes) | same seam, same protocol; the helper stays a pass-through once libuv ≥ 1.53 | S-M: ~60-80 lines + tests; nothing new to run | **Chosen** |
| B. Keep the protocol; at grace expiry check from the server whether the command is still alive (`/proc/<pid>`) and keep waiting if so | fixes row 1 only partly (a zombie of a frozen helper looks alive; pid reuse); rows 2-3 unchanged (exit still at close, wrong outcome) | a poll per killed call | Linux-only side channel beside the protocol | S, but a second source of truth | Rejected |
| C. Longer grace (e.g. 10 s) | still wrong past 10 s; orphan case gets worse (10 s); a number tuned to the trigger | — | — | XS | Rejected (tuned threshold) |
| D. Retire the helper: a Node whose libuv ≥ 1.53 starts children with posix_spawn | removes the whole class | — | not available: Node 22 and 24 LTS bundle libuv < 1.53 (research library entry "Node child_process.spawn blocking…", 1 day old, sources t3code #21289, Paseo #13676) | — | Later; the helper's own exit path already handles it (`needsHelper`) |

## Choice and why
A is how Node itself defines the end of a child (`exit` = the process ended; `close` = it ended and its stdio closed), so "helper result =
direct result" holds by construction instead of by a clock. B adds a second, Linux-only truth and leaves the wrong outcome; C is a tuned number.
The kill ACK (shape known from round 3, `23e9b7ddd`) is what separates "the command is slow to die" (wait, as direct) from "the helper is frozen"
(end at the grace, as now). Round 3 failed because it waited for the pipes; A waits for the exit only, and for the pipes only when the caller is
still reading them, exactly as Node does.

## Build brief for @dev
- **To:** @dev. **Goal:** through the spawn helper, a killed or timed-out command is reported ended when it has really exited, with its real exit
  code/signal, and the call still ends at that exit when a child of the command keeps the pipes open.
- **Read first:** this note; `src/server/spawnHelper.mjs` (header, `runHelper`, `ProxyChild`, `collectOutput`); the round-3 diff
  `git diff 23e9b7ddd ff3f7b418 -- src/server/spawnHelper.mjs` (the ACK frame shape); `docs/reviews/evidence/b2/item-188/`.
- **Settled:**
  1. Helper → client: a new frame at the child's `exit` (code, signal); the existing EXIT frame stays "streams closed, connection ends".
  2. Helper → client: ACK when it receives a kill (as round 3). An acknowledged kill clears the grace; an unacknowledged one still ends the call
     at the grace exactly as today (frozen-helper path unchanged).
  3. Proxy: on the exit frame set `exitCode`/`signalCode` and emit `exit` once (never twice; `_finish` must not re-emit it). Emit `close` when the
     command has exited and every piped output stream is closed; a stream the caller destroyed is closed. So execFile (which destroys its streams
     on timeout/maxBuffer) ends at the exit; a `spawn` caller still reading ends at the pipes' close, as with Node. Then end the connection.
  4. Helper: when its child has exited and the connection goes away, destroy that child's output streams so the entry leaves the live set at once
     (the helper must not wait for a pipe holder that is not its child to exit on drain). Never signal an exited child.
  5. Helper abandon of a child that was already sent a kill by the caller: no new SIGTERM on the `timeout` clock; it gets the ceiling (10 min)
     before SIGKILL. A child not yet killed keeps today's abandon rule (SIGTERM after its own timeout or the ceiling, SIGKILL 5 s later).
  6. A command that ignores its kill signal is waited for, as a direct call is (see Decisions).
- **Build:** the elements above, in `spawnHelper.mjs` only. Header comment ("A HELPER THAT HANGS…") rewritten to the new rule.
- **Tests (rewrite / add in `spawnHelper.test.mjs`):** rewrite "a command that takes longer than the kill grace to die ends the call at the grace"
  into: ends at its real exit (≥ 3 s cleanup, < 5 s), real code 1, lock file removed before the callback, trap ran once. Keep "a timed-out command
  that left a child running…" (< 3 s, now expect < 1.5 s). Add: `spawn` + `timeout` + `stdio:"ignore"` resolves `exit` at the real exit after a
  slow trap; a `spawn` caller still reading gets `exit` before `close` when an orphan holds the pipe; server death during a killed command's cleanup
  leaves the lock removed (no SIGKILL before the ceiling).
- **Out of bounds:** no new option, setting or env var; no change to the start deadline, the refused-connection path, flow control, the counter,
  or callers. No `/proc` polling. No change to which calls are proxied.
- **Done when (corpus gate):** run every probe of `docs/reviews/evidence/b2/item-188/review-probe.mjs.txt` (freeze-no-condemn ×3,
  freeze-after-connect ×3, hang ×2, hang-after-start ×2, server-dies SIGKILL/SIGTERM, connect-race, lost-no-listener, zombie, slow-sigterm,
  orphan-pipe) and `lock-probe.mjs.txt`, direct and helper, on base 39f527b1 and on the branch; commit one table, one row per probe and mode.
  **Expected to move (helper mode only):** slow-sigterm → ~4.5 s, code 1, lock removed; orphan-pipe orphanHoldsPipe → < 1 s SIGTERM;
  noOrphanSlowTrap → ~2.5 s code 1; lock-probe → lock removed at ~4.5 s, trap once. **Must not move:** every direct row; hang, hang-after-start,
  zombie (frozen helper: still ends at timeout + grace); freeze ×6 (restarts 0); server-dies (no index.lock); connect-race / lost-no-listener
  (20/20, 0 uncaught). Each moved value explained in the report. Related tests: `spawnHelper.test.mjs`, `spawnCounter.test.mjs`,
  `knowledge/identity.test.mjs`, plus any test file importing the seam — ×3, 0 cancelled. Heavy runs on Freestyle (`~/.local/bin/fs-run.sh`,
  background, Node 22.22.2); single test files may run locally. Targeted tests while iterating; full check once at the end.
- **Report:** branch, commit, the gate table, test runs, deviations, cases left unhandled.
- **On return:** send the branch to @tech-lead for owner review.
- **Size:** S-M, one branch, no split.

## Decisions for the user (recommendation first)
1. **(Recommended) A command that ignores its kill signal makes its call wait, as it did before the helper.** Today, through the helper, such a
   call is reported ended after 2 s while the command keeps running; with this fix it behaves exactly like a direct call (which is what ran for
   months before B2). Alternative: keep a long safety bound (e.g. 60 s) — but then the helper again reports a running command as ended.

## Unverified / assumptions
- A helper that freezes AFTER acknowledging a kill leaves that call waiting until another call's start deadline condemns the helper (2 s after the
  next start; the server starts ~465 commands a minute, B2 measurement). Assumed acceptable; the corpus gate's hang-after-start probe stays green.
- Git's own SIGTERM cleanup is normally milliseconds; the > 2 s case is rare (big index, slow disk, hooks). Severity stays as filed (low), but when
  it happens the lock is permanent, not temporary.
