# Desktop + committed server-module candidate

Branch: `dev/fleet-v5-desktop-integration`, starting from desktop
`0cefc2bad27b65f2b020d6c21d01e7673c60a837` (design import
`fd63da616c348ba76b1dfebee207905efec683e3` already in ancestry).

## Committed assembly, no new production server registration

Applied with `git cherry-pick -x`, without edits or conflict resolutions:

| Source commit | Candidate commit | Purpose |
|---|---|---|
| `183c378a5b02f5b45cf0df533fb8d02e42c2abd6` | `1c16fcb5bde5bc9551156f6d2168346eafd6ac0f` | Required receipt-store dependency of the artifact slice |
| `9f34b94fb7829f295b39da9cce0a0a07974f56ff` | `2a21e2a078d226d474f3eb68867b31a2ef4ed482` | Actual opt-in engine, durable request reads and RPC contracts |
| `2852f3168a1190ec4b3f489fec17d9ea3e2dfe18` | `91256a6e72d4dd2ff2ae78f6fc9f0f29e320253b` | Actual immutable byte routes and private tickets |

These are equivalent source picks, not extra fixes for consumers that already
have the original commits. No merge, push, deployment, agent/permission change
or production-state access is part of this candidate.
Stable git patch IDs were compared for each source/candidate pair and matched.

The requested sibling registration job `2aaf97ee` had no committed production
registration available when assembling this candidate. Its work is not
duplicated in `src/server/index.mjs` or another production module. The acceptance
fixture below composes module exports **only inside tests**.

## Real-response test, not a mocked read surface

`tests/requests/realServer.mjs` starts loopback HTTPS with a temporary certificate,
temporary SQLite files and actual committed modules:

- `createRequestsEngine` and `createRequestStore` process delivered sources,
  validated extraction outputs, receipt association, revision and persistence.
- `buildRequestHandlers` and the real `handleRpcRequest` serve the renderer's
  authenticated RPC requests, including their production envelopes/errors.
- `createDeliverables` captures the actual fixture HTML/CSV bytes and hashes.
  `createDeliverableRoutes` serves resolve/content/ticket/status responses over
  real HTTPS. There is no `page.route`, canned request read, rewritten JSON,
  fabricated artifact HTTP response or replaced global browser fetch.
- Electron v31.7.7 runs the real Fleet/chat components and private-frame host.
  The main download helper pulls the real content route with a narrowly trusted
  test certificate, checks the digest and writes real collision-safe files.
  Reveal is verified as an invocation with the actual saved path, not as a
  claim that Finder/Explorer opened inside a Linux test VM.

Explicit synthetic boundaries: registered fixture identity; ordinary-session
classification; OpenCode timeline/intake events; the model adapter's structured
intent/answer output; verified capture call/producer inputs; paired test identity
and receipt-membership/epoch adapter. No real model/runtime, pairing, tool
registrar, shared server entry or proxy is booted. Test setup writes fixture
inputs through the actual public module interfaces, never precomputed wire rows
or direct SQLite SQL. Request/answer/receipt IDs and response times come from the
modules, not from renderer fixtures.

## Desktop mismatch and regression

The real server returns journal entries as `{type,sequence,item:{...}}`.
The first desktop version assumed a flat item. The real-response Electron test
reached the history/evidence view after successfully opening both mockup
versions, downloading CSV and restarting the core, then failed waiting for the
recorded milestone summary. The desktop now unwraps `item`, retains its journal
sequence as DOM identity and displays the actual actor/agent field. Existing
synthetic test inputs were corrected to the real contract; assertions were not
removed or weakened. Evidence remains escaped React text, not HTML.

## Acceptance exercised

`tests/requests/realServer.check.mjs` checks:

1. Renderer enrolls against actual RPC, before asks are delivered.
2. Two overlapping delivered asks produce two durable request rows. A prompt
   acknowledgement alone produces no row.
3. Version 1 opens privately and its inline confirmation works.
4. CSV bytes equal `category,total\nAlpha,10\nBeta,30\nAlpha,5\n`; the inline
   finding names Alpha's two rows versus Beta's one. Save returns the actual
   destination; Reveal receives that same path.
5. Revision 2 retains request identity, removes the default old action while
   pending, then opens the new private HTML with total 45 and working inline
   confirmation. Export/finding remain unchanged.
6. The actual engine/store is closed and reopened from disk. Reconnect recovers
   equal request/answer IDs, receipt digests and source times without repeating
   accepted model extraction. Explicit history still opens version 1.
7. Actual nested journal summary and immutable digest are visible in Details.
8. The real-response Fleet has no horizontal overflow at 390 and 1280 pixels.
   Reopening chat also recovers the revised request in its retained-source
   disclosure, with the original export/finding unchanged.

## Commands and observed results

All commands below ran on the disposable VM, not the shared dev box.

- `npx vitest run src/renderer/requests/ src/main/requestDownload.test.ts src/main/requestViewerPolicy.test.ts`: 6 files, 17 tests passed.
- `npx tsc --noEmit -p tsconfig.web.json`: passed.
- `node --import ./scripts/testSandbox.mjs --test src/server/requests/integration.test.mjs src/server/requests/deliverableRoutes.test.mjs`: 16 passed, 0 failed.
- `npx esbuild src/main/requestDownload.ts --bundle --platform=node --format=esm --outfile=out/request-download.mjs` and the equivalent `requestViewerPolicy.ts` → `out/request-policy.mjs`: passed.
- `npx vite build --config tests/requests/vite.config.mjs`: passed.
- `xvfb-run -a node --import ./scripts/testSandbox.mjs tests/requests/realServer.check.mjs`: first failed on the missing real journal summary. With the desktop fix it passed. Replacing `const item = entry.item` with the old envelope assumption made the same test fail again on that exact summary; restoring the fix and rebuilding passed. No assertion was removed or relaxed.
- Final real-response run (including reopening chat's retained revised request): exited 0.
- `npm run typecheck`: exited 0 (node, web and server TypeScript plus ESLint).
- `npm test`: exited 1. Vitest: 355 files / 6,832 passed, 8 skipped. Node tests:
  10,671 passed, 47 skipped, **1 failed**. The failing test is
  `src/server/agentSuggestions.test.mjs:700`, the box-wiring assertion for the
  argument order immediately after `buildHandlers({`. It expects
  `usageCalibration, agents: agentsEngine, suggestions: agentSuggestions` first;
  core commit `9f34b94f` inserted `requests: requestsEngine` before them.
  The literal assertion matches `9f34b94f^`, fails on `9f34b94f`, and fails on
  this candidate. This is a red combined gate, not a green release result.
  Proposed separate core-owner fix: make the wiring guard accept the added
  request dependency while retaining all existing agent/suggestion assertions,
  or preserve that test's required argument order in the owned registration.
  No server-owned test was deleted, skipped, loosened or edited in this task.

Final real-response screenshots at 390/1280 were inspected. Full, targeted,
first-red, green, removal-proof and restored-green logs are collected under
`/mnt/HC_Volume_105783934/dev-cache/opencode-tmp/fleet-ui-real-final/out`.
`git diff --check` and `node --check` on the combined acceptance scripts passed.
The disposable VM was deleted and its slug was confirmed absent.

VM preparation used a checksum-verified Electron v31.7.7 binary, Playwright's
Chromium system dependencies, and `libgtk-3-0t64 libgdk-pixbuf-2.0-0`. Only the
disposable test process ignores the generated fixture certificate; the download
helper's HTTP reader trusts that one fixture CA. No production trust setting,
application CSP or paired credential was changed.

## Outstanding combined/installed gates

- Production registration from `2aaf97ee`: verified tool invocation/capture,
  receipt central-edge reconciliation/assignment, principal and auth/enrollment
  epoch adapters, private-route auth/upgrade/CORS/log order and cleanup lifecycle.
  Test-only composition is not evidence that these production paths are wired.
  Committed index history was rechecked before handoff; no sibling production
  registration beyond the supplied core commit was available.
- The core-owned wiring-test failure above must be resolved before claiming a
  green combined full gate. No production-registration substitute was authored.
- Installed actual provider/OpenCode extraction and delivery, real paired auth,
  installed disconnect/reconnect, and macOS/Windows native Reveal.
- Delivery B integration (review/fix, fixture activation, independent seeded
  verification and completion notification uncertainty) is not claimed here.
- Matched signed desktop/server/plugin/schema/fixture manifest and full founder
  A/B plus isolated G1–G8 acceptance remain separate from this module candidate.

All heavy checks run on a disposable `dev-mantaui-fleet-real-*` Freestyle VM;
no production files, credentials, runtime, jobs, targets or VMs are mounted.
