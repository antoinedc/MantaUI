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

**Last round (23 Dec):**
8. `fetchCopy`: move the copy's branches by `parseRefs(res.headers.get(REFS_HEADER))`, on 200 and on 204, after the bundle is in. No usable header = an error, not an old copy. A branch whose commit is still missing: an error too.
9. A request without a session id: a `GET` goes under the task's root conversation (the machine has one task; its `params.convId`), so the price list works again. Anything else: 409, as now. The server's allowlist still judges the `GET`: `resource_snapshot` stays refused with C's sentence (use `free -h`, `df -h`).
10. One owner for a dead engine: the runner notices and decides (B). A drops its own poll-and-restart and injects `startEngine()` (start, save `engine.json`, subscribe the events again), which the runner calls instead of `engine.start()`.

## B: engine and runner
1. `job.usage`: `tokens.reasoning` is required; send `output` without it. Remove the line that adds them.
2. Subagents: `core.child(...)`, then parts, status and questions under the returned id, each with its own floor. Today a subagent's question goes out under the parent and its records not at all. Export `conversationOf(sessionId)`: it announces the session if needed. **B is who registers a subagent's session; A only asks.**
3. `finish`: `git.uncommitted`, also in the "delivery failed" result; `{ count: 0, paths: [] }` only where no folder was made. Then the log, then `finished`.
4. `pauseAtBoundary`: turn over → `core.job(key, "outcome", …)` with its real outcome; time limit → `core.job(key, "limit", { which: "ceiling" })`. Today both say `boundary`.
5. `emit`, `child` and `job` can reject with `BadInput`: log, skip that frame, go on (otherwise a flush repeats it for ever). `conv.part.sessionId` must be the offered session's id: a part of any other session is skipped by the server.
6. `prompt` actions, and `session.prompt` at launch, can carry `attachments`.

**Last round:**
7. Call the injected `startEngine()` when the engine is gone (see A 10).
8. `runner.test.mjs` is a vitest file, but the join runs `src/worker/*.test.mjs` with `node --test` and leaves them out of vitest (A's lines). Convert it, or it would silently stop running.
9. `chunkPart` leaves a part that nests over 98 levels whole, and `emit` refuses it with `BadInput`: covered by point 5.
10. Decided: the token limit counts new input, output, reasoning and cache writes, **not cache reads** (the first real task read 5.8 million tokens from the cache). The box's own count is not touched.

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

**Last round:**
10. `HTTP.latest`: on every 200 and 204 send `[REFS_HEADER]: formatRefs([{ sha, ref }])` for the default branch and the run's branch (if it exists). `bundles.latest` already has both tips; it must hand them out also when nothing is missing.
11. `frameGuard`: drop what `decode` now does itself (depth, unsafe numbers in the fields it knows, `seq: 0`, odd type names). Keep the id checks, the ask size and the hello list sizes. `MAX_DEPTH` comes from the package. Run the SQLite store against the new poison scenarios.

## D: machines
1. `core.addWorker({ …, jobId })`: required for `freestyle-task` (throws without).
2. `discard`: `core.worker(id, "revoke")` before the delete, `"gone"` after it.
3. `pause(runKey, { keep: workLeftOn(result.git) })` instead of `delivered`; the sweep's `lookup` returns the result's `git`. The note names the files. A synthetic result has `git: null`: kept.
4. `onWorker("unreachable", id)`: ask Freestyle now, then every 30 s while silent; not there → `"gone"`.
5. Nothing to change: the clone's folder, the git identity as a fallback, `KillMode=process` are right and now agreed. New test: the engine outlives `systemctl restart manta-worker` and the daemon attaches to it.
6. `"gone"` now ends in link state `revoked` (was `lost`).

**Last round:**
7. After the recipe's install command, the snapshot calls `recordSetup(path, setup)` from `src/worker/runner.mjs` as the worker's user, or every task installs again.
8. Accepted for M1: with the server down when a task ends with unsaved work, its machine goes 30 h after it was made. Longer lives for every machine cost more than this case is worth.

## E, F, G (not started; briefs updated)
- **E:** its answers run in the coordinator's process behind `/engine/*`; the server's seam only picks the address by session id. Large files → `attachments`. Subagents from the conversation rows. One session id on every machine; order from the store.
- **F:** starts and stops the process, pipes `/worker/v1` to it, imports only `link/client.mjs`. Starts the next round when a message waits. Wires `pick`, `onWorker`, tick, restore, pause and removal. `BadInput` → the box. `workdir.author`. One line about uncommitted files.
- **G:** adapter operations for `edges.test.mjs` (adapter README); the process killed on its own as a fault; time to first output per step.

## Join
`M1-J-join.md`.
