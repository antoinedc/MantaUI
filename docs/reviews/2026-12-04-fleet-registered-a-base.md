# Registered UAT A integration base

Branch: `dev/fleet-v5-desktop-integration`.

## Assembly and ownership

The existing desktop/module candidate and exact-binding guard `279cb675` remain
in ancestry. Imported **only** the missing registration and its verification
notes, with no conflict resolution or duplicate core/artifact picks:

| Source | Candidate pick |
|---|---|
| `ebc39446b7b963552241f3376c3254c2f0ea934a` | `53c9688b` |
| `66d6ae940c55f0090d6fa3dbad0d315b1227b26f` | `34ffd1e9` |

The earlier core `9f34b94f`, receipt store `183c378a` and artifact slice
`2852f316` were already present as equivalent cherry-picks. The registration
worker's conventional dependency ordering does not replace the stronger
`279cb675` checks: exact startup bindings and real suggestion/request dispatcher
coverage are retained. The restored truthful error-body section boundary and
the worker's registered HTTP/wiring tests are also retained, not loosened.

No new production server, renderer, preload, permission, agent or notification
logic is introduced by this acceptance round. No release, upload, merge or live
deployment was performed. B/delivery and later attribution work are deliberately
not folded into this base.

## Real registered acceptance

`tests/requests/realServer.mjs` now uses the committed
`registerRequestArtifacts`, `createAuthEngine`, real device registry,
`buildHandlers`/RPC serializer, normal request router, real file-tool routes and
the real outbox collector. Its earlier custom receipt-authorization and viewer
adapters have been removed. HTTPS is loopback-only, using a generated test CA.

OpenCode timeline/tool-call records, model attribution outputs, ordinary-chat
classification and the registered fixture project are synthetic. Request rows,
receipt identity, immutable bytes, hashes, source times, membership checks,
private tickets, auth epochs, enrollment epochs and HTTP responses are produced
by the real modules. No request response or global browser fetch is mocked.
This is registered-module integration in an isolated HTTPS host, not a launch
of the entire `src/server/index.mjs` process. Startup ordering is covered by the
retained wiring tests; live startup/pairing and background-loop lifecycle remain
installed-runtime gates.

The Electron host loads the **production-built preload**, not the earlier
minimal substitute. The renderer invokes the real `requests:download` IPC;
its main handler calls the production download helper with synthetic paired
credentials and a temporary Downloads directory. Node trusts only the generated
test CA. Reveal is observed through its actual preload/IPC channel and exact
saved path; no claim is made that Finder/Explorer opened inside a headless VM.

`realServer.check.mjs` verifies:

- Actual authenticated enrollment and ordinary prompt RPC admission; accepted
  but undelivered input does not create a request.
- Two overlapping asks, zero jobs, private v1 HTML and working inline controls.
- Direct native IPC CSV saving, exact `Alpha,10 / Beta,30 / Alpha,5` bytes,
  collision-safe `rows (1).csv`, destination and Reveal, with the same-chat
  finding that Alpha has two rows and Beta one.
- Same-name HTML revision isolation: no default old action while pending;
  old current resolve/ticket denied; matching v2 controls work with total 45;
  explicit historical v1 remains usable and CSV/finding remain unchanged.
- No preload in untrusted HTML, host interception of same-frame navigation,
  native Escape and stable keyboard exit.
- Durable store/engine restart and reconnect preserve IDs, source times,
  answer and receipt digests without another accepted extraction; chat recovers
  the revised source through its retained-requests disclosure.
- Actual nested journal summary/digest, and no horizontal overflow at 390/1280.
- Unauthenticated content and wrong-request receipt access denied; tracking off
  revokes viewers but retains byte reads; quick off/on cannot revive a ticket;
  exact private ticket GET works through the upgrade gate.
- Real auth revocation kills old tickets/content, keeps retained finding visible
  with refresh failure, and prevents a new private frame from opening.

The registered receipt-edge negative control fails at the **real file HTTP
action** with `404 Artifact not found` if its central registration is removed.
That is earlier and safer than the initially predicted missing-answer failure.
The production module is restored after the control; no guard is bypassed.

## Packaging and installer boundary

- `npm run build` produced the actual desktop main/preload/renderer bundles.
- `electron-builder --linux --dir --publish never` built an unsigned Linux
  directory package. Only the production `out/main`, `out/preload` and
  `out/renderer` directories were present during packaging; acceptance bundles,
  logs and synthetic data were kept outside the package.
- `tests/requests/package.check.mjs` launched the actual packaged executable
  with isolated HOME/XDG/user-data. It rendered onboarding without page errors,
  reported `app.isPackaged`, exposed the production download preload, and its
  ASAR contained the main navigation guard/IPC and no test fixture bundle.
- Removing the packaged viewer bridge contract made that smoke test fail its
  assertion; restoring the exact ASAR returned green. An earlier smoke helper
  used dynamic imports inside Playwright's VM evaluator, which that evaluator
  does not support. ASAR inspection now runs in the parent via the already
  installed electron-builder ASAR library. No product code was changed for it.
- `scripts/release/pack.mjs --arch x64 --out .candidate-pack` built the real
  self-contained server tarball with pinned OpenCode and production dependencies.
  The manifest SHA-256 verified. Extracted Node **24.19.0** loaded the packaged
  registration and opened/closed an isolated SQLite store. The packer cleans
  `.stage` on success; the smoke therefore reads the extracted verified tarball,
  not that removed intermediate directory.
- Test packages were stamped with assembly source `34ffd1e9`; this final
  acceptance-only commit does not change packaged production bytes. These are
  verification artifacts, not published releases or signed candidate manifests.

Targeted Node coverage (registration, both overlapping wiring guards,
installer and pack tests): **356 passed, zero skipped/failed**.
Exact command: `node --import ./scripts/testSandbox.mjs --test
src/server/agentSuggestions.test.mjs src/server/errorBodyContract.test.mjs
src/server/requests/artifactsHttp.test.mjs scripts/install.test.mjs
scripts/release/pack.test.mjs`.

Browser acceptance commands after installing the locked dependencies:

```sh
npm run build
npx esbuild src/main/requestDownload.ts --bundle --platform=node --format=esm --outfile=out/request-download.mjs
npx esbuild src/main/requestViewerPolicy.ts --bundle --platform=node --format=esm --outfile=out/request-policy.mjs
npx vite build --config tests/requests/vite.config.mjs
xvfb-run -a node --import ./scripts/testSandbox.mjs tests/requests/realServer.check.mjs
```

The host requires Electron's installed Linux binary and system libraries. Before
directory packaging, retain only the three production build directories under
`out` (move test bundles/evidence elsewhere), then run:

```sh
npx electron-builder --linux --dir --publish never
xvfb-run -a node --import ./scripts/testSandbox.mjs tests/requests/package.check.mjs
```

## What remains, and who needs to do it

**Engineering/CI, not founder-only:** macOS signing/notarization and Windows
installer/native Reveal; signed update installation and rollback; external
proxy ticket-log policy; full server-entry startup/real pairing and live
OpenCode/provider attribution; delivery B's
review/fix/activation/independent verifier; matched signed component manifest.
No successful local package build substitutes for these gates.

**Truly founder-only:** on the founder's existing signed-in installation,
repeat the natural-language A asks/revision and confirm the outputs answer the
intended asks and are usable. The founder must make any actual consent choice
and confirm visibility of saved files/native Reveal on their own computer.
No crash, corrupt-state, prune, destructive revocation or runtime restart test
is to be run against that installation. All such fault checks here are isolated.

Use the final integration commit on this branch as the base for B and later
attribution commits, not the older module-only report's unregistered boundary.
