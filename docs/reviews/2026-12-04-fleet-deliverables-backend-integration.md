# Deliverables + core backend integration

Branch: `implement-versioned-private-flee`. Based on delivery commits
`183c378a` and `2852f316`; core backend `9f34b94f` was cherry-picked as
`a32c1636e2010fa929ee78778e360fbef42f2258`. No other checkout was edited.
No push, PR, merge, release or deployment was performed.
Integration implementation commit: `ebc39446b7b963552241f3376c3254c2f0ea934a`.

## Definition of done and implementation

1. Real file/page tools capture immutable bytes, prove the actual invocation,
   retain producer/attempt identity and reach core answer association through
   the registered HTTP handler. Repeat calls repair a partial central write
   without recapturing changed source bytes.
2. Resolve and byte reads prove registered project/request/revision membership.
   Same-name versions survive independently; older selection requires explicit
   historical access. A bound child's journal receipt never borrows a parent's
   message/call identity or resolves through a sibling request.
3. Only exact private ticket GETs bypass auth and upgrade gates; preflights
   receive no CORS grant. Resolve/content/status remain authenticated. Status
   uses the actual device principal, without returning or retaining its token.
4. Auth rotation/revocation, enrollment disable (even disable/re-enable within
   one millisecond), revision changes, publication stop, expiry, altered hash
   and missing snapshots deny private reads. Findings and receipt metadata
   remain readable with observed availability and a changed watermark.
5. The production entry uses the same composition as the isolated HTTP tests,
   starts cleanup at boot/every five minutes, and disposes resources at exit.
   Existing untracked file/page behavior and malformed-file-JSON refusal stay
   compatible. No new dependency or desktop/fixture/consent policy is added.

`artifactsIntegration.mjs` owns the narrow adapters; `artifactToolRoutes.mjs`
is the extracted real file/page HTTP handler used by production and tests.
`index.mjs` installs them before generic ticket preflight/auth and after normal
auth/upgrade for all other requests. The existing request RPC validator and
serializer wrap request-local viewer status. Auth adds only registry-reference
readers; core adds an enrollment observer and a separate availability writer.
The immutable receipt registration hash/source is never rewritten by status.

## Test evidence

`src/server/requests/artifactsHttp.test.mjs` uses real HTTP sockets, the real
auth/device registry, RPC envelope, core store/engine/extraction validator,
request routes, real file/page collectors and the registered composition.
Only OpenCode timeline/model output and project lookup are synthetic. State is
under temporary directories plus the repository's mandatory state sandbox.
The full process entry is inspected for wiring/order, not booted against a
live OpenCode or personal box state. HTTP transport in these tests is local;
the independent Chromium gate uses HTTPS.

| Acceptance | HTTP test / removal-restoration proof |
|---|---|
| Concrete tool → receipt → finding → exact attachment digest/bytes | `registered HTTP file…` / `receipt-edge` |
| Production registration/order/cleanup | `server entry registers…` / `entry` |
| Same name, two asks, selective revision, explicit history | `registered same-name…` / `history` |
| Real page versions, whole-publication stop, new publication after stop | `registered real page…` / `page-stop` |
| Exact auth/upgrade exception; status belongs to actual device; auth reset | `registered private tickets…` / `ticket-gate`, `status-principal` |
| Tracking-off retained bytes, disabled viewers, invisible quick off/on | `registered enrollment…` / `enrollment-epoch` |
| Changed/missing/forged invocation, completed-call retry, original producer | `registered provenance…` / `input-proof` |
| Hash/missing/expiry failure, retained finding, availability/watermark | `registered snapshot hash…` / `availability` |
| Central-edge error surfaced; same-byte retry repair | `registered split central-edge…` / `edge-error` |
| Existing malformed JSON 400 response | `registered file tool retains…` / `json-refusal` |
| Bound child's attempt source, journal-only receipt, sibling refusal | `registered bound-child…` / `child-identity` |
| Fractional filesystem timestamps obey core integer contract | `deliverables.test.mjs`: `fractional filesystem…` / `fractional-expiry` |

Initial red: tool HTTP action returned 200 but the core answer had zero
artifacts (expected one). A subsequent real-file integration run exposed
fractional `mtimeMs` expiry entering the core's integer timestamp contract.
The focused regression failed with `12345.75 != 12345`; conservative rounding
made it green. The real-file HTTP variants then attributed their receipts.
Malformed JSON was also reproduced as 500 (expected existing 400) before its
parse refusal was restored.

Two draft page-test expectations were corrected against the existing explicit
publication contract: superseded same-revision output needs historical access,
and stopping a publication invalidates ALL of its versions, not just its most
recent snapshot. Tests now also prove that a new publication on the same slug
does not revive those stopped receipts. No implementation guard was relaxed.

Targeted gate: **224 tests passed, zero skips/failures**. Every new test was
proved with a relevant integration/guard removal: **13 red → restoration →
green checks**, covering all 11 HTTP/wiring tests plus the timestamp regression
(ticket and status-principal boundaries were proved separately).

Exact commands on disposable Freestyle VMs (Node 24.19.0, checksum verified):

```sh
npm ci --no-audit --no-fund
node --import ./scripts/testSandbox.mjs --test src/server/requests/*.test.mjs \
  src/server/rpc.requests.test.mjs src/server/auth.test.mjs \
  src/server/upgradeV2.test.mjs src/server/outbox.test.mjs \
  src/server/servePage.test.mjs scripts/opencode-v2/deliverable-tools.test.mjs
# Each removal/restoration check used --test-name-pattern with its named test.
npx playwright install --with-deps chromium
node --import ./scripts/testSandbox.mjs scripts/opencode-v2/deliverables.browser.mjs
npm run typecheck
npm test
```

The original final run completed with browser PASS and typecheck/lint exit 0.
Vitest: **349 files, 6,815 passed, 8 skipped**. Node: **10,682 passed,
2 failed, 47 skipped**; `npm test`/runner exit **1**. This was an actual test
failure, not a VM provisioning or package-install failure.

An earlier partial local diagnostic displayed code 2 before the terminal
completion event arrived. Recovery found the SAME original job still active
(`bash` PID 2261, `npm test` PID 3866), so it attached without starting tests.
The original runner subsequently returned its completed logs and deleted its
VM normally. Recovery then received `NOT_FOUND` while trying to copy/delete
that already-removed VM. That cleanup race is not another test failure, and
the completed original run's exit 1 supersedes the earlier partial diagnostic;
no independent runner-connection root cause is established.

The two failures were existing source-wiring assertions, neither ignored:

- `agentSuggestions.test.mjs:700`: core had prepended `requests` in the RPC
  dependency object; the assertion pins the original first three properties.
  Keep those properties first and add requests immediately after them.
- `errorBodyContract.test.mjs:84`: its hook-route slice ends at the "Serve
  page" section marker. Extraction removed that marker, accidentally making
  the assertion inspect unrelated later 500 responses. Restore a truthful
  boundary comment pointing to the registered page handler above.

No assertion was weakened or skipped. The corrected entry is verified with
those two files plus the HTTP integration tests; removing each fix must make
its original assertion fail. A new full gate runs only AFTER those targeted
checks, because source changed after the first completed full run. It is not
a duplicate of a still-running suite. Browser policy/code did not change, so
the original successful browser result is retained rather than repeated.

Corrected final gate completed: **68 targeted tests passed**, no skips or
failures; both wiring-correction removal/restoration checks passed.
`npm run typecheck` (all configured tsc projects plus ESLint) exited 0.
`npm test` exited **0**: Vitest **349 files / 6,815 passed / 8 skipped**;
node:test **10,684 passed / 47 skipped / zero failures**. Its persisted
`full-test.exit` is `0`, and the original runner's completion footer confirms
`full-test exit=0` and `[fs-run] exit=0`. No new full suite was launched while
collecting this result. The runner copied the logs and deleted the VM; a
concurrent recovery copy received `NOT_FOUND` after that deletion, not a
verification failure. There are no remaining red tests from these gates.

Evidence logs and exact runner/proof scripts:
`/home/dev/.cache/mantaui-delivery-verify/integration-{red,variants-fixed,proof,final}/out/`
and sibling `integration-{red,target,proof,final}.sh`.
Locally: focused timestamp red/green, malformed JSON red check,
`node --check src/server/index.mjs`,
`node --check src/server/requests/artifactsIntegration.mjs`, `git diff --check`.
Corrected final runner: sibling `integration-final-fixed.sh`, logs in
`integration-final-fixed/out/` (including persisted `full-test.exit`).
Heavy operations ran only on Freestyle. The original final runner and the
other completed runners used their normal VM-deletion exit traps.

## Remaining seams and limitations

- Core worker retains clarification/consent, dispatch and delivery state.
  This composition registers only the artifact adapter, preserving `delivery`.
- Desktop worker retains authenticated content-path bridge, destination/
  collision/Reveal behavior, isolated host navigation enforcement, loading/
  Retry/expiry UI, and current-selection display. CSP cannot prevent every
  same-frame navigation by itself. No renderer or desktop file was changed.
- B worker retains the actual fixture/manifest/target-generation adapter and
  `requests:target-view`. A captured HTML receipt is not a live fixture.
- Existing production entry has no generic access logger and generated Caddy
  vhosts have no access-log directive. Private route errors use safe literals.
  Installed external proxy/error/debug logging and ticket URL redaction still
  require deployment verification; no live proxy configuration was changed.
- No live OpenCode call, packaged desktop, real external proxy, deployment or
  founder/pilot acceptance was exercised. The test timeline preserves actual
  mapped message/call semantics, but remains a deterministic synthetic source.
- Assumption: trusted public base URL comes from box registration, never Host
  or forwarded headers. The existing box/device gate is the access authority;
  there is no invented user/project ACL. Unknown tracking/storage/provenance
  errors fail visibly rather than silently bypassing capture.

On top of core `9f34b94fb7829f295b39da9cce0a0a07974f56ff`, apply, in order:

1. `183c378a5b02f5b45cf0df533fb8d02e42c2abd6` — immutable receipt storage.
2. `2852f3168a1190ec4b3f489fec17d9ea3e2dfe18` — tickets, byte routes and hooks.
3. `ebc39446b7b963552241f3376c3254c2f0ea934a` — registered backend integration
   including both staged wiring-assertion corrections.

Skip either delivery commit only if already present. Do NOT duplicate
`a32c1636`: it is this branch's cherry-pick of the core already on the target.

### Desktop-facing wiring

- `POST /api/requests/:requestId/artifacts/:receiptId/resolve` with bearer auth
  and `{projectSlug,requestRevision,historical?}`. Historical access is an
  explicit user selection, not an automatic fallback for a changed revision.
- Download only the returned same-box `contentPath`, with bearer auth and the
  existing native destination/Reveal flow. Never accept arbitrary URLs/paths.
- `viewer` is null without HTTPS/private-view support. Otherwise use its
  short-lived URL solely in the isolated host, with `sandbox="allow-scripts"`
  and all outgoing navigation blocked by the desktop host. No preload, Node,
  same-origin permission, postMessage bridge, blob/srcdoc or CSP widening.
- Poll `requests:viewer-status` through authenticated RPC with
  `{request:{projectSlug,requestId},viewId}`; handle loading/error/expiry/Retry
  outside the frame. Do not treat frame load/messages as evidence authority.
- Ticket URLs must never enter model context, transcript, persistent status,
  notifications or logs. Public `/pages/:slug` and mailbox paths are not
  substitutes for the private receipt viewer/download.
- Retain the finding when bytes become unavailable; refresh scoped metadata
  and render its availability. Do not infer the selected revision from a
  filename, timestamp or currently serving fixture.

See `src/server/requests/DELIVERABLES.md` for exact registrar contracts.
