# B: core-backend integration and isolated recovery evidence

Scope: continue `c957c6a2` against core backend `9f34b94fb7829f295b39da9cce0a0a07974f56ff`.
The local integration merge is `1b54d07879d08e00d585568ea46724b031b73a65`. No remote branch was merged, no PR
was opened and no production deployment or installation was performed.

## Registration contract

`src/server/requests/registration.mjs` exports `registerRequestDelivery` and a
lazy boot bridge. `index.mjs` supplies the real core store, OpenCode, agents,
delegate, registry, permission settings, invalidation and notification router.
It connects the already-existing handoff/delegate lifecycle hooks. Generic
delegate REST start/send now go through the same scoped binding gate as agent
handoff/chat-start. Approval settings and approval cards remain authoritative.

Core registration stays additive: `core.registerAdapters({delivery})` preserves
`artifacts`, in either registration order. Request routes dispatch the fixed
fixture preparation endpoint without swallowing sibling artifact routes.
The sibling artifact registration supplies `targetView(input, {readTarget})`;
the callback reads current serving HTML with manifest/digest checks, not a
saved build. Without that registration, private target viewing explicitly
refuses. No renderer or artifact implementation is included here.

Positive notification nominations use exact source spans and a registered
test target. An independent tool-less provider call checks the ask, original
human source, target and nomination. A nomination is not its own authority;
invalid/negative consent is retained as a refusal and cannot send completion.
The accepted proposal is journalled before core classification. If the process
stops between classification and consent/binding acknowledgement, boot finishes
that same proposal without creating a new request or regenerating the intent.

## Recovery and freshness

- Job reservation includes the request input hash. Unknown launch adoption
  requires matching request/job identity and strict reads of both the child
  session and exact prompt. Missing/unavailable reads stay unknown; no new
  child or prompt is inferred safe.
- Snapshot split-write recovery adopts the same clean Git object. Interrupted
  pre-review C1 injection retains the original operation, snapshot and evidence
  source keys; changed/foreign input refuses instead of being overwritten.
- The fixture controller uses a SQLite compare-and-set lease, a process start
  identity, worker journals and an expiry fence at independent-check commit.
  A live owner is never displaced just because its timestamp elapsed. An old
  file lease is removed only after its owner is proven gone.
- Boot/OpenCode reconnect/the existing 60-second scoped sweep reconcile
  confirmed fixture operations. A completed worker receipt is adopted rather
  than executing another activation. A send whose outcome cannot be proven
  stays unknown. Recovery never requests a fresh approval to escape it.
- Independent verifier output is journalled in the separate worker. Recovery
  can finish the same run with deterministic output receipt IDs. Partial,
  expired or missing output cannot make verification green.
- Only registered B fixtures are refreshed: live serving bytes/generation,
  retained output hashes, pinned criteria and approved Git snapshot. The
  in-memory freshness cache starts reconciling on boot and expires after 60
  seconds. Refreshing identity does not rewrite the original checked-at.
  Changed/unreadable targets become stale/unknown. This is not a general
  request-monitor feature. An explicitly stopped fixture is not resurrected.
- Delivery/notification changes advance the core projection watermark;
  synchronous reads derive the current gate before returning that watermark.
- The logical completion event survives reconnect and temporary freshness
  gaps. Informational done is suppressed only for durably attached work;
  existing blocking notification policy is unchanged. The production router
  has no delivery-receipt lookup: after dispatch the event is **unknown**, not
  falsely accepted and not blindly resent. The scripted sink used below can
  positively acknowledge; that is deliberately not a production-device claim.

## What the end-to-end test actually runs

`src/server/requests/liveBinding.test.mjs` has a registered-core variant that
uses real HTTP requests, the request route and RPC handlers, the core engine,
agent/delegate engines, SQLite, Git worktrees, fixture activation worker and
separate verifier. It exercises delivered ordinary intake, pending binding,
fresh context/observations, C1 review → owned fix → C2 re-review, exact-build
interactive operator boundary, independent checks, one logical completion,
job pruning, store closure/reopening and reconnect. Stable request/event IDs
and no second completion send are asserted after reopening.

**Scripted:** attribution and consent answers, agent/model output and
OpenCode/tmux transport. The test HTTP harness supplies synthetic bearer
authentication; it is not a boot of the entire production server or a real
desktop/security proof. Tests never mount founder state or jobs.
Crash windows use injected exceptions and isolated journal edits; this is not
a complete pinned-OpenCode/SIGKILL crash matrix.

`fixture.test.mjs` covers live-owner refusal, dead-owner receipt adoption,
boot reconciliation, lease expiry, incomplete checks, retained-output
corruption, cache expiry, generation swap and explicit stop. `delivery.test.mjs`
covers strict child/prompt adoption. `snapshots.test.mjs` covers lost snapshot
receipts. `consent.test.mjs`, `notifications.test.mjs` and `push.test.mjs` cover
consent/scope, held completion and informational-only suppression.

Test-first failures observed: delivery registration advertised false; a lost
snapshot receipt tried to recreate an existing worktree; the missing freshness
adapter threw; a live lease did not refuse; strict child adoption advanced on
unknown; a transient freshness gap suppressed a pending event; and the
classification/consent split-write recovery hook was absent. The expanded
registered flow also found a cross-connection SQLite write-lock in projection
derivation; unknown-launch lookup is now a read on the extension connection.
The split-write regression also exposed the unbuilt-target projection treating
`false` as an evidence object; absent build evidence now stays null.

## Actual-model and founder gates

Existing Codex seat metadata was present, but the runtime denied the command
that would inspect seat credential availability. No token was printed, copied
to a VM, refreshed, or used for a model request. The restriction was not
bypassed. **Actual-model qualification remains blocked**, not equivalent to
the scripted end-to-end pass.

### Synthetic seat-qualification entrypoint (normally authorized lead)

This is the existing human/operator entrypoint, **not an automated live-seat
qualification script**. A normally authorized lead/operator can run it on a
reviewed, matched candidate without handing this worker any credentials:

```sh
<installed-manta>/runtime/node/bin/node <installed-manta>/scripts/request-pilot.mjs prepare
```

The helper prints the server-issued synthetic project/target descriptor. Open
an ordinary, authorized lead conversation in that project and enroll it. Use
an already-connected OpenAI model through the normal authorized client; missing
seat/model/agent access is a blocker, not permission to read seat files, change
settings, create agents or substitute a credential export. Deliver this normal
human request, naming the target from that descriptor:

> Make the seeded fixture table sort by total both ways, have Dev build it and
> Reviewer review/fix it; deliver only to this fixture test target, and tell me
> when all seeded checks work there. Accept the seeded Alpha/10, Beta/30,
> Alpha/5 dataset and the pinned sort-asc, sort-desc and reload-default checks.

The lead obtains source/attempt/evidence IDs using the registered
`request_context` tool, drives real Dev → Reviewer C1 → owned Dev fix → Reviewer
C2 calls, and records actual reviews with `request_observe`. Do not supply fake
tool invocations or scripted provider responses. Once C2 is approved, the human
operator—not an agent—runs:

```sh
<installed-manta>/runtime/node/bin/node <installed-manta>/scripts/request-pilot.mjs run --target <operator-issued-target>
```

Confirm only the exact displayed build in that interactive terminal. Collect
the actual provider/model IDs and completed prompt/result IDs for lead and
children, scoped request/attempt/review/finding refs, C1/C2 trees, approved build
digest/generation, all independent check outputs, checked-at and logical event
ID. Record any provider fallback explicitly: an OpenAI lead alone does not
prove the Dev/Reviewer used OpenAI. Ordinary reconnect must retain those IDs
without another launch/event; no forced crashes or pruning on shared state.
Stop only this issued fixture through the helper's `stop --target` command.

**Remaining boundary:** no actual-model evidence was observed in this work.
The normally authorized lead still has to execute and record that run; sibling
artifact/viewer/client integration and matched-candidate desktop UAT remain
separate gates. `liveBinding.test.mjs` is scripted. The similarly named
`scripts/opencode-v2/live-codex.e2e.mjs` uses fake OAuth credentials and a fake
refresh endpoint; it is **not** a live-model or B seat-qualification result.

Before founder UAT: approve access to an existing OpenAI seat for a bounded
synthetic-only qualification; integrate the sibling artifact/viewer and client;
review the combined candidate; publish/install one matching server+desktop
candidate through the normal approved release flow. Founder then runs B in
ordinary chat, confirms the exact fixture build in the shipped helper and
disconnects/reconnects the desktop. No founder crash/pruning exercise is needed
or permitted. No general request monitors are part of this change.

Modern Web Guidance: telemetry-off search `accessible sortable table`, retrieve
`sortable-table,html`; reviewed those guides. No generated table markup or
sorting UI changed here; the fixture's trusted harness hash now also pins its
new worker-identity helper.

## Verification commands

Dependency installs, lint/typecheck, full tests and builds use disposable
Freestyle VMs via `~/.local/bin/fs-run.sh mantaui-request-b "$PWD" '<job>'`.
Only individual dependency-free test files and syntax/diff checks ran locally.

Targeted command:

```sh
node --import ./scripts/testSandbox.mjs --test src/server/requests/*.test.mjs src/server/rpc.requests.test.mjs src/server/push.test.mjs scripts/requestPilot.test.mjs scripts/opencode-v2/request-tools.test.mjs
node --import ./scripts/testSandbox.mjs --test scripts/request-pilot/proof.test.mjs
npx eslint src/server/requests src/server/index.mjs src/server/push.mjs src/server/push.test.mjs src/server/delegate.mjs scripts/request-pilot
```

Full check commands are `npm run typecheck`, `npm test` and `npm run build`.
The mutation proof runner makes its own disposable source copy on the VM,
removes each named guard, requires an assertion failure, restores the guard
and reruns the same tests green. It refuses module-resolution/syntax failures
as evidence. No assertion was removed to accommodate a failed guard.

Final targeted run on the VM's default Node **26.13.0**: **150 passed, zero
failed/skipped**. All **25** removal/restoration proofs passed; targeted ESLint
exited 0. Logs:
`/mnt/HC_Volume_105783934/dev-cache/opencode-tmp/request-b-core-final-targets-v2/out/`.
The earlier successful 149-test/22-proof run predates the final split-write and
same-ask consent regressions and is not substituted for this run.

Packaged-runtime confirmation: Node **24.19.0**, downloaded and checked against
the release's SHA256 manifest, also passed **150 targeted tests** and all
**25** removal/restoration proofs, with zero skips/failures. Logs and checksum:
`/mnt/HC_Volume_105783934/dev-cache/opencode-tmp/request-b-core-node24/out/`.

Collected full Freestyle run (VM default Node 26): `npm run typecheck` **exit
0**; `npm run build` **exit 0**; `npm test` **exit 1**. Vitest passed 349 files,
6,815 tests, with 8 skips. Node tests passed 10,676, failed **one**, skipped 47.
The one failure is `agentSuggestions.test.mjs:700`: its wiring assertion pins
`suggestions` as the first `createAgentsEngine` option. B had inserted its new
option before it. The focused fix then exposed the next assertion in the same
test: the core integration had inserted `requests` before the pinned
usage/agents/suggestions RPC options. Neither failure is dismissed as baseline.
The follow-up preserves both original option prefixes without changing any
assertion or behavior. The full suite was **not restarted**; the affected
wiring test and B registration/end-to-end tests are the follow-up check.

Full-run result/test/build artifacts:
`/mnt/HC_Volume_105783934/dev-cache/opencode-tmp/request-b-core-full/out/`.
The build cleans the output tree, so the separate typecheck log was removed;
its command and exit-0 summary remain in the original job transcript
`sh_23e522362001DjDZ7eLQxBwRaP.out` and the collected `result.log`. No claim is
made that the full suite was green after the follow-up.

Focused follow-up on Freestyle:

```sh
node --import ./scripts/testSandbox.mjs --test src/server/agentSuggestions.test.mjs src/server/requests/registration.test.mjs src/server/requests/liveBinding.test.mjs
npx eslint src/server/index.mjs
```

**56 tests passed, zero failures/skips; ESLint exit 0.** The existing failing
wiring assertion and B's registered review/fix/activation/reconnect flow are
included. Logs:
`/mnt/HC_Volume_105783934/dev-cache/opencode-tmp/request-b-core-wiring-final/out/`.
All verification VMs exited through the runner's cleanup trap. No full check
was restarted, and no new merge, settings edit or seat access was performed
in the commit/collection follow-up.

## Incremental delivery

Implementation commit: `36bb3da5f9ae53d6ae710765fbf6cd403946a7b9`.
It is based on the already-existing local integration merge named at the top,
which contains both `c957c6a2` and `9f34b94f`. Apply the incremental non-merge
commits when those two bases are already present; no additional merge is needed.
The follow-up commit contains only the two option-order restorations and this
verification/authorized-lead handoff.
