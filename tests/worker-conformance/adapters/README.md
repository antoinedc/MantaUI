# Running Appendix B

`node tests/worker-conformance/run.mjs --adapter reducers --seeds 200`
uses seeds 1–200 (default 50). `--only lost-start` filters by exact name;
`--list` needs no protocol checkout. Scenario modules register cases with this
runner, not `node --test`. The independent proxy test uses `node --import
./scripts/testSandbox.mjs --test tests/worker-conformance/fault-proxy.test.mjs`.

## U14

Add `real.mjs` exporting `capabilities` and `async create({workers, slots,
seed, capBytes})`; run with `--adapter real`. Return the same capabilities on
the stack. `harness/stack.mjs` lists mandatory operations and observations.
Workers are w1…wN; slots are per worker. Create clean disposable profiles,
fixture repositories and test-only credentials per seed. Start the coordinator
with a spawn hook **inside that process**, and each worker through its own
`faultProxy({target, workerId, seed})` from `scripts/worker/fault-proxy.mjs`.
Forward `fault({dir?,type?,workerId?,action,count?,ms?,probability?})` to the
matching proxy. Disconnect cuts both directions and suppresses reconnect for
ms, without waiting to return. Kill loses process memory, not journal or disk;
restart automatically. Keep prompts and process events in the outside observer.
Always close proxies and stop processes in close(), also on setup failure.

- Use a gated fixture job. `submitJob({workerId?,ceilingMs?})` returns the job
  ID before placement. `reach(id,'run'|'job',state)` holds at that boundary,
  before delivering the next frame. `flush()` drains immediate work only;
  `advance(ms)` releases due events; `settle()` releases all gates and waits
  for reconciliation, replay, and parent delivery with a bounded timeout.
  `continue(id,workerId?)` submits one continuation. `injectResult(offer,outcome)`
  sends a new durable report for that old offer. `producePart(convId,text,final)`
  writes through the worker fixture while disconnected. Honor capBytes when
  exercising `compact(workerId)`. `probe(id)` tests the original credential.
- Return arrays without deduplication: attempts, persistedRuns, results and
  starts keyed by jobId/attempt; results include outcome/git/endReason, starts
  workerId/continuation. events in causal order have kind start/end/offer/revoke/
  refused/restart, workerId, at (ms) and jobId/attempt where applicable.
  `journalled`, `appliedFrames`, `sent(type)` expose envelopes plus workerId and
  dir; record gaps and duplicates before filtering. Keep a redacted frame trail.
  Compare coordinator parts against an independent worker export of conv.part
  bodies. Record messageId/text at prompt acceptance and opencode ingress.
- Enable opencode, wake (sleepWorker), pty (ptyTrigger releases the blocked shell
  locally), exec (fresh cwd), realProcesses (setBuild, claimsForBuild) only with
  those fixtures. For separateContainer, mount **no** common workdir or profile;
  use a private bridge for the proxy, probe a worker-only sentinel from the
  coordinator namespace and audit coordinator filesystem reads during the job.

## Reducer binding assumptions

The reducer run needs `src/shared/workerProtocol` (tested against `118ddc7c`),
not vendored here. A daemon kill restores job checkpoints and reloads the actual
journal. Lost active execution feeds `opencodeLost`; a checkpoint already in
finishing resumes its finish step, not the original work. This models recovery,
not durability of a real daemon's checkpoints.

`producePart(convId, text, final, messageId?, partId?, rev?)` returns the worker
export body. To test backpressure, a rejected append surfaces `JournalFull`;
the fixture retries that rejected final from the export after trim. It never
repairs admitted frames. `compact-revision-gap` tests a different case: if an
unacknowledged draft is compacted away, the subsequent final must still arrive.
