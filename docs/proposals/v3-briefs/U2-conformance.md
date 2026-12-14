# U2 — Protocol conformance and fault-injection suite (Wave 0)

Branch: `v3/u2-conformance` from `origin/main`. Estimate: 3 agent-days. Depends on: the spec only. Runs in parallel with U1, U15, U13. **You must not be the agent that writes U1 (the protocol package)**, and you must not read U1's code before your scenarios are written: you write the tests from the spec, so they can catch U1's mistakes.

## Goal

Manta is splitting into an app, a **coordinator** and a **worker daemon** that talk over one WebSocket protocol (Appendix A of the proposal) with defined state machines and invariants (Appendix B): `git show fad4f636:docs/proposals/2026-12-14-manta-coordinator-workers-v3.md`. Build the **conformance and fault suite** that proves any implementation of that protocol keeps its invariants under message loss, duplication, reordering, disconnects, crashes and restarts. It runs today against the pure reducers (U1) and later, unchanged, against the real coordinator + worker (U14). It is the gate for the contract freeze (R1) and for the switch-over.

## What to build (you own only these files)

`tests/worker-conformance/`:

| File | What |
|---|---|
| `harness/stack.mjs` | The **Stack interface** every adapter implements: `create({ workers, slots, seed }) → stack` with operations `submitJob(params)`, `prompt(convId, text)`, `stop(jobId)`, `pause(jobId)`, `continue(jobId)`, `revoke(workerId)`, `disconnect(workerId, ms)`, `kill(workerId)` (SIGKILL-equivalent: process state lost, journal kept), `killOpencode(workerId)`, `restartCoordinator()`, `advance(ms)`, `openPty(...)`, `ptyWrite/ptyRead`, `exec(...)`, `settle()`; and observations `results()` (per attempt, as delivered to the parent), `starts()` (per attempt, per worker), `appliedFrames()`, `storedParts(convId)`, `opencodeParts(convId)` (the worker side's truth, for I9), `promptsReceived(convId)`, `spawnCount()` (coordinator child processes, for I10), `capabilities` (e.g. `{ realProcesses, pty, exec, opencode }`). |
| `harness/faultTransport.mjs` | In-memory transport between coordinator and workers with seeded faults: drop, delay, duplicate, reorder, cut link, both directions, per frame type. |
| `harness/invariants.mjs` | Checkers for I1–I10 over a finished scenario's observations; each failure names the invariant, the seed and the frame trail. |
| `adapters/reducers.mjs` | Adapter that wires U1's pure package (`src/shared/workerProtocol/index.mjs`) into the Stack interface with the fault transport and a simulated clock. Write it against the API below; it only runs once U1 exists. |
| `adapters/README.md` | How U14 adds the real-stack adapter (same scenarios, real processes, the separate-container worker case). |
| `scenarios/*.test.mjs` | Every scenario in Appendix B's "Required scenarios", one file per group, each parameterised over the adapter and over ≥ 50 seeds. Scenarios needing a capability the adapter lacks (real processes, PTY, exec, opencode, wake) are registered and **skipped with the reason "needs <capability> (U14)"**, never left out. Add: a worker in a separate directory with **no shared paths** (coordinator never reads a worker path; for U14's container run), and the switch-over: **pause every running job, restart coordinator and worker, each paused job continues exactly once as a continuation round**. |
| `scripts/worker/fault-proxy.mjs` | A real WebSocket proxy (uses the existing `ws` dependency) that applies the same seeded faults between a real worker and a real coordinator, for U14. Unit-test it with two local `ws` endpoints. |
| `run.mjs` | `node tests/worker-conformance/run.mjs --adapter reducers [--seeds 200] [--only <scenario>]` and a summary: passed / failed / skipped-with-reason per scenario. |

**U1's API you bind to** (frozen by its brief; read only the brief, not the code, until your scenarios are written): `src/shared/workerProtocol/index.mjs` exports `FRAME_TYPES`, `encode`, `decode`, `validate`, `ulid`, `initialRun`/`reduceRun`, the worker-job, worker-link and conversation reducers (`reduce*(state, event) → { state, effects }`, events `{kind:"frame"|"timer"|"cmd"|"tick"}`, effects `{send}|{setTimer}|{clearTimer}|{deliverResult}|{bookUsage}|{storeLate}|{log}`), `createJournal({ fs, dir, capBytes })` with `append/pending/trim/load/compact`, `createAckTracker`, `checkHello`, `memFs()`/`nodeFs()`, `TIMERS`, `CLOSE`.

## Out of scope

The protocol package itself, any server or daemon code, the real-stack adapter (U14), opencode, Freestyle. Editing files outside `tests/worker-conformance/` and `scripts/worker/fault-proxy.mjs`. New dependencies.

## Acceptance tests

1. Every scenario listed in Appendix B "Required scenarios" plus the two added above exists, with its skip reason when the adapter can't run it. `run.mjs` prints the full list.
2. Against U1's branch (`git fetch origin v3/u1-protocol` and merge it into a **local, unpushed** test branch; your pushed branch stays based on `main`): every runnable scenario passes over 200 seeds, or each failure is reported as a suspected U1 bug with seed and trail (that is a valid, useful outcome: don't change U1 or weaken the test).
3. **Mutation check**: on that local test branch, break U1 in five deliberate ways (accept a stale epoch; deliver a result twice; apply a duplicate D-frame; start more than `slots`; drop a final `conv.part` on compaction); the suite catches each one. Record the five patches and the failing scenario names in your report; don't commit them.
4. `fault-proxy.mjs` unit test: drop/duplicate/delay counts match the seed.
5. If U1 isn't pushed when you finish the rest, say so, deliver everything else, and list 2 and 3 as pending.

Runs: the suite against reducers is light and may run locally per file while iterating; the full check once at the end on Freestyle: `~/.local/bin/fs-run.sh mantaui <worktree> '[ -d node_modules ] || npm ci; node tests/worker-conformance/run.mjs --adapter reducers --seeds 200 && npm test' dev-manta-base`.

## Who reviews

@tech-lead, at R1 together with U1.

## Rules for every v3 unit

- **Repo**: MantaUI (`/home/dev/projects/better-ui`, npm, Node 24). Create your own worktree and branch from `origin/main`. Commit on that branch and push it. **No pull request, never merge, never force-push, never touch another checkout.**
- **Read first**: the repo's `AGENTS.md` and the proposal's Appendix A and B at commit `fad4f636`.
- **Heavy work never runs on this box** (no full test suite, no full typecheck, no build, no docker): only on Freestyle via `~/.local/bin/fs-run.sh mantaui <your-worktree> '<cmd>' dev-manta-base`, in the Shell tool's background mode. If the `dev-manta-base` snapshot is missing, say so; don't create or delete snapshots.
- **Fix loops run targeted tests only**; the full check once at the end, again only if code changed after it.
- **No new dependencies; no user-facing control, screen or workflow step.**
- **Don't change the spec.** If it is wrong or ambiguous, write the question and your proposed answer in your report and carry on with the rest.
- **Report**: branch and head sha; files; each acceptance test with the command and its result line; what you didn't do and why; open questions.
