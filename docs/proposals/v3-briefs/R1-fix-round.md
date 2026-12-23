# Fix round on the frozen contract (23 Dec 2026): what each unit adapts

Rebase on `v3/r1-freeze`. Rules: `src/shared/workerProtocol/README.md` D15 to D18. Everything below is needed; nothing else changed for you.

## A: link, git, agent tools
1. `loopback` / `index.mjs`: drop "the only conversation" as a fallback. With subagents there are several, so today's code would answer 409. Look the session up in the core's checkpoints (a child has its own `open.sessionId`); if it isn't there yet, `await runner.conversationOf(sessionId)` (B), which announces it.
2. `fetchCopy`: the run of a conversation is that of its root, `convId.split("/")[0]`. Use `HTTP.latest`, not `HTTP.base`.
3. A new `callId` per request: already so. An answer's `body` may be `null`. `core.toolCall` can answer `denied`, `too_large` and `failed` with a `message`: show it.
4. New: `fetchAttachment` and `sendLog`, injected into the runner.
5. Clone: `env.MANTA_WORKER_CLONE ?? ~/manta-work/repo`. Set `workdir.author` in the clone. `HEAD_HEADER` now comes from the package.
6. `LOCAL` in `loopback.mjs`: add `/api/accounts/resolve` (GET), `/limit` and `/refresh` (POST) → `{ seatId: null, live: true }`.
7. `testServer.mjs`: `const conn = core.connected(id)`, then `core.onFrame(conn, frame)`, `core.disconnected(conn)`, `core.bad(conn, why)`. Frames `decode` calls unknown go to `core.onFrame` too.

## B: engine and runner
1. `job.usage`: `tokens.reasoning` is required; send `output` without it. Remove the line that adds them.
2. Subagents: `core.child(...)`, then parts, status and questions under the returned id, each with its own floor. Today a subagent's question goes out under the parent and its records not at all. Export `conversationOf(sessionId)`: it announces the session if needed. **B is who registers a subagent's session; A only asks.**
3. `finish`: `git.uncommitted`, also in the "delivery failed" result; `{ count: 0, paths: [] }` only where no folder was made. Then the log, then `finished`.
4. `pauseAtBoundary`: turn over → `core.job(key, "outcome", …)` with its real outcome; time limit → `core.job(key, "limit", { which: "ceiling" })`. Today both say `boundary`.
5. `emit`, `child` and `job` can reject with `BadInput`: log, skip that frame, go on (otherwise a flush repeats it for ever). `conv.part.sessionId` must be the offered session's id: a part of any other session is skipped by the server.
6. `prompt` actions, and `session.prompt` at launch, can carry `attachments`.

## C: store, endpoint, tools
1. Gateway: keep the object `core.connected(workerId)` returns on the link; `core.onFrame(conn, frame)`, `core.disconnected(conn)`.
2. `frameGuard`: an unknown type is no longer ignored: hand its frame to `core.onFrame` (it counts the `seq`). Every refusal → `core.bad(conn, why)` instead of `disconnected` + `close`; the core closes or revokes. `MAX_CHUNKS` comes from the package.
3. SQLite `putPart`: `writer.era` on part and message; the rules at the top of `memStore.mjs`; chunks keyed by worker too; **remove the catch around `joinChunks`**: `BadPart` must reach the core. Order by era, message, ordinal. View `session_message`: `seq` must rise across eras. Edit migration 1; nothing is released.
4. `conv` rows have `parent` (a conversation id) and `title`; worker rows have `jobId`. The view's `parent_id` is the parent's *session* id.
5. New routes: `HTTP.latest`, `HTTP.attachment`, `HTTP.log`. New: the quotas per attempt, in the store.
6. `core.onFrames(conn, frames)` for what a link has queued. Keep refusing frames with a stray `re`; the core now does too. `HEAD_HEADER` from the package.
7. `mintEnrol` never calls `addWorker` (already so); the test rig should pass `jobId`. Drop `/api/accounts/resolve` from the allowlist: the machine answers it.
8. The process and its link: brief C, point 7. Second round, after the points above.
9. `storeContract.mjs`: add the cases of `memStore.test.mjs`. `core.submit` throws `BadInput`; `core.offer` answers true or false.

## D: machines
1. `core.addWorker({ …, jobId })`: required for `freestyle-task` (throws without).
2. `discard`: `core.worker(id, "revoke")` before the delete, `"gone"` after it.
3. `pause(runKey, { keep: workLeftOn(result.git) })` instead of `delivered`; the sweep's `lookup` returns the result's `git`. The note names the files. A synthetic result has `git: null`: kept.
4. `onWorker("unreachable", id)`: ask Freestyle now, then every 30 s while silent; not there → `"gone"`.
5. Nothing to change: the clone's folder, the git identity as a fallback, `KillMode=process` are right and now agreed. New test: the engine outlives `systemctl restart manta-worker` and the daemon attaches to it.
6. `"gone"` now ends in link state `revoked` (was `lost`).

## E, F, G (not started; briefs updated)
- **E:** its answers run in the coordinator's process behind `/engine/*`; the server's seam only picks the address by session id. Large files → `attachments`. Subagents from the conversation rows. One session id on every machine; order from the store.
- **F:** starts and stops the process, pipes `/worker/v1` to it, imports only `link/client.mjs`. Starts the next round when a message waits. Wires `pick`, `onWorker`, tick, restore, pause and removal. `BadInput` → the box. `workdir.author`. One line about uncommitted files.
- **G:** adapter operations for `edges.test.mjs` (adapter README); the process killed on its own as a fault; time to first output per step.

## Join: one integration step before E, F and G
**Who:** one @dev who built none of A to D. **Branch:** `v3/m1-join`, from `v3/r1-freeze`. Each unit first does its list above on its own branch, rebased on `v3/r1-freeze`; the joiner merges, never fixes a unit's inside: that goes back to the unit.
1. **C** (store and endpoint, points 1 to 7): everything else talks to it. Check: the conformance suite on SQLite.
2. **A** against C's real endpoint instead of its test server. Check: enrol, scripted task, bundle there and back, link cut, daemon killed.
3. **B** in place of A's stand-in engine. Check: real OpenCode with the scripted model, on one Freestyle machine without D: a commit, a subagent, a background command, a file left uncommitted.
4. **D**: the same from `acquire` to delete, on a snapshot made from this branch.
5. **C's process** (point 8) around it all, with a 100-line stand-in for the server that sends one task and prints events. Check: process killed mid-task.

**First real test:** tracker item #424 again (the trial did it with GLM-5.4 in 19 min 46 s and its code passed review, so there is something to compare with), now with a Claude model through the edge, on this box's repository, 8 vCPU / 16 GiB. It must show: one result; the branch on the box, not on GitHub; the transcript equal to the engine's export, part by part; no stored login on the machine (exact-value search); uncommitted files named; the machine paused, then deleted. Needs a Claude sign-in the lead may use. Then owner review by @tech-lead, then E and F.
