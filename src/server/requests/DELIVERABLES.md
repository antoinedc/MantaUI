# Immutable delivery integration seam

This module starts at `bb26a913`. It is not a standalone pilot.
`artifactsIntegration.mjs` now composes these modules with the core backend
from `9f34b94f`; `index.mjs` registers that composition. Renderer, handoff and
deployment/fixture tools remain owned by their integration workers.
This registrar serves artifact receipts; it does not implement
`requests:target-view` or pretend a captured build is a currently serving
fixture. The fixture worker still needs its fixed, live-manifest-checked reader
and target-generation binding from spec §10.1 before B can pass.

## Registered core composition

`registerRequestArtifacts()` in `artifactsIntegration.mjs` is installed once by
the server entry. It consumes the existing core engine, OpenCode message reader,
auth engine, registered-project reader and trusted public base URL. It registers
only `artifacts`, preserving any independently registered `delivery` adapter.

- The ordinary-session receipt stays unassigned until the core extractor binds
  it. Resolve hydrates the private store assignment only after the central
  `receiptForRequest()` membership proof. A bound child's source comes from its
  durable own-attempt context, never a parent/session-name guess. Completed
  tool calls may replay only a previously captured producer call.
- The immutable central registration excludes mutable assignment/availability.
  The narrow `updateReceiptAvailability()` writer updates observation/watermark
  without altering the dedupe hash, source or saved finding. Reads overlay that
  availability onto retained answers. Filesystem fractional expiry is rounded
  down to the core's integer-millisecond timestamp contract.
- Auth exposes `principalFor(authorization)` and `credentialEpoch(deviceId)`
  references from its existing device registry, not tokens. Viewer status gets
  that request's authenticated principal via the existing RPC validator and
  serializer. No global mutable "current principal" or new ACL exists.
- Engine enrollment commits synchronously notify the artifact adapter, so
  disable/re-enable within one clock millisecond cannot revive an earlier
  ticket. No persistent epoch is needed: tickets die on restart.
- `beforeAuth()` handles only exact ticket GETs and denies ticket preflights
  before generic OPTIONS. Normal resolve/content/status stay behind auth and
  the upgrade gate. `tools()` is the shared real file/page HTTP handler; both
  tool twins' message/call context reaches capture, and failures are awaited.
- The server runs cleanup at boot/every five minutes and disposes the private
  store/ticket maps at exit. No renderer, consent, handoff or fixture behavior
  is introduced by this composition.

Authenticated client/desktop seam: continue using existing `requests:*` RPC.
POST resolve with `{projectSlug,requestRevision,historical?}`; treat returned
`contentPath` as a same-box authenticated attachment path. The ticket URL is
only for the isolated host, never model context/logs. Stop invalidates **all**
versions belonging to the current publication identity; republishing after
stop starts a distinct identity. Historical access is explicit even for a
superseded answer on the same request revision.

`index.mjs` has no generic HTTP access logger, and the private handler logs only
safe literals. Generated Caddy vhosts currently have no access-log directive.
This does not prove a user's external proxy/error/debug logging configuration:
that remains a deployment verification seam. Do not enable capability viewing
through an externally logged path without checking redaction there.

## Register once

`registerDeliverables(options)` from `deliverableCapture.mjs` returns:

- `captureHooks`: pass as `deliveryCapture` to `pushArtifact`, `registerPage`
  and `unregisterPage` options. These concrete functions capture before copying
  into the mutable mailbox/page registry, and copy **the captured bytes**, not
  a second read of the original source. Non-pilot calls return null from the
  verifier and preserve existing behavior. Media pushes are not request outputs.
- `handle(req,res)`: returns true when handled. Authenticated POST resolve and
  GET content use the normative `/api/requests/:id/artifacts/:receiptId/*`
  paths. All content responses are attachments; HTML also carries the private
  CSP. No raw filesystem paths are returned.
- `viewerStatus({request,viewId}, principal)`: wire behind authenticated
  `requests:viewer-status`. Status contains no ticket. Scope is checked again;
  an iframe's messages/load event are never authority.
- `store.assign(receiptId, RequestRef, revision)`: trusted extraction binding
  for an initially unassigned ordinary receipt, once only. Bound attempts must
  already carry their verified request at capture. Never expose this writer
  as a model/client route. `store.get` is internal metadata, NOT a wire shape.
- `sweep()`: call at boot and on the existing five-minute cleanup lifecycle;
  await/report failures. Removes expired/stopped bytes/stages, not metadata.
- `dispose()`: discard all RAM-only tickets and close the isolated receipt DB.

Required adapters (no safe default that guesses authority):

| Adapter | Contract |
|---|---|
| `verifyInvocation({tool,input,sessionID,messageID,callID})` | Verify actual tool name, running call, all original inputs and producer/attempt/execution/source binding. Return **null only for positively untracked work**, throw on unavailable/uncertain provenance. Else return `{producer,request,requestRevision}`. No model-selected request IDs. `input` is `{path,ttlHours,notify:boolean}` for file and `{subdomain,filePath,ttlHours}` for page; normalize the original omitted notify to false when matching the wire, never omit a supplied input. |
| `onReceipt(receipt)` | Durable idempotent central edge write keyed by receipt ID, also called with state `stopped` on source invalidation. Update availability/watermark and the existing coalesced Fleet hint without duplicating evidence. Pending receipts are not answer success. Keep original producer; association with a parent's finding never rewrites it. Callback is awaited; errors propagate even when mutable registration succeeded. Replaying the same call retries this edge with the same receipt. |
| `authenticate(req)` | Existing bearer gate, returns null or `{epoch:string,principalId?:string}`. References only: never return/store a raw login token. |
| `getAuthEpoch(principal)` | Current credential epoch/reference for this ticket's original principal, re-read at ticket use. Revocation/rotation must change it. With no per-device gate, use only the box-auth epoch, not an invented device ACL. |
| `authorizeReceipt({principal,request,requestRevision,receiptId,historical,receipt})` | Prove registered project/request and retained answer **or journal** receipt membership. Return `{allowed:true,currentRevision,selected:boolean,enabled:boolean,scopeEpoch:string}`. Current `selected` comes from accepted answer/revision/build evidence, never timestamp/name. `scopeEpoch` changes on EVERY enrollment disable, including disable/re-enable between reads. Wrong scope returns denied (no foreign names). Retained byte reads work while off; viewers do not. |
| `getBaseUrl()` | Trusted box base URL, never request Host/forwarded headers. HTTPS produces tickets; HTTP/absent URL leaves viewer null but keeps download/finding. Client capability explains unsupported interactive viewing. |

The entry worker must forward the added `messageID` and `callID` from both
tool bodies into the concrete hooks. `pushArtifact` already receives
`messageID`; its existing route must additionally forward `callID`.
`registerPage` needs both. The V1/V2 tool twins now send them. An older runtime
without actual call context is not silently treated as a tracked receipt.
Catch rejected file/page hook awaits at those tool-facing entry routes (class 2),
including a failed central edge after mutable registration. Return the failure;
do not leave the HTTP response hanging or report the action as fully captured.

## Auth / upgrade / logging order

Import `isPrivateDeliveryView` and `redactDeliveryUrl` from
`deliverableRoutes.mjs`. Only the exact **GET** `/api/requests/view/<43-char
base64url-ticket>` (no query or suffix) is auth/upgrade exempt; content,
resolve, viewer-status and all other request APIs remain authenticated. Route
the ticket handler before ordinary gates, with no redirects, cookies or CORS
grants. Invalid/expired tickets return identical metadata-free sandboxed HTML.
The handler strips inherited `Access-Control-*`/`Set-Cookie` headers (the current
entry sets wildcard API CORS). Dispatch before the generic OPTIONS response too,
so a ticket preflight cannot inherit that response's CORS grant.

Apply `redactDeliveryUrl` **before** access/diagnostic/proxy logs, including
invalid tickets and upstream error paths. This module never logs a ticket URL.
The reverse proxy needs the same redaction/no-log rule; exporting a redactor
cannot configure an external proxy. Do not write ticket URLs to model context,
transcript, persistent status, notifications or telemetry.

Tickets: random 256-bit bearer capability, hash-keyed RAM map; exact receipt
digest, request/revision/history, auth and enrollment epochs; max 60 seconds
and never beyond artifact expiry. Retries may read until expiry. Restart
discards them. Disabled, revised-current, stopped, changed or revoked reads
fail; an explicitly historical ticket does not become current. Status records
are bounded and retained briefly so expiry can be explained outside the frame.

## Remaining desktop boundary (not implemented in this worker)

Use the existing isolated viewer host with HTTPS iframe `sandbox="allow-scripts"`
only and descriptive title. The server CSP is the exact normative opaque,
no-network policy. It does NOT stop same-frame self-navigation by itself:
desktop host navigation interception must deny ALL navigation out of this
ticket document, including same-frame changes, popups and external delegation.
No preload/node integration, postMessage bridge, Blob/srcdoc or app CSP widening.
The host owns loading/deadline/error/Retry, unmount-on-revocation and the visible
sandbox/no-network label. Expiry cannot erase bytes already read.

Download bridge must accept only a validated same-box request content route,
not an arbitrary URL/path. Preserve destination confirmation/Reveal and
collision-safe filenames. This server slice tests exact attachment bytes, not
writing into the user's Downloads folder or that bridge's UI feedback.
On a failed save, do not claim the server source still exists unless it was
rechecked; an expired/missing request snapshot is not the old mutable mailbox.

## Recovery and verification

Separate private lazy SQLite + receipt-ID byte files under
`statePath("requests","deliverables")`. Calls dedupe on producer call and
canonical tool/input hash. Snapshot uses the shared safe opened-file policy,
streamed hash/copy, synced stage and rename before ready registration. Digest
is persisted before rename: a crash just after rename recovers that exact
snapshot without consulting a deleted/changed source. Incomplete copies remain
pending; a changed original cannot be silently recaptured as the old version.
Page publication identity is persisted before mutable registration so stop
also invalidates a receipt whose registry acknowledgement was lost.

Targeted tests: `node --import ./scripts/testSandbox.mjs --test
src/server/requests/deliver*.test.mjs src/server/outbox.test.mjs
src/server/servePage.test.mjs scripts/opencode-v2/deliverable-tools.test.mjs
scripts/opencode-v2/plugin-pack.test.mjs`.

VM browser gate: `node --import ./scripts/testSandbox.mjs
scripts/opencode-v2/deliverables.browser.mjs` (Playwright Chromium and openssl).
Runs a synthetic HTTPS server with the real renderer's frame-src policy:
clicks sorting and confirmation inside a sandboxed ticket frame, checks exact
download bytes and denied parent/storage/fetch/image/popup access. It is not
an installed Electron/real-auth/proxy/upgrade test or full G7/A/B acceptance.
