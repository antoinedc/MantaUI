# M1-D: Freestyle machines
Common rules: `_common.md`. Branch `v3/m1-d-machines`. Runs beside A, B, C. New dependency allowed: `freestyle@0.2.26`, exact version.

**Goal.** Give a task a machine in seconds, with the model login added outside it, and never leave one behind or overspend.

**Build** in `src/coordinator/machines/`
1. `client.mjs`: the SDK behind a small interface, so tests use a fake. The API key is read from the file named in the setting, at call time, never kept in a log or error.
2. `machines.mjs`: `acquire({ runKey, projectId, login }) → { workerId, vmId }`, `pause`, `resume`, `remove`, `isGone`, `sweep`.
   - Slug `manta-task-<short id>`, metadata `{ owner: "manta", box, run }`. **List and delete only objects with both that slug and this box's id.**
   - Time limits on the machine itself as a backstop: `ttlSeconds` = 30 h; `maxRunSeconds` = the task's limit + 15 min.
   - The enrol code goes in through standard input of a command, never its arguments.
   - `acquire` within 20 s or it fails and removes what it made. 
   - After a result: pause; delete after 24 h, or at once when the branch is merged or dropped. If `workLeftOn(result.git)` (commits not delivered, uncommitted files, or nobody could look): keep it paused 7 days, and the result says so and names the files. Dropping the task doesn't delete such a machine early.
   - Before every delete: `core.worker(id, "revoke")`. `addWorker` gets the run's `jobId`; only D calls it, making an enrol code never does.
   - Runs inside the coordinator's process (C, 7). The seat's token comes with the call and is kept in memory only.
   - `sweep` every 10 min: no live run and not kept → deleted; a run whose machine is gone → `core.worker(id, "gone")`. **Not only then:** `onWorker("unreachable", id)` (45 s of silence) asks Freestyle at once about that machine, and again every 30 s while it stays silent.
3. `edge.mjs`: one rule per machine and model host: `api.anthropic.com`, match `POST /v1/messages`, header from the task's seat. Rotate by replacing the rule in place when the seat's token is refreshed or the seat changes. Read rules back and compare names, not values.
4. `snapshot.mjs` + `scripts/worker/snapshot/`: per project: release, pinned Node and OpenCode, clone from a bundle, install command, worker service (its own user, no sudo). **No credential, and the engine isn't running in it.** Rebuilt when the lock file, the release or the recipe changes; one per project, the old one deleted after the new one started a machine. The install command and size come from the project's recipe in `workers.json`.
5. `spend.mjs`: machine-hours × size × price (table with the date read: $0.04032 per vCPU-hour, $0.0129 per GiB-hour, 23 Dec 2026) kept per day; over the daily limit `acquire` refuses.

**First step:** read the account's plan and limits (running and saved VMs, snapshots, size). The account is shared with ronda's production: leave 10 running VMs free. Put the numbers in the report.

**Accept**
- On real Freestyle: 20 starts, p50 and p95 from `acquire` to the daemon's hello (trial: 1.5 s and 2.2 s); all removed after; the account's other objects listed before and after are identical.
- A machine asked for a path other than `/v1/messages` gets no login (stand-in service).
- **Secret search** on a machine after a task, on a fresh one and on the snapshot: raw disk, process memory, environment. Exact planted values, not token-shaped patterns (the trial's pattern search drowned in library symbol names). A planted control must be found.
- Create fails, times out, answers twice; the server dies between create and record: the sweep ends clean.
- Two clones: different engine passwords, session ids and frame ids.
- Independent case: a second project with another package manager gets a snapshot from its recipe.
