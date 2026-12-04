# Clarification delta on the registered desktop/server candidate

Branch: `dev/fleet-v5-desktop-integration`.
Verified parent: `44d86cc85708dc55c3596fdfff8ac707692ffe5b`.
Scoped import: `61229390106725a6076b3fb52cc1eab0d35ebc98` → `62058532`.

## Assembly

`git cherry` found the core dependency already equivalent and the clarification
delta absent. Only `61229390` was picked. Both source and candidate delta have
stable patch ID `9b5398e5cc39d52bb4fd1386c1844ab7d4a7154c`.
The engine/store overlaps auto-merged; no manual conflict resolution, weakened
assertion or duplicate dependency pick was needed. Production artifact
registration, scoped auth, immutable-byte routes, exact dependency-binding
coverage from `279cb675` and the error-body/wiring assertions are unchanged.

The qualified schema/prompt and immutable two-pass synthetic provider recordings
are imported unchanged. No new provider call, recording, model configuration or
notification was made. Existing qualification is not a claim that every writer
model is qualified.

## Acceptance scope

`tests/requests/registeredClarification.check.mjs` exercises the existing
registered HTTPS host, real auth/device registry, ordinary prompt RPC,
canonical delivered-source ingestion, independently registered file-tool
capture, actual receipt association and authenticated artifact reads.
Only timeline/model inputs and the fixture project are synthetic. Request,
clarification, consent and artifact HTTP responses are not intercepted.

Two checkable scenarios:

1. Two overlapping completed asks remain at revision 1 while an ambiguous
   instruction stays unassigned. Explicit clarification consumes the issued
   intake selector, revises only the mockup, retains original and clarifying
   spans, and clears partial tracking. The old current ticket is revoked; the
   same-name v2 has different bytes/digest and total 45. Explicit v1 history and
   the unchanged CSV/finding remain readable. Reopen/reconnect retains the
   exact request projection/spans without another accepted extraction.
2. Ambiguous notification remains pending; a declined independent assessment
   cannot resolve it. A later confirmed clarification uses both full human
   sources and records only mockup/revision-1/Alpha-test-target consent, without
   revising work. CSV consent remains null and its original bytes/finding remain
   unchanged. Reconnect preserves the accepted policy without another assessment;
   a new work revision drops that policy rather than inheriting it.

The reusable acceptance host now accepts an optional model-boundary generator
and exposes its existing human-message delivery driver to these tests. The
normal desktop acceptance keeps its default attribution and uses the same
production registration/preload/IPC as the parent candidate.
No renderer/HTML/CSS edit is needed in this round: clarification already uses
the existing tracking banner/pending-answer contract. The two new clarification
scenarios assert registered HTTP reads, while the separate existing Electron
scenario checks the production desktop bridges and ordinary revision flow.

## B integration boundary

No B worker commit, orchestrator, delivery registration, fixture implementation,
independent verifier or notification sender is copied or implemented here.
The consent scenario supplies **only** a test-boundary `delivery.listTargets`
adapter returning one synthetic registered target; this is not production B
registration. The normal registered desktop host still has no B adapter and
cannot invent targets or dispatch work.

The forthcoming B registration must provide project-scoped targets and consume
consent only for its current request/revision/target, enrollment state, actual
independent verification and existing notification permissions/settings. Consent
is not permission to deploy/publish or a completion claim. Use this branch's
final checkpoint as the single base; do not re-pick the original core, artifact,
registration or clarification commits into it.

## Verification policy

All heavy checks use a disposable `dev-mantaui-clarification-*` Freestyle VM
through `fs-run.sh`, which removes the VM on exit. Only isolated synthetic state
is used. No full repository suite is launched in this round; the full green
result recorded for `44d86cc8` remains evidence for that parent only. Run the
next full gate once the combined B candidate is assembled.

Targeted command:

```sh
node --import ./scripts/testSandbox.mjs --test tests/requests/registeredClarification.check.mjs src/server/requests/*.test.mjs src/server/rpc.requests.test.mjs src/server/agentSuggestions.test.mjs src/server/errorBodyContract.test.mjs
npx tsc --noEmit -p tsconfig.server.json
npx tsc --noEmit -p tsconfig.web.json
npx eslint src/server/requests scripts/opencode-v2/record-request-extraction.mjs tests/requests/realServer.mjs tests/requests/registeredClarification.check.mjs
```

Removal proof temporarily reverses only this delta's runtime engine/store/
extraction changes on the VM. Both new registered scenarios must fail against
the parent runtime and pass after exact restoration. The existing Electron
registered UAT A is then run against the combined semantics candidate, not an
older server or intercepted responses. No signed installer or installed
full-server/live-provider B acceptance is claimed by this round.

Logs: `/mnt/HC_Volume_105783934/dev-cache/opencode-tmp/fleet-clarification-registered/out/`.

Collected Freestyle results on Node 24.19.0: **124 targeted tests passed,
zero failures/skips**, server/web typechecks and scoped lint passed; existing
registered Electron UAT A passed. Both new scenarios failed with this runtime
delta reversed and passed restored. The explicit Node acceptance file was named
`.test.mjs` in that run; it is now `.check.mjs` (same test bodies) to avoid the
renderer Vitest collector. No full repository suite was run for this checkpoint.
