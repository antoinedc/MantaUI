# U1 — Worker protocol package (Wave 0)

Branch: `v3/u1-protocol` from `origin/main`. Estimate: 3 agent-days. Depends on: nothing. Runs in parallel with U2, U15, U13.

## Goal

Manta is splitting into an app, a **coordinator** (today's server, minus every tmux/git/shell spawn) and a **worker daemon** that runs opencode, worktrees, commands and terminals. They talk over one WebSocket protocol. This unit builds the **protocol package both sides import**: frame validation, the pure state machines, the worker's durable journal, the coordinator's ack tracking and version rules. It is the contract every later unit builds against and must not change, so precision matters more than speed. No networking, no server wiring, no daemon.

The normative spec is Appendix A (frames, envelope, journal, versioning, offer `params`) and Appendix B (state machines, invariants I1–I10) of the proposal: `git show fad4f636:docs/proposals/2026-12-14-manta-coordinator-workers-v3.md`. Where this brief and the appendices disagree, the appendices win; report the disagreement.

## Files to create (you own only these)

`src/shared/workerProtocol/` (ES modules `.mjs`, JSDoc types, no I/O except through injected interfaces):

| File | Exports |
|---|---|
| `constants.mjs` | `PROTOCOL = 1`, `SUBPROTOCOL = "manta-worker.1"`, `MAX_FRAME_BYTES = 1048576`, `TIMERS = { heartbeatMs:15000, deadAfterMs:45000, idleAfterMs:600000, offerTimeoutMs:30000, startAfterWelcomeMs:120000, rpcTimeoutMs:30000 }`, `JOURNAL_CAP_BYTES = 67108864`, close codes `CLOSE = { badFrame:4400, refused:4401, version:4426 }` |
| `frames.mjs` | `FRAME_TYPES`: a table of every type in Appendix A → `{ dir: "W2C"\|"C2W"\|"both", durable: boolean, rpc: boolean, ephemeral: boolean, required: string[], optional: string[] }`. `encode(frame) → string` (throws `FrameTooLarge` over 1 MiB). `decode(text) → { ok:true, frame } \| { ok:true, unknown:true, type } \| { ok:false, close:4400, error }`. `validate(frame)` with the same result shape. Unknown `type` → `unknown:true` (caller ignores, logs once); unknown body fields are kept and ignored; a missing required field → `ok:false`. All `kind` values in Appendix A are valid here (`local`, `byo`, `freestyle-home`, `freestyle-task`) and both `credMode` values; refusing unsupported ones is the gateway's job, not yours. |
| `ids.mjs` | `ulid({ now, random })` with injectable clock and randomness; monotonic within the same millisecond. |
| `runReducer.mjs` | Coordinator run machine (Appendix B, "Coordinator run", including `waking`): `initialRun({ jobId, attempt })`, `reduceRun(state, event) → { state, effects }`. |
| `workerJobReducer.mjs` | Worker-side job machine (Appendix B, "Worker job"). |
| `workerLinkReducer.mjs` | Coordinator view of a worker (Appendix B, "Worker"). |
| `conversationReducer.mjs` | Conversation machine (Appendix B, "Conversation") plus prompt delivery bookkeeping for I8 (a prompt is pending until the worker reports its message, re-sent after every `welcome`). |
| `journal.mjs` | `createJournal({ fs, dir, capBytes })` → `{ load(), append(dframe) → seq, pending(), trim(ack), sizeBytes(), compact() }`. `append` assigns `seq` (+1, persisted, never reused) and resolves only after the injected `fs.fsync`. Compaction per Appendix A: drop superseded `job.progress` and non-final `conv.part` revisions first; never drop `accept`, `job.state`, `job.usage`, `job.result`, final `conv.part`, `conv.ask`. |
| `ackTracker.mjs` | Coordinator side: `createAckTracker(lastApplied = 0)` → `{ offer(seq) → "apply"\|"duplicate"\|"gap", ack() }` (highest contiguous seq applied). |
| `version.mjs` | `checkHello(hello, { accept:{min,max}, protocol }) → { ok:true } \| { ok:false, reason:"version", close:4426 }`; semver compare for the build range. |
| `fs.mjs` | The injected fs interface (`open`, `append`, `fsync`, `readdir`, `readFile`, `unlink`, `rename`, `stat`) with two implementations: `nodeFs()` (real, `node:fs/promises`) and `memFs({ crashAfterWrites? })` for tests (can simulate a crash between write and fsync). |
| `index.mjs` | Re-exports everything above. This file's export list is the frozen API. |

**Reducer contract (all four reducers):** pure functions, no clock, no randomness. `event` is one of `{ kind:"frame", frame }`, `{ kind:"timer", name }`, `{ kind:"cmd", name, ...args }` (e.g. `cmd:"stop"`, `cmd:"pause"`, `cmd:"workerGone"`), `{ kind:"tick", now }`. `effects` is an ordered array of `{ send: frame }`, `{ setTimer: { name, ms } }`, `{ clearTimer: name }`, `{ deliverResult: {...} }` (exactly once per attempt), `{ bookUsage: {...} }` (once per `usageSeq`), `{ storeLate: {...} }`, `{ log: { level, msg } }`. Every frame a reducer emits must pass `validate`.

Tests: `src/shared/workerProtocol/*.test.mjs` (node:test, run with `node --import ./scripts/testSandbox.mjs --test`), golden fixtures in `src/shared/workerProtocol/fixtures/`.

## Out of scope

WebSocket client/server, enrolment, any server or daemon wiring, SQLite, opencode, PTYs, Freestyle. Editing any file outside `src/shared/workerProtocol/`. New dependencies (use a small seeded PRNG for property tests; `ajv` is available if you want schema validation).

## Acceptance tests

1. **Golden fixtures**: one valid fixture per frame type in Appendix A; `decode(encode(f))` deep-equals `f`; one invalid fixture per required field per type fails with `close:4400`; unknown type and unknown body field cases.
2. **Table tests**: every arrow in Appendix B's four machines has a test (state, event → state, effects). Include stale epoch → ignored + `job.cancel`; late result after terminal → `storeLate` only; `offered` timeout → `queued` with epoch+1; `waking` → `offered` or back to `queued` after 5 min.
3. **Property test**: 2,000 seeded random interleavings (drop, duplicate, reorder, disconnect, coordinator restart from persisted state) of a two-worker, three-job scenario through the reducers + journal + ack tracker never break I1 (one start per attempt), I2 (one result delivered), I3 (each D-frame applied once), I4 (slots), I8 (each prompt reaches the worker's opencode once). Print the seed on failure.
4. **Journal**: crash between write and fsync loses nothing that was acknowledged as appended; `trim(ack)` frees segments; compaction at the cap keeps every never-drop frame; `seq` survives `load()` after restart and is never reused.
5. **Version**: in-range, out-of-range and different-major hellos.
6. No file in the package imports `node:child_process`, `net`, `http` or `ws` (a test greps the package).

Run: targeted `node --import ./scripts/testSandbox.mjs --test src/shared/workerProtocol/*.test.mjs` locally is fine for this pure package; the full check once at the end on Freestyle: `~/.local/bin/fs-run.sh mantaui <worktree> '[ -d node_modules ] || npm ci; npm test && npm run typecheck' dev-manta-base`.

## Who reviews

On return, @tech-lead does the R1 contract-freeze review against U2's suite. After R1 the export list of `index.mjs` and every frame shape are frozen; later units ask the lead for changes.

## Rules for every v3 unit

- **Repo**: MantaUI (`/home/dev/projects/better-ui`, npm, Node 24). Create your own worktree and branch from `origin/main`. Commit on that branch and push it. **No pull request, never merge, never force-push, never touch another checkout.**
- **Read first**: the repo's `AGENTS.md` and the proposal's Appendix A and B at commit `fad4f636`.
- **Heavy work never runs on this box** (no full test suite, no full typecheck, no build, no docker): only on Freestyle via `~/.local/bin/fs-run.sh mantaui <your-worktree> '<cmd>' dev-manta-base`, in the Shell tool's background mode. If the `dev-manta-base` snapshot is missing, say so; don't create or delete snapshots.
- **Fix loops run targeted tests only**; the full check once at the end, again only if code changed after it.
- **No new dependencies; no user-facing control, screen or workflow step.**
- **Don't change the spec.** If it is wrong or ambiguous, write the question and your proposed answer in your report and carry on with the rest.
- **Report**: branch and head sha; files; each acceptance test with the command and its result line; what you didn't do and why; open questions.
