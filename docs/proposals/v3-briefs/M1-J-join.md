# M1-J: join the four parts, then one real task
Common rules: `_common.md`. Branch `v3/m1-join`, from `v3/r1-freeze`. **One @dev who built none of A, B, C, D.** Before E, F and G.

**Goal.** The worker, the coordinator's process and the machines work together on real Freestyle, proven by #424 done again by a real model. Today each part has only met stand-ins for the others.

**Read:** `src/shared/workerProtocol/README.md`, `R1-fix-round.md`, the four M1 briefs, then the parts at the head of their branches: `../better-ui-m1-a` (`v3/m1-a-daemon`), `-b` (`v3/m1-b-engine-runner`), `-c` (`v3/m1-c-store-gateway`), `-d` (`v3/m1-d-machines`). **Start when** the lead says each branch holds its "Last round" list. Check it first; what is missing goes back, it isn't built here.

## Whose fault is whose
- **Yours:** merging, the joining files below, disagreements at the borders.
- **A fault inside a part:** at most about 10 lines, in one file, with a test: fix it in its own commit (`join: fix in A: …`) and list it. Anything bigger: write the failing case down, leave it failing, go on with what doesn't need it, and send it back in your report. Never patch around it.
- **The frozen package:** never. Write the case down.

## Build, in this order. Each step is green before the next
1. **C.** Merge. Check: conformance on the SQLite store, 20 seeds.
2. **A**, against C's real endpoint instead of `testServer.mjs`; engine and runner still stand-ins. Check: enrol; one scripted task; code in, commits out; `git_fetch` after main moved to a commit the machine already has; link cut 60 s; daemon killed while running.
3. **B** in place of the stand-ins: real OpenCode 2.0.30 with the scripted model, all on one Freestyle machine. Check: a commit; a subagent that calls a Manta tool; a background command; a file left uncommitted and named; stop; pause; a message mid-turn; the engine killed once: one restart, not two.
4. **D.** Yours: `src/coordinator/machines/plugin.mjs`, `createPlugin({ core, store, gateway, events, config })`, which C's `main.mjs` loads. It maps D's needs: `enrol` → `gateway.mintEnrol`; `lookup(runKey)` → `{ live, git }` from the store; `submitted` → `snapshots.ensure` and `acquire`; `worker` → `machines.onWorker`; a result → `pause(runKey, { keep: workLeftOn(git), git })`. Check: the task of step 3 from `acquire` to pause and removal.
5. **C's process around everything**, with a stand-in for the server of about 100 lines, `scripts/worker/join/server.mjs`: starts it through `link/client.mjs`, sends one task, prints events, acknowledges results, answers a few allowlisted tools (progress, tracker read, price list), pipes `/worker/v1`. Check: the process killed -9 mid-task, then the stand-in restarted mid-task: one result, the machine the same.

## What the parts told each other (check each at the border)
| From | To | Must hold |
|---|---|---|
| B | A | `engine.attach()`, else `start()`, before `recover`. `hello.opencode` comes from `engine.info`; A reads `engine.version` and `engine.records`, which B doesn't have. `HOME` is the worker's own |
| B, A | both | One owner for a dead engine: the runner decides and calls A's `startEngine()` |
| A | B | `createRunner` gets `fetchAttachment({ jobId, attempt, sha256, signal })` → local path, and `sendLog({ jobId, attempt, file, signal })`, which throws when the upload fails. The runner gives `conversationOf(sessionId)` → id or `null` |
| A | B | A failed upload → `delivered: false`; rewritten history throws with code `rewritten` |
| A, C | both | `x-manta-head`; one ref per upload; 204, 409; `x-manta-refs` on `latest`. Log under 20 MiB before gzip |
| A | D | The `git_fetch` copy lies beside the clone, `/home/manta-worker/remote.git`: that folder is writable by the worker's user |
| D | A | Clone `/home/manta-worker/project` (`MANTA_WORKER_CLONE`); enrol file `~/.manta-worker/default/enroll.json` |
| B | D | `recordSetup(path, setup)` after the install in the snapshot. The engine has its own process group; the service has `KillMode=process` |
| D | C | D alone registers the worker (with `jobId`); making an enrol code never resets it |
| D | caller | `acquire` needs `limitMs` and `login: { token }`. Somebody must call `ensure(projectId, { repoDir, ref })`: nobody builds snapshots by itself. `remove` on a kept machine returns a note |
| D | caller | A server copy needs **its own box id**, or its sweep deletes the live box's machines. Use `join-<random>` and the prefix `dev-mantaui-join-` |
| C | caller | `checkProject` before a machine is made. `workdir.localPath` is the repository on the coordinator's side |
| A, B, C, D | tests | All four touch the same lines of `package.json` and `vitest.config.ts`: `src/worker` and `src/coordinator` run under `node --test`, not vitest, and are linted. After merging, compare the number of tests with the sum of the parts: none may drop out |

## The first real test
The task of #424 again: the brief of the trial, unchanged (`git show freestyle-worker-trial-as-in-the:docs/reviews/2026-12-23-freestyle-worker-trial/driver/real-424.md`), **GLM-5.4 through the OpenCode Go key**, 8 vCPU / 16 GiB, time limit 60 min. (A Claude login comes with unit F, where the server supplies it.)
- **Base `398c4ee000`,** the commit before the fix: #424 was merged today as `312e84c637`, so on main there is nothing left to do. The worker's own release is your branch; only the project's clone is at that base.
- **The key:** `~/.manta-secrets/OPENCODE_GO_aPI_KEY`, by reference, only into the edge rule. D's `edge.mjs` knows only Anthropic: add one entry for `opencode.ai`, `POST`, the exact path the engine calls (read it from a scripted request; the trial's check used `/inference/go/openai/v1/chat/completions`). The machine holds `OPENCODE_API_KEY=placeholder…` in the engine's environment. This provider entry is yours, off unless the test asks for it.
- **Where things run:** the coordinator's process and the stand-in run on this box, in a throwaway folder and under their own box id, on a fresh clone of the repository made for this (never the live checkout, never a worktree of it). The machine must reach them: a small relay on a helper machine that this box dials out to. **No account key or provider key on any machine,** and nothing of the live server or its proxy is changed. If two ways of making the relay fail, stop and report.
- First a probe (one line, no tools), then a scripted dry run of the whole path, then the real one. One attempt. Ctrl-C or a crash deletes everything.

**It must show** (each with its evidence):
1. One result, taken once, outcome `done`.
2. The branch is in the box-side clone with its commits, made as the project's own author. Nothing was sent to GitHub.
3. The stored conversation equals the engine's own export, record by record, subagents included.
4. The key is not on the machine: disk, memory, environments, by exact value; a planted control is found.
5. Uncommitted files are named and the machine is kept for them; if there are none, it is paused, then removed. (The trial's tests rewrote `website/og.png`: expect it.)
6. The engine's log arrived. No add-on request was left unanswered: list every refusal with its count (the trial had 107 answered 404).
7. Tokens by kind, reasoning apart; cost; launch to first output; median wait per model step (trial: 10 s); total time (trial: 19 min 46 s).
8. Frames stored per second at the peak, and the longest stall of the coordinator's process.
9. Afterwards: no machine, snapshot or rule under your prefix.

The code it writes is compared with the merged fix in one paragraph; it is not merged.

**Out of bounds:** `src/server`, the job engine, any screen, turning anything on, units E, F, G.

**Accept**
- Steps 1 to 5 each with their check's result line; the real test's nine points.
- `npm test`, typecheck, lint and the duplication gate once at the end; conformance with 200 seeds on SQLite; all planted defects.
- With no worker setting, a start of the server makes no process, port or file.
- Independent case: a second project with pnpm, one scripted task, from snapshot to result.

**Report:** branch and commit; the checks; a table of faults found: which part, the failing case, fixed here (commit) or sent back; what in the contract didn't fit; the nine points. **On return: send the branch to @tech-lead for owner review.** Then E and F start.
