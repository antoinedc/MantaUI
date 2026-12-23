# M1-G: proof on the real stack, then the live trial
Common rules: `_common.md`. Branch `v3/m1-g-proof`. After F. By an agent that built none of A–F.

**Build**
1. `tests/worker-conformance/adapters/real.mjs`: the suite against real processes: the server's gateway and SQLite store, `manta worker run`, OpenCode with the scripted model, the worker in its own container, every link through `scripts/worker/fault-proxy.mjs`. Same scenarios; those needing terminals or `exec` stay skipped (M3). `edges.test.mjs` included (adapter README, "Added on 23 Dec").
2. `scripts/worker/e2e/`: one command that starts a sandboxed server, a real Freestyle machine and the scripted model and services, runs 10 tasks (3 at once) and prints one table.
3. The app contract suite (`tests/app-contract`) with one job placed on a machine: no case may differ.

**Accept**
- Conformance on real processes, 20 seeds; the no-shared-paths scenario included.
- E2E: 10 of 10 end right; the server restarted and the link cut during the run; nothing left on Freestyle.
- Secret search as in M1-D, after real traffic.
- Numbers: launch to first message (p50 ≤ 6 s, p95 ≤ 12 s); box main-thread time per running remote task, against a local one (harness: `docs/reviews/2026-12-22-server-load/`); cost per task; time to first output per model step (first real task: 10 s median, 40% of the task).

**The live trial (the lead runs it, after owner sign-off and a release):** 10 real tasks, one project, `dev`. Then compare with 10 local ones: outcome, rounds, time to first message, total time, cost. It must show: every result arrived once; the branch is on the box; the machine is gone after 24 h; no secret found on one of them. Then the stop/go of M1.
