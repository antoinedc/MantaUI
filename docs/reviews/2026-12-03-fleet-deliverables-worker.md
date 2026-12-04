# Fleet immutable deliverables — worker handoff

Base: `bb26a913`, branch `implement-versioned-private-flee`.
Status: assigned artifact-server slice implemented and verified. Not a shipped
or installed combined pilot, and not founder A/B or desktop G7 acceptance.

## Changes and integration

- `src/server/requests/deliverables.mjs`: separate private, lazy receipt DB;
  immutable ID-named snapshots, opened-file capture, input/call dedupe, original
  producer, one-way request binding, pending-copy recovery, TTL/hash checks,
  publication-scoped stop and byte cleanup with metadata retained.
- `deliverableRoutes.mjs`: authenticated exact resolve/content, attachment-only
  byte route, HTTPS-only opaque 256-bit tickets (hashed, RAM only, max 60 s),
  scoped owner status, revocation/revision checks, safe errors and exact sandbox
  response policy. Ticket responses remove inherited API CORS/cookie headers.
- `deliverableCapture.mjs`: exported **`registerDeliverables(options)`**,
  required authority/collector adapters, and concrete hooks used by real
  `outbox.mjs` / `servePage.mjs`. Registration copies snapshot bytes; it does not
  reopen a mutable original. Stop also reports invalidation to the collector.
- Both send-file/serve-page tool twins carry actual message/call IDs. No tool
  accepts a request ID. Existing tool names, descriptions and schemas remain
  compatible; plugin twin/parity tests run unchanged plus a provenance test.

Integration contract: **`src/server/requests/DELIVERABLES.md`**. The entry worker
must pass `deliveryCapture` and the new context fields, install the exact GET
ticket auth/upgrade exemption before generic preflight, wire existing auth and
central answer/journal membership plus epochs, provide idempotent receipt edge
writes/invalidation hints, and attach sweep/dispose to lifecycle. Proxy logging
must redact ticket paths too; exporting a redactor cannot configure a proxy.

No shared server entry, central request store, renderer, handoff tools,
permissions, settings, agent instructions, dependency or lockfile was changed.
New state is lazy through `statePath`; existing plugin packaging/update paths
carry the edited tool twins. No user copy/migrate/restart step was introduced.

## Test evidence and acceptance map

Initial red observations included absent capture, file/page hooks producing zero
receipts, stale content returning 200 instead of 409, inherited wildcard CORS,
permission returning 404 instead of 403, recovery reopening a deleted source,
and a lost registry acknowledgement allowing a stopped page to be recaptured.
Each was made green without deleting, skipping or loosening an assertion.

Every new test was also proved by removing an implementation guard/hook, seeing
that test fail, restoring the source and running it green again. The VM runs
17 separate server/tool guard-removal checks plus the real browser CSP removal.

| Acceptance / test | Removal proof observed |
|---|---|
| Two file versions with the same name; stable retry; changed input/sibling binding refused (`deliverables.test.mjs`, same-name) | Remove producer-call dedupe → retry gets another receipt |
| Expiry before cleanup, retained metadata and publication-scoped stop (`deliverables.test.mjs`, expiry) | Remove expiry guard → expired bytes open; remove slug scope → unrelated publication is stopped |
| Pending registration survives restart; immutable bytes reject tamper/missing/reassignment (`deliverables.test.mjs`, pending) | Remove pending guard → incomplete registration opens |
| Crash after rename with deleted original (`deliverables.test.mjs`, crash) | Remove saved-snapshot recovery → missing-source error instead of same receipt |
| Permission failure is explicit (`deliverables.test.mjs`, permission) | Change 403 to 404 → strict status assertion fails |
| Authenticated direct resolve/download and capability-only HTML (`deliverableRoutes.test.mjs`, authenticated) | Remove attachment header → failure; remove inherited-header stripping → wildcard CORS failure |
| Wrong request/project/revision/membership/status owner; explicit history (`deliverableRoutes.test.mjs`, wrong request) | Remove stored request membership check → foreign request resolve succeeds |
| Ticket expiry, enrollment/auth epoch, restart and HTTP-only behavior (`deliverableRoutes.test.mjs`, tickets) | Remove expiry transition → owner status remains `awaiting_load` instead of `expired` |
| Revision race during byte validation (`deliverableRoutes.test.mjs`, revision changes) | Remove final authority recheck → stale 200 instead of 409 |
| Malformed historical/download values and encoded IDs (`deliverableRoutes.test.mjs`, malformed scope) | Remove strict historical type guard → string `"1"` is accepted as historical access instead of a 400 refusal |
| Real file push uses captured bytes and original filename (`deliverableCapture.test.mjs`, real file) | Remove capture completion hook → collector receives no receipt |
| Real page versions and stop (`deliverableCapture.test.mjs`, real page) | Remove stop hook → old bytes open; remove stopped-edge callback → owner invalidation is missing |
| Stop after a lost registration acknowledgement (`deliverableCapture.test.mjs`, stop invalidates) | Remove pre-registration publication identity → stopped invocation can be republished |
| Both tool twins transmit actual provenance (`deliverable-tools.test.mjs`) | Remove V2 call ID → parity/provenance assertion fails |
| Real HTTPS iframe sorting/confirmation, exact download bytes and opaque/no-network isolation (`deliverables.browser.mjs`) | Remove server CSP → recording server receives `/image-probe` and `/network-probe`; restoring it blocks both |

The route fixture's SHA-256 is an independently worked literal (Python hashlib),
not the production digest helper's output. Browser download compares the actual
Buffer to the literal HTML bytes, not two calls to the same hash helper.

## Commands

Heavy checks use disposable `dev-mantaui-delivery-*` Freestyle VMs, automatically
deleted by `fs-run.sh`, with SHA-checked packaged Node **24.19.0** and
`npm ci --no-audit --no-fund`. No heavy checks ran on the shared box.

```sh
node --import ./scripts/testSandbox.mjs --test \
  src/server/requests/deliver*.test.mjs src/server/outbox.test.mjs \
  src/server/servePage.test.mjs scripts/opencode-v2/deliverable-tools.test.mjs \
  scripts/opencode-v2/plugin-pack.test.mjs
node --import ./scripts/testSandbox.mjs scripts/opencode-v2/deliverables.browser.mjs
npm run typecheck
npm test
git diff --check
```

Final frozen-tree run: targeted **216 passed**, no skips; browser gate passed;
all **18** removal/restoration proofs passed; typecheck exit 0; full Vitest
**349 files / 6,815 passed / 8 skipped**, node:test **10,655 passed / 47 skipped**,
no failures. `fs-run.sh` exit 0; its VM was automatically deleted. Earlier full
checks were repeated only after subsequent code/test changes.

Local targeted server checks also passed (13 new tests, Node 22.22.2). Freestyle
is the authority for packaged-runtime, typecheck, tool-parity, browser and full
repository checks. History-dependent tests skip in the archive runner (no git
checkout); no new test is skipped by this slice.

Final logs: `/home/dev/.cache/mantaui-delivery-verify/verified-final/out/`
(`targeted.log`, `browser.log`, `proofs.log` and each red/green proof,
`typecheck.log`, `full-test.log`). Runner job:
`/home/dev/.cache/mantaui-delivery-verify/final.sh`.

## Explicitly not claimed

- No live verified-tool/central enrollment adapter or installed auth/upgrade/
  proxy integration is tested here; those entry points are intentionally owned
  by the integration worker. The registrar requires them and never guesses.
- No desktop host/navigation interception, Downloads destination/Reveal,
  keyboard/theme/narrow-window conformance, packaged update or founder UAT ran.
  CSP alone does not prevent same-frame self-navigation; the isolated desktop
  host must enforce it. Browser interaction tests are not full G7 acceptance.
- No fixture `requests:target-view` or live-target manifest/generation collector
  is implemented by this artifact registrar. A build snapshot is not the
  currently running fixture. The fixture worker owns that fixed adapter.
- No request delivery reducer, notification transport, review/build/deploy
  evidence, public hosting permission change or production claim is added.

Assumption: the integration worker supplies fresh, verified authority and
idempotent central receipt edges according to the documented seam. Tracking
off retains download/history while revoking private viewers. No new dependency.
