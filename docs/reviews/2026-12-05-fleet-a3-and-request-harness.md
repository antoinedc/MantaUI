# Fleet A3 (stale request read) and the request browser harness

## A3: no outcome sentence from a loading, failed or stale request read

Spec `2026-12-05-fleet-layout-and-chat-cleanup.md` §4: "Loading, unsupported, failed or stale reads draw nothing extra and add no banner."
The request client keeps the last rows when a refresh fails and flags them `stale` (`client.ts`, unchanged: its own test pins that);
`FleetPage` ignored the flag and folded those rows into outcome sentences. Now `currentFleetRequests`
(`src/renderer/requests/fleetRequests.ts`) returns rows only from a read that is not loading, errored, stale or unsupported.
Decisions never read requests, so they are unaffected.

Regression: `FleetLayout.test.tsx` "A3/A7: no outcome while the request read is loading, and none once a read that had succeeded fails to
refresh; the decision never waits on it" (also checks that the next good read brings the sentences back, and that Review still works).
It failed first on exactly the stale case (2 sentences drawn, 0 expected); the loading half already held.

## The request browser harness (`tests/requests/`)

Confirmed broken at `a1e35ab6`: `npx vite build --config tests/requests/vite.config.mjs` failed with
`Could not resolve "../../src/renderer/requests/RequestsChat" from "tests/requests/harness.tsx"`, and `prove.mjs` stopped at a mutation anchored
on the deleted `RequestsSection`. `check.mjs` / `realServer.check.mjs` asserted removed UI (request cards, Details, history, "Retained
requests", tracking banners). No removed UI was restored; the harness now drives the approved page:

- `harness.tsx`: the real `FleetPage` on a synthetic box (one project with a block, one running task, one decision) and the real `ChatPanel`
  (reply, a request-linked running job card and a request-linked result card). In mock mode the page clock is pinned with the renderer's
  `videoRenderNow` seam because the recorded wire rows are dated 2027-01.
- `check.mjs` (Electron, production-style CSP, recorded wire): decision card above the project; ONE outcome per project; private mockup
  opens, isolation, native Escape and focus return; a revised ask drops its old answer and the project's sentence becomes the other request's
  with its Download (exact bytes, Reveal); a later revised answer opens revision 2; a refresh that fails after a good read draws no
  outcome and no banner while the decision stays; chat shows no request card/quote/status/control, keeps its job cards with Open session, makes
  no `requests:conversation` read and no read outside capabilities/list/viewer-status.
- `realServer.check.mjs`: the same on the real HTTPS core (real RPC wrapper, SQLite, artifact routes, production preload/IPC); auth revocation
  now ends in "no outcome, decision still there". `realServer.mjs` files its milestone report before the answers (so Fleet's sentence is an
  answer's) and reports the CSV answer first (so the mockup's answer is the newest at first).
- `prove.mjs`: stale anchors replaced (RequestsSection, RequestOutput, RequestsChat, RequestDetails, `q.pages`) by A3's gate, the Projects-only
  read, the 7-day window, the download bridge, the expired-artifact link rule and the chat job-card (`BackgroundCards`) behaviours.

Recipe (throwaway VM; Electron needs its binary downloaded explicitly and `xvfb`, `libgtk-3-0t64`, `libgdk-pixbuf-2.0-0`):

```sh
npm ci && npm run build
npx esbuild src/main/requestDownload.ts --bundle --platform=node --format=esm --outfile=out/request-download.mjs
npx esbuild src/main/requestViewerPolicy.ts --bundle --platform=node --format=esm --outfile=out/request-policy.mjs
npx esbuild src/renderer/requests/fixtures.test-support.ts --bundle --platform=node --format=esm --outfile=out/request-fixtures.mjs
npx vite build --config tests/requests/vite.config.mjs
xvfb-run -a node tests/requests/check.mjs
xvfb-run -a node --import ./scripts/testSandbox.mjs tests/requests/realServer.check.mjs
node tests/requests/prove.mjs
```

Not covered here (unchanged, not run): `package.check.mjs` (needs an unpacked Linux package).
