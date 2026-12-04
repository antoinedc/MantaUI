# Request pilot desktop integration

Base: `bb26a913`. Design imported **only** from `3631f787`:
`docs/screens/fleet-requests/{contract.md,mockup.html,check.mjs}`.
No server, shared API/type definition, dependency, permission or production data change.

## Consumption seams

- `src/renderer/requests/` consumes normative §8 over authenticated `/rpc`:
  `requests:capabilities`, `list`, `conversation`, `detail`, `history`, `evidence`,
  `enroll`, `retry`, `viewer-status`, `target-view`. REST artifact resolve is
  `POST /api/requests/:id/artifacts/:receiptId/resolve`.
- Requests remain independent of transcripts, jobs and project summary refresh.
  Fleet and chat share one box/connection/projection fence; row record revision
  and delivery order cannot move backward. Opened list pages are rebuilt against
  the new head's signed cursors and committed together on refresh. Earlier
  connection/scope replies cannot replace current data. Failed refreshes keep
  the previous report. One `agentFleet` subscription, existing resync/connection
  signals, activation and the visible 30-second backstop drive reads.
- The conversation menu offers enrollment for ordinary windows and the lead's
  own conversation, not specialist/routine/read-only job views. **Server
  enrollment validation remains authoritative** for internal/subagent/live-work
  exclusions. Selection comes from existing `agents:projects`, never paths or
  user-entered IDs. Failed mutations retry the same mutation ID. A successful
  receipt remembers the project locally; on/off is still read from the box.
- Gap in the wire: an empty `RequestRead` has no enrollment/project metadata.
  The desktop remembers only the project of a positively accepted enrollment
  receipt; after local storage loss it offers project selection again and the
  server must enforce the specified no-retarget refusal. No enrollment-list or
  eligibility channel has been invented. A `not_enrolled` conversation refusal
  leaves ordinary chat quiet, with enrollment still accessible in its menu.
- Chat annotations use the exact source session/message/span, with no nearest
  reply/title/sole-request matching. Original messages and composer are kept.
  Unloaded source records have a separate retained-requests disclosure.
- Current-revision findings/files stay together; a revision-pending request has
  no default old artifact action. History actions explicitly set `historical`.
  Dedicated history/evidence channels are used because §8 doesn't name the
  detail response's embedded page fields. Stale cursors never append mixed pages.
- Correlated primary work cards are suppressed only for issued attempt job IDs
  or exact `requestTracking.request` on jobs/result parts matching a loaded
  request. Server owners must retain that binding on completion metadata; no
  inference from parent IDs or names is used. Unrelated work stays unchanged.
- Delivery headlines consume server-owned phase/consequence, never job success
  or HTTP status. Test target wording stays qualified. Checked times must come
  from the recorded consequence/evidence, not `asOf`/row update time. The UI
  distinguishes source, observation, recording and read times. Notification
  acceptance says router acceptance, not device receipt; unknown delivery is
  visible and has no resend button.

## Desktop byte/viewer bridge

- `src/main/requestDownload.ts`, preload `downloadRequestFile` and literal IPC
  `requests:download` are desktop-only; the shared `Api` is untouched. Main
  reads the current pairing credentials. It validates exact request/receipt,
  project, numeric revision, historical bit and content route; refuses extra or
  duplicate parameters, foreign origins, redirects and mutable-path fallback.
  Bytes are bounded to 25 MiB, length/SHA-256 checked, then saved with exclusive
  collision-safe file creation. Success returns the actual full local path.
  The UI names the actual destination and awaits Reveal; errors remain visible.
- `requestViewerGuard` advertises this desktop's host protection. The renderer
  uses a same-box **HTTPS** ticket URL, no bearer query, Blob, srcdoc or content
  messaging. The titled iframe has only `sandbox="allow-scripts"` and
  `referrerPolicy="no-referrer"`. No app CSP was widened.
- Authenticated viewer-status polls once/second for at most 10 seconds during
  initial load. Failure unmounts the frame and offers fresh resolve. Off,
  current revision change and updated unavailable receipts invalidate the open
  host. Expiry is not a promise to erase already delivered bytes.
- `installRequestViewerGuard` denies ticket self/navigation/redirects. Native
  desktop Escape is relayed by `onRequestViewerEscape`, because a key pressed
  inside an opaque frame doesn't bubble to the dialog's document. This is a
  trusted OS-key signal, **not an artifact postMessage bridge**. Normal document
  keyboard/focus behavior remains native.
- Server owners still own ticket creation, content response sandbox/CSP,
  membership/expiry/auth-epoch enforcement, source revocation and log redaction.
  The client cannot substitute for those checks.

## Verification and release boundary

The initial read-fence/version checks failed on the missing guards; the Fleet
integration test failed before the section was wired. Mutation proof removes
each covered behavior, observes its regression test fail, restores it and runs
that test green. Tests and desktop captures use only synthetic, isolated wire
responses and temporary files. Nothing was connected to the founder's runtime,
credentials, jobs or project stores.

### Commands already observed on Freestyle

- `npx vitest run src/renderer/requests/ src/main/requestDownload.test.ts src/main/requestViewerPolicy.test.ts`: 6 files, 17 tests passed.
- `npx tsc --noEmit -p tsconfig.web.json` and `npx tsc --noEmit -p tsconfig.node.json`: passed.
- `node tests/requests/prove.mjs`: all 17 behavior mutations failed their
  targeted test with the change removed and passed after restoration, including
  trusted desktop Escape. Run exited 0.
- `npm run typecheck`: exited 0 (node, web and server TypeScript plus ESLint).
- `npm test`: exited 0; Vitest 355 files / 6,832 tests passed, 8 skipped; node:test 10,641 passed,
  47 skipped, 0 failed. These are the existing completed full-gate results,
  not a second run. Subsequent desktop-only test harness additions are targeted.
- `npx vite build --config tests/requests/vite.config.mjs`: passed, isolates the
  real components with recorded wire fixtures. No production demo records.
- Desktop launch prerequisites were not initially present on Freestyle:
  automatic Electron installation returned without a usable binary; an explicit
  v31.7.7 download verified against its package checksum supplied the binary,
  then the loader reported missing `libgdk_pixbuf-2.0.so.0`. These failures are
  environment/launch failures, **not** passing desktop interaction checks.
- After installing `libgtk-3-0t64` and `libgdk-pixbuf-2.0-0` **only on the
  disposable VM**, Electron v31.7.7 launched. `xvfb-run -a node
  tests/requests/check.mjs` then passed at 390 and 1280 pixels: private mockup
  confirmation; revision pending/history followed by opening and confirming the
  new revision-2 private mockup; unchanged CSV finding; exact on-disk CSV bytes,
  collision-safe saved destination and Reveal bridge invocation; native Escape
  and focus restoration; retained IDs/rows across reconnect, refresh failure
  and tracking off; no horizontal overflow. Remote fetch/image, parent storage,
  popup, preload access and self-navigation were also refused.
- Root cause of the earlier Escape test failure: CDP `Page.keyboard` did not
  emit Electron's `before-input-event` for the focused opaque child frame. The
  trace showed the trusted viewer registration arrived but no desktop key.
  Using `webContents.sendInputEvent` with the window focused reached the real
  desktop key handler and closed the dialog, restoring the opener's focus.
  No application change was needed. The test now asserts the native key was
  observed instead of silently substituting a Close-button click.
- Reviewed narrow/wide captures. The isolated chat harness initially omitted
  the app's themed background; its root now uses the existing `bg-bg text-text`
  classes so the dark capture tests the intended foreground/background pair.
  This is test-only; the real ChatPanel already has its themed background.
- Final targeted run: `npx vite build --config tests/requests/vite.config.mjs`
  followed by `xvfb-run -a node tests/requests/check.mjs` exited 0 with explicit
  `PASS 390` and `PASS 1280` results. Final screenshots were collected and
  inspected. `node --check` passed for the desktop harness scripts, and
  `git diff --check` was clean. No full check was relaunched after collecting
  the completed gate; only the affected desktop harness was rerun while fixing
  its input delivery and themed test shell.
- The prepared disposable VM and all three existing gate/proof/desktop VMs
  were confirmed absent after cleanup. No production VM/snapshot was touched.

Artifacts collected under
`/mnt/HC_Volume_105783934/dev-cache/opencode-tmp/fleet-ui-desktop-final-artifacts/out`;
completed full-gate and regression-proof logs are in sibling
`fleet-ui-full-gate/out` and `fleet-ui-proof-final/out` directories.

The standalone desktop harness is `tests/requests/check.mjs`; it consumes the
real React components and main download/navigation helpers, not the design
mockup. `tests/requests/prove.mjs` contains repeatable take-the-change-out checks.

Still separate installed-candidate gates: matched signed desktop/server/plugin/
schema/fixture manifest; real registered enrollment and provider extraction;
child receipt provenance; server ticket/scope/auth-revocation negatives; true
macOS/Windows OS Reveal; fixture review/fix/activation/independent verifier;
notification transport uncertainty; founder scripts A and B on one installed,
already signed-in candidate. The spec supplies the candidate manifest's fields
but no diagnostics RPC contract; no guessed diagnostics endpoint is added here.
No full A/B, G1–G8, installation or production-working claim follows from client
tests or screenshots. No merge, push, release or deploy was performed.
