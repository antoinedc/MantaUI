# M1-E: a remote conversation behaves like a local one
Common rules: `_common.md`. Branch `v3/m1-e-session-host`. Needs only the store contract (`memStore`). The only unit that touches `src/server/opencode.mjs`.

**Goal.** Every reader and writer in the server goes through one HTTP client to the engine, by session id. For a session on a machine, that client is answered from the coordinator. Nothing above it changes.

**Build**
1. `src/coordinator/sessions/remoteHost.mjs`: `createRemoteHost({ store, core }) → { owns(sessionId), respond(method, url, body, signal) → Response, mergeActive(ids), onEvent(fn) }`.
   - Reads, in the engine's own shapes from `joinRecords`: the session, its messages (pages, order, cursor, type), one message, inbox, children, questions and permissions, running commands.
   - (All of this runs in the coordinator's process, behind `/engine/*` of its link; the server only picks the address.)
   - Writes: prompt → `core.conv(id, "prompt")` with the caller's message id, answered once stored. Files and pictures: over 256 KiB together they become `attachments` (bytes by hash into the store's blobs first); `BadInput` → 413 or 400 with a plain sentence; interrupt → stop the turn; answers. A synthetic note → a prompt. Delete → only marks it closed. Move, fork, compact, revert, a message to a subagent → 409 with a plain sentence.
   - `owns(sessionId)` and children: from the conversations' rows (`parent`, `title`). A task keeps one session id on every machine; order comes from the store (era first), never from `messageSeq` alone.
   - The machine is out of reach: reads work; writes are accepted and wait; "is it running" answers the last known state.
2. In `opencode.mjs`, **one seam** in `sendToOpencode`: `if (remote?.owns(id)) return remote.fetch(…)`, the link's client with the same request; `owns` reads a set in memory that the event stream keeps current,, before the pool and its queue. `setSessionHost(host)`. The list of active sessions and the list of running commands merge both sides. No other function changes.
3. Events: `conv.event` and `conv.status` go into the same handler as the engine's stream. All running remote tasks are watched in M1. After a reconnect: the same resync the server does when the engine's stream reconnects, for these sessions only.

**Out of bounds:** job engine, readers that open the engine's database directly (M2-H), any renderer or iOS file.

**Accept**
- **Parity test:** the same scripted task recorded once from a real local OpenCode and once through the host: `listMessages`, `view`, `slim`, `getMessage`, `listRawTimeline`, `readSession`, `readLastTurnEnd`, `listInbox` give equal answers apart from ids and times. Include a subagent, a long output, an image, a question, a failed turn.
- The stream interpreter's frames for that task are equal in order and content.
- Without a host the request path is unchanged: existing tests pass unedited; a call-count test shows no extra work per request.
- Link down for 60 s mid-turn, then back: no duplicate, no missing part, the turn isn't reported stopped.
- Independent case: a routine or tracker reader that polls 200 sessions sends none of the remote ones to the engine.
