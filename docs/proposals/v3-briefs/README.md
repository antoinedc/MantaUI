# Briefs, rev. 3 (2026-12-23)

Plan: `../2026-12-23-manta-workers-rev3.md`. Contract: `src/shared/workerProtocol/README.md`. The Wave 0 briefs of 14 December are done; they are on branch `daemons-proposal-v3`.

**First:** the R1 branch `v3/r1-freeze` gets an independent review and is merged. It changes no behaviour: the package has no caller yet and the installer only writes a worker service when asked.

## M1: a real task on a Freestyle machine, off by default
| Unit | Brief | Owns | Wave |
|---|---|---|---|
| A | `M1-A-daemon.md` link, git, agent tools on the machine | `src/worker/{index,link,loopback,git,pack}.mjs` | 1 |
| B | `M1-B-engine-runner.md` OpenCode adapter, running a task, "is it over" | `src/worker/{engine,runner}.mjs`, `src/shared/jobEnd.mjs` | 1 |
| C | `M1-C-store-gateway.md` SQLite store, worker endpoint, bundles, tools allowlist; then the process they run in and its link | `src/coordinator/{store,workers,link}/`, `src/coordinator/main.mjs` | 1, process in its second round |
| Join | `R1-fix-round.md`, last section: A, B, C, D on one branch and a first real task | branch `v3/m1-join` | after their second round |
| D | `M1-D-machines.md` Freestyle machines, snapshot, model login at the edge, spend | `src/coordinator/machines/`, `scripts/worker/` | 1 |
| E | `M1-E-session-host.md` the server reads and steers a remote conversation like a local one | `src/coordinator/sessions/`, one seam in `src/server/opencode.mjs` | 2 (can start in wave 1 if a slot is free) |
| F | `M1-F-job-seam.md` placement, the setting, wiring into the job engine | `src/coordinator/runs/`, `src/server/delegate.mjs`, `src/server/index.mjs` | 2, after #2158 and #2159 are merged |
| G | `M1-G-proof.md` real-stack tests, then the live trial | `tests/worker-conformance/adapters/real.mjs`, `scripts/worker/e2e/` | 3 |

A, B, C and D run at once: no shared file. Only E touches `opencode.mjs`; only F touches `delegate.mjs` and `index.mjs`.

## M2: the normal route
`M2-units.md`: five units. H, I, J and K at once, then L.

## M3
`M3-outline.md`: the coordinator's store for everything, the box as a worker. Final briefs after M2's three days.
