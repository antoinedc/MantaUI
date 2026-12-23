# M1-C: the coordinator's store and the worker endpoint
Common rules: `_common.md`. Branch `v3/m1-c-store-gateway`. Runs beside A, B, D.

**Goal.** The server side of a worker link, on a store that later holds every conversation.

**Build**
1. `src/coordinator/store/`: `createSqliteStore(path)` with `node:sqlite`, WAL, `synchronous=FULL` for the write connection, file 0600 under `statePath("coordinator.sqlite")`. It implements every method of `memStore.mjs`. Migrations by number; a row carries its writer (worker, seq, records format). `parts` is keyed (conversation, part); chunks aside until complete.
   - Two views, `session_v2` and `session_message`, in the engine's own columns, so M2's readers can run the box's existing queries on it.
   - `storeContract.mjs`: one test body run against `memStore` and SQLite.
2. `src/coordinator/workers/gateway.mjs`: `createWorkerGateway({ core, store, host }) → { handleUpgrade(req, socket, head), handleHttp(req, res, path), mintEnrol({ workerId }) }`. Both handlers return false for paths that aren't theirs. Credentials: 32 random bytes, only the hash stored. Enrol codes: single use, 10 min. 1 MiB frames; at most 5 failed attempts a minute per address.
3. `bundles.mjs`: `HTTP.base` and `HTTP.work`. The credential must hold that run now. Work bundles: verify, import into a quarantine ref, check that the head descends from the run's base (and from what was delivered before), then move **only** `refs/heads/<run's branch>`, by compare-and-set. 200 MiB cap. Never the default branch, never a branch checked out in a worktree on the box. All git through the server's hardened runner, off the main thread.
   - `HTTP.latest`: the server's own `git_fetch` brings the default branch from the forge with the owner's login; the bundle holds it and the run's branch. At most one forge fetch a minute per project, shared.
   - `HTTP.attachment`: only a hash that `core.attachments(runKey)` lists. `HTTP.log`: 20 MiB, once per attempt, 0600 under the state folder, deleted after 30 days; its path is on the run row for M2.
4. `packs.mjs`: builds `params.pack` from the agent's folder, brief, skills and global instructions. Allowlist of folders; the server's secret scanner runs over each file; a hit leaves the file out and logs its name.
5. `tools.mjs`: `callTool({ runKey, convId, method, path, payload })`. Allowlist per route, deny by default. The session, project and job in the payload are **overwritten** from the run, never believed. M1 list: progress, request context/report, tracker (as today's task rights), knowledge read, research, deliver (text, report, link), git publish/fetch/merge, optimizer and briefing reads, seat *names*. Refused with a plain sentence: secrets, files, media, pages, delegate, routines, box control. A refusal is an answer, not an error.
6. Quotas per attempt, kept in the store so a restart doesn't reset them: 5,000 tool calls, 1 GiB of frames and uploads, 64 questions, 200 subagents. Over the call cap: a sentence. Over the others: revoked. (First real task: 107 add-on requests in 20 min.)

7. **Its own process, `src/coordinator/main.mjs`** (lead's decision, 23 Dec: a stored frame blocks a thread 13–18 ms, up to 1.4 s). It holds the core, store, endpoint, bundles, packs, D's machines and E's session answers. The server starts it as a child only when workers are on, and again with back-off when it dies; it ends with the server. A restart of either loses nothing (I6).
   - **Link, loopback HTTP on a random port,** nothing else shared. A fresh random secret per start goes in on standard input; the port comes back on standard output. The process never reads Manta's files or credentials.
   - Server → process (`src/coordinator/link/serve.mjs`): `POST /runs` (params, login, limits; answers accepted or refused with why), `POST /runs/:key/{stop,pause,limits}`, `POST /settings`, `POST /login` (a refreshed seat token), `/engine/*` (E), `/worker/v1/*` (the outside endpoint, piped through unread).
   - Process → server: one event stream the server opens, `GET /events?after=<n>`: result, run state, progress, usage, conversation event, question, message waiting. Results and usage come again until `POST /events/ack`; the rest is live only. Tool calls the allowlist lets through go to the server's own loopback API, with a token that server mints at start for exactly those routes.
   - `src/coordinator/link/client.mjs`: the server's half, the only file F and E import from here.
8. Endpoint: hand all queued frames of a link (at most 64 or 256 KiB) to `core.onFrames` in one turn.

**Out of bounds:** wiring in `index.mjs` (unit F), Freestyle, the chat screens.

**Accept**
- With 3 links each streaming 20 parts a second for a minute: the server's own main thread gets no stall over 20 ms from it; frames stored per second before and after batching are in the report.
- Process killed -9 during a run, and the server restarted during a run: one result, nothing lost; without the secret every link route answers 401; off = no process, no port, no file.
- Store contract green on both; 100,000 parts: reading one page of a conversation < 50 ms; no full scan on a request path (query plans asserted); kill -9 during writes, then `restore()` loses no acknowledged frame.
- The conformance suite passes with this store in place of `memStore`.
- A second run's credential: 403 on bundles, packs, tools and frames, and it is revoked.
- Bundles: not a descendant, another branch, a ref named `main`, a truncated upload, two at once. The box's checkout and other branches are byte-identical after.
- Payloads naming another session, project or job change nothing outside the run.
- Independent case: a run in a project whose folder isn't a git repository is refused before any machine exists.
