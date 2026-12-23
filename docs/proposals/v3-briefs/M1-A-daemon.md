# M1-A: the worker daemon's link, git and agent tools
Common rules: `_common.md`. Branch `v3/m1-a-daemon`. Runs beside B, C, D.

**Goal.** `manta worker run` on a machine: enrols, keeps a link to the server, brings the code in, sends the commits out, and lets the agent's Manta tools work with no box token on the machine.

**Build**
1. `src/worker/index.mjs`: `main(["run"|"status"])`, called by `src/cli/manta.mjs`. Profile folder `~/.manta-worker/<profile>/`, 0700. `status` prints states and ages, never a credential.
2. Enrolment: wait for `enroll.json` `{ url, code, kind, vmId, workerId }`, POST it to `HTTP.enroll`, store the credential 0600, delete the file. A refused code is deleted and waited for again.
3. `link.mjs`: one WebSocket out, `Authorization: Worker <credential>`, `perMessageDeflate: false`. `createWorkerCore` does everything else. Heartbeat 15 s, dead after 45 s, reconnect 1 → 30 s with jitter; dial at once when the clock jumped (a paused machine woke). `refuse` or 401: stop dialling, wait for a new `enroll.json`. Salt `createUlid` with the credential's hash.
4. **Start order:** enrol → journal → B's engine → `core.recover({ engine })` → connect. B is injected: `createEngine(opts)`, `createRunner({ core, engine, git, dir })`.
5. `git.mjs`: `checkout({ jobId, attempt, workdir }) → { path, baseSha }` and `deliver({ jobId, attempt, path, branch, baseSha }) → { headSha, commits, delivered }`. Source `bundle`: ask `HTTP.base` with the commits the clone has, fetch from the bundle, check out the branch at `baseSha`. `deliver`: bundle `baseSha..HEAD`, PUT, with the head as header; nothing new = no upload. Remotes on the machine have no address that works. The clone is the snapshot's: `MANTA_WORKER_CLONE`, set by D to `/home/manta-worker/project`; `~/manta-work/repo` only where it isn't set. `workdir.author` → the clone's own `user.name` and `user.email`.
6. `loopback.mjs`: the add-ons' server address on `127.0.0.1`. Each request becomes `core.toolCall` with the calling session's conversation. Before sending, B's `runner.flush(convId)` has put the running tool call in the journal, because the server checks the call against it. The Claude sign-in add-on's questions are answered here, never sent: `/api/accounts/resolve`, `/limit` and `/refresh` → `{ "seatId": null, "live": true }` (it then uses the placeholder login, which the edge replaces). `/api/agent/fetch` is answered here: get `HTTP.latest` (the default branch as the forge has it now, and this run's branch), import it into a local bare copy, return that path. A subagent's session is a conversation of its own: find it by its session id; never fall back to "the only conversation".
7. `pack.mjs`: files of `params.pack` by hash into the agent's home; paths outside the allowlist (`.config/opencode`, `.agents`, `.manta/agents`) are refused; `..` and links too.
8. `attachments.mjs`: `fetchAttachment({ jobId, attempt, sha256 }) → path`, checked by hash, and `sendLog({ jobId, attempt, file })` (gzip, `HTTP.log`, 20 MiB, newest part kept). Both injected into B's runner.

**Out of bounds:** the engine's API, deciding when a task is over, `exec` and terminals (M3), the server side.

**Accept**
- With a fake server built on `createCoordinatorCore` + `memStore`: enrol, one scripted task with a fake engine, result; the same with the link cut for 60 s, and with the daemon killed at each step (engine kept).
- A code works once. A revoked credential stops the daemon's dialling within one attempt.
- `checkout`: the base commit missing, already there, behind by 200 commits; `deliver` twice; a rewritten branch is reported, not forced.
- A tool call during a 20 s link cut is answered after it and ran once.
- Independent case: a repository with submodules and one with LFS pointers check out without any network login.
- Marker search: the credential is only in its file.
