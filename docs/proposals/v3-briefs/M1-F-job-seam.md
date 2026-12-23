# M1-F: placement and the job engine
Common rules: `_common.md`. Branch `v3/m1-f-job-seam`. Start when #2158 and #2159 are merged and C, D and E are signed off. The only unit that touches `src/server/delegate.mjs` and `src/server/index.mjs`.

**Goal.** A handed-off task may run on a machine. Everything about it (record, card, stop, messages, result, item, request, follow-up) is today's code.

**Build**
1. The setting: `statePath("workers.json")`, read when it changes, never written by the server:
   `{ "enabled": false, "projects": { "<slug>": { "setup": "npm ci", "cpu": 4, "memoryGiB": 8 } }, "agents": ["dev"], "maxMachines": 3, "dailyUsd": 30, "keyFile": "…" }`. Missing, unreadable or `enabled: false` = off. Turning it off: new tasks run on the box at once; running ones finish. `"stopRunning": true` also stops them, commits delivered.
2. `src/coordinator/runs/placement.mjs`: pure `placeRun(job, facts) → { on: "box" } | { on: "machine" } , why`. Machine only if all hold: on; project and agent listed; own worktree; Claude model; not a routine, tracker handler, Architect, or continuation of a task that ran on the box; snapshot ready; under the machine and daily limits; the base commit exists here. `why` is logged, not shown.
3. `src/coordinator/runs/remoteJobs.mjs`: acquire → `core.submit` → offer; results → the engine's existing terminal step; progress and usage → today's stores.
4. In `delegate.mjs`, at four points only: (a) launch: after the record exists, before the worktree; no machine in 20 s or a refusal → today's path, same record. After an offer was accepted there is **no** fallback. (b) end: a remote job is ended by its result, never judged by settle, stall or lost-run checks. (c) cap: remote jobs don't count in the ten. (d) a follow-up round goes back to its paused machine; if that is gone, a new one from the delivered commits, told in one sentence that its earlier conversation isn't loaded.
5. Endings: `engine-lost` and `machine-lost` enter the existing "resume once" path; `prepare-failed` on a first attempt runs once on the box instead; the rest map to today's end reasons.
6. **Next round.** After a result was handed on, and when a message comes for a remote task that has ended: `core.waitingMessages(convId)` not empty (the link's "message waiting") → one follow-up round through the engine's existing path. Two triggers at once make one round. The round keeps the task's `jobId`, conversation and **session id**; attempt + 1.
7. **Wiring, in the process's `runs/remoteJobs.mjs`; the server's half only sends and hears:** `host.pick(workerId)` → the queued run whose `jobId` the machine was made for; `machines.acquire` calls `addWorker`; `host.onWorker` → `machines.onWorker`; `core.tick()` every second; `core.restore()` once at start, before the endpoint opens; a result → `machines.pause`; a delete → revoke first (D does it). `BadInput` from `core.submit` → the machine is removed and the task runs on the box. `workdir.author` = the project's git name and email on the box.
8. A result with `git.uncommitted.count > 0`: one line for the lead, with the files and until when the machine is kept.
9. **`index.mjs`: start C's process, don't build it here.** Only when on: spawn `src/coordinator/main.mjs`, connect `link/client.mjs`, respawn with back-off, stop in the existing drain. `/worker/v1` (requests and upgrades) is piped to it as bytes, exempt from the box token, with the caller's address appended to `x-forwarded-for`. No frame is parsed and no store opened in the server.

**Out of bounds:** changing any rule for local jobs; new job states; anything the user sees.

**Accept**
- Off: the job engine's whole test suite passes unedited, and a start with no file creates none.
- On, with a fake machine: each row of `placeRun`; launch, stop, pause, message, question, result, follow-up, failure; the job record's fields equal a local job's except worktree and place.
- The server is killed at each of: record written, machine made, submitted, accepted, running, result stored, result handed on. One result, no second start, no machine left.
- Setting turned off while 3 run: all three end with their results.
- Independent case: a reviewer task (reads only, no commits) ends right.
