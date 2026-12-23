# Fix round on the frozen contract (23 Dec 2026): what each unit adapts

Rebase on `v3/r1-freeze`. Rules: `src/shared/workerProtocol/README.md` D15 to D18. Everything below is needed; nothing else changed for you.

## A: link, git, agent tools
1. `loopback` / `index.mjs`: drop "the only conversation" as a fallback. With subagents there are several, so today's code would answer 409. Look the session up in the core's checkpoints (a child has its own `open.sessionId`); if it isn't there yet, `await runner.conversationOf(sessionId)` (B), which announces it.
2. `fetchCopy`: the run of a conversation is that of its root, `convId.split("/")[0]`. Use `HTTP.latest`, not `HTTP.base`.
3. A new `callId` per request: already so. An answer's `body` may be `null`. `core.toolCall` can answer `denied`, `too_large` and `failed` with a `message`: show it.
4. New: `fetchAttachment` and `sendLog`, injected into the runner.
5. `testServer.mjs`: `const conn = core.connected(id)`, then `core.onFrame(conn, frame)`, `core.disconnected(conn)`, `core.bad(conn, why)`. Frames `decode` calls unknown go to `core.onFrame` too.

## B: engine and runner
1. `job.usage`: `tokens.reasoning` is required; send `output` without it. Remove the line that adds them.
2. Subagents: `core.child(...)`, then parts, status and questions under the returned id, each with its own floor. Today a subagent's question goes out under the parent and its records not at all. Export `conversationOf(sessionId)`.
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
6. `storeContract.mjs`: add the cases of `memStore.test.mjs`. `core.submit` throws `BadInput`; `core.offer` answers true or false.

## D: machines
1. `core.addWorker({ …, jobId })`: required for `freestyle-task` (throws without).
2. `discard`: `core.worker(id, "revoke")` before the delete, `"gone"` after it.
3. `pause(runKey, { keep: workLeftOn(result.git) })` instead of `delivered`; the sweep's `lookup` returns the result's `git`. The note names the files. A synthetic result has `git: null`: kept.
4. `onWorker("unreachable", id)`: ask Freestyle now, then every 30 s while silent; not there → `"gone"`.
5. `"gone"` now ends in link state `revoked` (was `lost`).

## E, F, G (not started)
Their briefs are updated: E attachments, subagents, one session id; F the next round, all wiring, `BadInput`; G the new scenarios' operations.
