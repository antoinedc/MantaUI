# The server comes back by itself when it hangs — spec

Status: draft for tech check. Item #590 (high). No screens, no new control or setting.
Builds on: `2026-12-17-send-responsiveness.md` (freeze profiler, graceful stop). Notes: `docs/repo-notes/release-box-runtime.md`.

## 1. Problem

**Story.** On 24 December, after a live profiling session, the server got stuck while exiting. From 07:16:53 to 09:30 it answered
nothing. The desktop and phone apps were dead until a person noticed and restarted it. The service manager restarts a server that has
*exited*; this one never finished exiting. The stall recorder saw every request time out, but by design it restarts nothing.

**Who has it.** Everyone on a box whose server hangs, whatever the cause. An owner away from their box can't fix it from the app.

**The cause, reproduced** with this repo's own profiler and shutdown code, on Node 24.19.0 and 26.15.1 (recipe in §9):

1. Our freeze profiler keeps an internal debugging session open for the server's whole life.
2. Once someone opens Node's debugger port (`SIGUSR1`), every later exit waits for *all* sessions to close. Ours never does.
   **Disconnecting the debugger doesn't help.** The server stays doomed to hang at its next exit, days later if need be.
3. The deliberate self-kill at the end of a normal stop hangs too: Node runs its exit steps before sending the signal.
4. If the exit comes from an uncaught error, **the error is never printed**.

**Why it was exiting at 07:16:53: probably an uncaught error or rejection, not proven.** A normal stop logs lines before it can hang; an
uncaught error in this state logs nothing, which matches. What the error was can't be recovered. FR-003 makes sure the next one is.

**How we'll know it worked**
- A hung server answers again within **3 minutes**, with nobody acting (24 Dec: over 2 hours).
- Must not get worse: a server that is slow but alive is never restarted. The longest freeze on record is about 19 s.

## 2. Appetite

One PR, 1–2 days. That rules out new services on the box, new dependencies, a health dashboard and alerts.

## 3. Scope

**In**
- The server is ended when its main thread has been silent for 2 minutes; the service manager then restarts it, as it does today after a crash.
- An exit no longer waits for a debugger.
- The reason for a crash or a hang is always in the log.
- Linux and macOS.

**Out**
- systemd's `WatchdogSec` in this version (§4).
- Hangs of OpenCode itself: another process, and restarting it cuts off running turns.
- Making freezes shorter: separate work.
- Telling the user in the app. They see the same reconnect as after any restart. A notice would be a new user-facing element that nobody approved.

**Accepted limits**

| Case | What happens | Why acceptable |
|---|---|---|
| Changes not yet written to disk when it hangs | The last few seconds of a few background records are lost | A hung server can't write them; today's manual kill loses the same |
| Someone pauses the server in a debugger for over 2 min | It is restarted | Rare, developers only; losing Manta for hours is worse |
| An out-of-memory snapshot takes over 2 min to write | It is cut short | Measured on a synthetic heap: 20 s at 250 MB, 45 s at 500 MB, 90 s at 1 GB, so about 6 min at the default 4.3 GB limit (extrapolated). Service comes first: the limit stays at 2 min, and the log line names this case |
| Hang during start, before the server listens | Not covered | Start-up may do long one-off migrations; an update already checks that the server came up |
| The whole process is stopped, or its threads are already gone | Not covered | Not seen here; only an outside watcher catches it (§4, B or C) |
| Main thread alive, but requests stay unanswered for another reason | Not covered | A different fault, not seen here; restarting on slow answers risks false restarts |
| It hangs again after every restart | Restarted about every 2 min, one log line each | Better than staying down |
| A box running without a service manager (the installer's fallback) | The server ends and stays down | Same as any crash there today; nothing exists to restart it |

## 4. Options

| | A. Watcher thread inside the server | B. systemd `WatchdogSec` | C. Separate checker service |
|---|---|---|---|
| Ends the 24 Dec hang | Yes, tested | By its documentation; not tested | Should; not tested |
| macOS | Yes | No, systemd only | Yes, needs a second definition |
| Whole-process deadlock | No | Yes | Yes |
| Existing boxes | Arrives with the server code | Service file patched on every box | New service installed on every box |
| Extra parts | None | Native add-on, or a process launched per ping | A script plus two service definitions |
| Main risk | Shares the process it watches | A server version that doesn't ping (a rollback) is restarted for ever | Restarts a slow server if it judges by HTTP |

**Chosen: A.** It fixes the hang we had, on both platforms, with nothing to install. **B is the next step, not a rejected idea:** take it if
a hang gets past A. Node can't send systemd's pings itself, because its datagram module is
[UDP only](https://nodejs.org/api/dgram.html); systemd [requires those pings](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html).

Fixing only the cause (§1) isn't enough: an endless loop would still take Manta down. The watcher alone isn't enough either: every exit
after a profiling session would cost 2 minutes and lose its error.

## 5. User stories

**US-1 (P1). A hung server comes back.**
- Given a running server, when its main thread stops responding for good (endless loop, or stuck while exiting), then it is ended after
  2 minutes of silence and answers requests again within 3 minutes of the hang, with nobody acting.
- And terminal sessions and OpenCode's running turns are not ended by it.
- And one log line says the server was silent, for how long, and that it was ended on purpose.

**US-2 (P1). A slow server is left alone.**
- Given a main thread frozen for 60 s that then recovers, then the server is not ended and the count starts again from zero.
- Given a laptop or VM that slept for hours, when it wakes, then the server is not ended because of the sleep.

**US-3 (P1). An exit after a profiling session is a normal exit.**
- Given the debugger port was opened, with the outside debugger gone or still attached, when the server is told to stop, then the process is
  gone within today's stop time (10 s) and does not need the watcher.
- Given the same, when an uncaught error or rejection happens, then its message and stack are in the log, the process exits as a failure, and
  the service manager restarts it.

## 6. Requirements

- **FR-001** The server is ended after 120 s of continuous main-thread silence. Watching starts once the server is listening.
- **FR-002** Silence is counted by the watcher's own regular checks, never by comparing clock times. On macOS the clock Node reads keeps
  running during sleep, so a time comparison would end the server at every long wake.
- **FR-003** An uncaught error or rejection is written to the log synchronously, before anything that can block. It still ends the process
  as a failure: errors are not swallowed to stay alive.
- **FR-004** No exit path (stop signal, uncaught error) waits for a debugger session.
- **FR-005** The watcher's log line is written without the main thread; the usual worker logging goes through it and would never appear.
- **FR-006** The watcher works when the freeze profiler is off (`MANTA_BLOCK_PROFILER=off`), has stopped, or is busy with a profile.
- **FR-007** The way the server is ended counts as a failure for the service manager, so it restarts it. Existing restart settings stay as they are.
- **FR-008** If the watcher can't start or dies, the server keeps running and logs one line.
- **FR-009** The repo note tells people to use the built-in on-demand capture for live profiling instead of opening the debugger port.

**Update path.** Everything is in the server code, so existing boxes get it with the normal update. No service file change, no manual step.

## 7. Libraries considered

Numbers fetched 24 Dec 2026.

| Need | Chosen | Considered | Why rejected |
|---|---|---|---|
| Notice a silent main thread and end the process | Node's own worker threads and shared memory, already used by the freeze profiler | — | Small; nothing to add |
| Ping systemd (option B only) | Not needed now | `sd-notify` 2.8.0 (Feb 2020), 7.5k downloads/week, 50 stars, last push Mar 2023, MIT, native | No release in almost 5 years; native build; Linux only |
| | | `unix-dgram` 2.0.7 (Aug 2025), 4.8M downloads/week, 81 stars, last push Jul 2026, ISC, native | Healthy, but built at install; the one to use if B is taken |
| | | `systemd-notify` command (part of systemd) | A process per ping; the unit must also accept pings from [any of its processes](https://www.freedesktop.org/software/systemd/man/latest/systemd-notify.html) |

## 8. Risks and open questions

**Risks**
1. Ending a healthy server. Covered by the 120 s limit (six times the longest recorded freeze), FR-002 and US-2.
2. The watcher suffers from the same hang. Tested for the exit hang and an endless loop, not for every native deadlock.
3. Restarts hide a real bug. Each one leaves a log line, and §9 counts them.

**For the tech check** (none needs the user)
- Own thread or shared with the freeze profiler? Recommendation: its own. The profiler's thread parses large profiles and can run out of memory.
- How to satisfy FR-004? Closing the inspector before exiting worked on both exit paths and both Node versions, with the debugger gone;
  with one still attached it was tested on Node 26 only. Killing from a child process also worked for the uncaught error.
- How long does an out-of-memory snapshot take on a large server? Answered in review: about 6 minutes at the default heap limit (extrapolated). The limit stays, because raising it would break the 3-minute goal.

**Assumptions**
- [NEEDS CLARIFICATION: the 07:16:53 exit was an uncaught error. The journal is on the production box, not readable from this task.
  Check that no `[drain]` or `[shutdown]` line precedes the hang.] The scope is the same either way.

## 9. Hand-off

**Goal.** A hung server is back within 3 minutes on its own; exits never wait for a debugger; the reason is always logged.

**Must keep.** Graceful stop (requests finish, stores are written), sessions surviving a restart, a crash restarting as fast as today, the
freeze profiler and on-demand capture.

**Acceptance checks** (real child processes, shortened limit where noted; run on Linux, on the shipped Node version)
1. Endless loop, short limit → process ended by the watcher, log line present. (US-1)
2. Freeze of half the limit, twice, with a recovery between → still running. (US-2)
3. Heartbeat clock jumps hours ahead between two checks → still running. (US-2, FR-002)
4. Freeze profiler on, `SIGUSR1`, connect and disconnect a debugger, then stop signal → gone within 10 s, watcher not involved. (US-3)
5. As 4, with an uncaught error, then with a rejection → message and stack in the log, failure exit. (US-3)
6. 4 and 5 with the debugger still attached. (US-3)
7. Check 1 with `MANTA_BLOCK_PROFILER=off`. (FR-006)
8. Once, on a VM with the real systemd unit: hang the server → it answers again within 3 minutes and a tmux session survives. (US-1, FR-007)

Checks 4 and 5 hang on today's code. **Recipe:** start a process with `startBlockProfiler` and `installShutdownFlush`, send `SIGUSR1`,
then send `SIGTERM` or throw. It prints "Waiting for the debugger to disconnect..." and stays. That text alone proves nothing: with the
profiler on, healthy exits print it too.

**After release, for two weeks** (the lead schedules it): count the watcher's lines in the server's journal, and stall-recorder gaps over
3 minutes outside planned stops. Any watcher line → file its cause as a bug. Any gap over 3 minutes → take option B.
