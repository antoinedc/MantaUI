# Per-target release detail (iOS, desktop, Windows, website, gateway)

Read this on demand: mac/win/web/gateway deploys, desktop update feed, update checks. Moved out of the root AGENTS.md with the text unchanged.

<!-- from "## Release & CD pipeline — TAG-DRIVEN, one manual step" -->

### iOS (`ios-v*`) — Codemagic

Full detail in "## iOS release / TestFlight". Summary: build+sign+notarize on a
Codemagic M2 runner, upload to TestFlight via the ASC API key integration
(`APS Key`). Signing gotcha: the account caps at 2 distribution certs per type;
when maxed, the build's fresh-key `create` 409s and it can't find a usable cert
→ archive fails "requires a provisioning profile". Fix: revoke stale certs via
the ASC API (`scripts/release/asc.mjs` signs the JWT: `node
scripts/release/asc.mjs api DELETE /v1/certificates/<id>` frees a slot).

Trigger chain: a version bump merged to `main` makes `ios-release-tag.yml`
create `ios-v<MARKETING_VERSION>` and then CALL `codemagic-ios-trigger.yml`
directly. The direct call is mandatory — GitHub creates no workflow run for a
ref pushed with `GITHUB_TOKEN`, so that workflow's own tag-push trigger only
ever covers a human `git push ios-v*`. Codemagic's own tag webhook is a third,
unreliable path (it caught 1.0.12/1.0.13 within ~90s but dropped 1.0.10
entirely) — treat it as a bonus, never the plan.

### Desktop (`mac-v*`) — Codemagic + self-hosted publish

`codemagic.yaml` `mac-desktop`. Runs `electron-vite build` → `electron-builder
--mac`. Key facts, each a hard-won fix (do not regress):

- **arm64 ONLY** (`electron-builder.yml` `mac.target.arch: [arm64]`) — halves
  build + (if on) notarization time. Re-add `x64` only if an Intel tester needs it.
- **BOTH a `dmg` AND a `zip` are built, and the ZIP is the one auto-update
  needs.** The DMG is the human download; electron-updater cannot install from
  it. Its macOS path hands the update to Squirrel.Mac, which only accepts a
  zipped `.app`: `MacUpdater` resolves the artifact with
  `findFile(files, "zip", ["pkg", "dmg"])` — **dmg is on the EXCLUDED list, not
  a fallback** — and throws `ERR_UPDATER_ZIP_FILE_NOT_FOUND` when the feed has
  none. `latest-mac.yml` shipped DMG-only from the start, so **every download
  attempt on every Mac threw instantly and desktop auto-update never worked at
  all**, from 0.0.x through 0.0.35. It was invisible because the message
  contains no `checksum`/`signature`/permission keyword, so
  `src/shared/updateError.mjs` classified it "transient" and swallowed it —
  the same silence as the 0.0.13/0.0.14 checksum bug, a different cause, and it
  hid *behind* that fix (a correct digest for an artifact the updater refuses to
  read still installs nothing). Consequences while it was broken: `update-
  downloaded` never fired, so the sidebar update dot and About's "Restart to
  update" strip were both unreachable on macOS. Three guards now exist —
  a `"feed"` class in the classifier (checked BEFORE integrity, because the real
  message embeds the file list JSON and therefore contains the substring
  `sha512`), a codemagic step that fails the build if the feed lists no `.zip`,
  and a warning in `publish.sh`. **Do not drop the `zip` target to save build
  time.** It is packed from the already-notarized `.app` and is not rewritten
  afterwards (unlike the DMG, which the staple step rewrites — hence
  `restamp-update-feed.mjs`), so its feed digest is correct as written and it
  needs no separate notarization pass. It is uploaded to the update feed dir
  only, never to `downloads/`.
- **node-gyp needs `distutils`** — the runner's Python 3.12 removed it from
  stdlib; the "Provide distutils" step `pip install "setuptools<81"` before
  `npm ci` (electron-builder rebuilds native `node-pty`, which the DESKTOP app
  doesn't even use — it's a `src/server/` dep — but the rebuild still runs).
- **Signing via Codemagic `keychain` CLI, NOT electron-builder's own import.**
  The "Import Developer ID cert into a Codemagic keychain" step does `keychain
  initialize` + `keychain add-certificates`. Letting electron-builder import the
  `.p12` into its own temp keychain made `codesign` HANG forever waiting on a
  GUI unlock that never comes on CI (build stalled right after "signing …
  Manta UI.app"). After the keychain step, CSC_LINK/CSC_KEY_PASSWORD are
  UNSET so electron-builder auto-discovers the "Developer ID Application"
  identity (`mac.identity`) from that keychain.
- **NOTARIZATION IS ON** (`mac.notarize: true`). It is notarized TWICE, and both
  passes are required: electron-builder notarizes + staples the **.app** inside
  the bundle, and a separate workflow step signs, notarizes and staples the
  **outer .dmg** — an un-notarized DMG fails Gatekeeper on download
  ("source=no usable signature") even when the app inside it is fine. A "Verify
  notarization" step gates the publish. electron-builder 25 reads the team id
  from the `APPLE_TEAM_ID` env var — do NOT use `notarize.teamId`, it warns +
  stalls; `APPLE_ID`/`APPLE_APP_SPECIFIC_PASSWORD`/`APPLE_TEAM_ID` live in the
  Codemagic `mantaui` env group. A LOCAL `electron-builder --mac` with no
  credentials will fail the notarize step — override with
  `-c.mac.notarize=false` for a signed-only local build. (Historical: this was
  OFF during the beta because the notarization queue added 20-40 min of
  unpredictable latency and testers right-click → Open'd instead.)
- **Publish to prod** (`Publish to mantaui.com` step): scp's the DMG +
  `latest-mac.yml` to `/var/www/mantaui/{updates,downloads}` and refreshes
  `Manta-latest.dmg` (arm64 preferred). Gated on `PROD_SSH_KEY` (base64 SSH key
  in the Codemagic `mantaui` group) — no key → step no-ops and the DMG is only
  in Codemagic artifacts. Public download: **https://mantaui.com/downloads/Manta-latest.dmg**;
  electron-updater feed: `https://mantaui.com/updates/latest-mac.yml`.
- **Codemagic env group is named `mantaui`** (single group holds CSC_LINK,
  CSC_KEY_PASSWORD, APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD, APPLE_TEAM_ID,
  PROD_SSH_KEY). `codemagic.yaml` references it by that exact name — a mismatch
  fails instantly with "unknown variable group(s)".
- Desktop bundle id + icon: `appId: com.antoinedc.mantaui` (aligned with iOS,
  `electron-builder.yml` + `app.setAppUserModelId`). Icon is the navy-square
  manta mark (`assets/icon.icns` + `assets/icons/*.png`, regenerated from the
  iOS AppIcon).

### Checking for updates — two independent systems, one button

The desktop app and the box update themselves through **completely separate
mechanisms with separate manifests**, and conflating them is the main way to get
lost here:

| | Desktop app | Box server |
|---|---|---|
| Mechanism | electron-updater (Squirrel.Mac / NSIS) | `scripts/self-update.sh` |
| Manifest | `updates/latest-mac.yml` (per-platform) | `updates/server.json` (detect) + `releases/manta-latest.txt` (apply) |
| Compares | app version vs feed version | version (detect) / **git commit** (apply) |
| Triggered by | `autoUpdateCheck` → `autoUpdateDownload` → `autoUpdateInstall` | `serverUpdateCheck` → `serverUpdateApply` |

They can and routinely do disagree (as of 0.0.36 the box manifest was a version
ahead of the desktop feed) — that is expected, not a bug.

**Settings → About runs both in parallel behind one "Check for updates"
button**, with `Promise.allSettled` so one leg failing still reports the other,
and renders a tone-coded row per target. The tone is load-bearing: "up to date"
and "couldn't check" both render as a sentence with no button, so without the
colour they read identically — and a reassuring silence over a failed check is
precisely how a permanently broken macOS updater passed for a healthy one.
`describeDesktopUpdate` / `describeServerUpdate` (pure, in `chatUtils.ts`)
encode this — note `supported:false` (dev build, or mobile with no updater) maps
to **muted, never "ok"**: claiming a build is current is a statement about
something that was never checked.

Three rules that keep this honest:

- **The check must be AWAITABLE, not event-derived.** `checkForUpdates()`
  resolves with `{isUpdateAvailable, updateInfo}`. The `update-available` /
  `update-not-available` events cannot answer a specific button press (the
  not-available one was log-only), so an event-based button can only
  timeout-and-guess.
- **About never calls `serverUpdateApply()` itself.** Its "Update & restart"
  button raises `onRequestServerUpdate` and `App.tsx` runs its existing flow —
  the confirm dialog (which warns every running agent turn dies), the in-flight
  and progress state, the 120s safety cap, and `isTransientUpdateNetworkError`
  (without which a *successful* upgrade looks like a failure, since the box
  restarts mid-RPC). A second call site would be a second, subtly different copy
  of all of that.
- **The on-demand server check is the poller's OWN tick**
  (`startServerUpdatePoller` returns `{stop, check}`), not a second
  fetch+compare. So a manual check that finds an update also raises the normal
  banner and push (deduped per version), and the button and the banner can never
  report different things. The dedup gates the SIDE EFFECTS only — the verdict is
  always returned, so pressing twice answers twice.

**Poll cadence: 30 min with a conditional GET, not 6h with a full fetch.**
`defaultFetchManifest` sends `If-None-Match` and the website serves an ETag, so
a poll that finds nothing is a bodyless 304 — twelve of those an hour move less
data than one 200 every six hours did. The cadence is only the backstop for when
nobody is looking (it still fires the push). Latency at the moment that actually
matters comes from **checking on events, not on a clock**: the desktop runs a
check when its connection goes live and on every reconnect, so opening the app
surfaces a box release immediately. If you find yourself shortening the interval
to improve responsiveness, add an event-driven check instead.

Also note `createUpdateCheck`'s re-entrancy guard **joins** an in-flight tick
rather than returning `{available:false}` early. The early return was safe while
a 6h timer was the only caller and became a lie once a human could ask: a manual
check landing during a poll would report "up to date" with nothing compared.

### Windows desktop (`win-v*`) — GitHub-hosted, published as a GitHub Release

`.github/workflows/windows-desktop-build.yml`, on `windows-latest`. Builds the
NSIS installer that `electron-builder.yml`'s `win:` block has always described
but that nothing ever built (`scripts/release/desktop.sh` passes `--mac
--linux`, and the Codemagic desktop workflow runs on a Mac).

- **A tag push publishes a GitHub Release; a manual dispatch does not.** The
  tag job creates a **prerelease** on the tag and attaches the `.exe` (via `gh`,
  no third-party action, no extra secret) — that release URL is the link you
  hand a tester. Prerelease is deliberate: the installer is unsigned and must
  not present itself as the project's latest official release. A dispatch run
  has no tag, so it uploads a workflow artifact and stops. Re-running the same
  tag re-uploads with `--clobber` rather than failing.
- **The repo is private, so a release asset needs a GitHub account to
  download.** That is the point — it is the internal channel. Nothing reaches
  mantaui.com: no download-page link, and `latest.yml` is never uploaded to
  `https://mantaui.com/updates/`, so a Windows build's auto-update check 404s.
  `src/main/autoUpdate.ts` only `console.warn`s on error, so that is invisible
  to the user — they simply never get an update and you re-send a release link.
  Both gaps are blocked on code signing, not on effort: an unsigned installer
  trips SmartScreen for every visitor. When an OV/EV certificate exists, add a
  publish job modelled on `server-tarball-deploy.yml` (scp → verify 200 + sha)
  and only then link it from the website.
- **`latest.yml` is still built, and its absence fails the job**, so the
  electron-updater feed is complete the day that happens.
- The installer filename has **no space** (`Manta-UI-<version>-x64.exe`), unlike
  the mac/linux artifacts: GitHub rewrites spaces in release-asset names to
  dots, and `Manta.UI-…exe` is a confusing thing to download.
- **electron-builder compiles nothing, and this is load-bearing.**
  `electron-builder.yml` sets `npmRebuild: false` and excludes `node-pty` from
  `files`. The desktop app imports exactly three packages at runtime
  (`electron`, `electron-updater`, `yaml`) — all pure JS; `node-pty` is a BOX
  SERVER dependency (`src/server/pty.mjs`, run by plain node) that the desktop
  never loads, and rebuilding it against Electron's ABI was pure waste. If a
  native dependency is ever added to the DESKTOP, `npmRebuild` must go back to
  `true`. Note this does NOT make the repo toolchain-free: `npm ci` still
  installs node-pty, whose own install script downloads a prebuilt binding and
  falls back to `node-gyp rebuild` — which is why the Codemagic mac workflow's
  `setuptools<81` step must stay.
- **`postinstall` is `node scripts/postinstall.mjs`.** The old inline
  `electron-rebuild … || true; bash …` could not run under `cmd.exe`, so
  `npm ci` failed on Windows before anything was built. The rebuild half was
  deleted rather than ported (see the bullet above); the script's only remaining
  job is the macOS dev-bundle rename, and it can never fail an install.
- Icon: `assets/icon.ico`, a multi-resolution (16→256) ICO generated by
  `scripts/gen-icons.py` from the same rounded white tile as the macOS/iOS
  icons. Windows applies no mask of its own, so the rounding is baked into the
  bitmap. Regenerate icons with `python3 scripts/gen-icons.py` — it rewrites
  every platform's icons deterministically, so an unrelated asset should show
  no diff.
- x64 only. Windows-on-ARM emulates x64 and there is no arm64 tester.

### Website (`web-v*`) — GitHub-hosted, static file sync

`.github/workflows/website-deploy.yml`. **WHY IT EXISTS:** Caddy on the prod box
serves `/var/www/mantaui` (the WEBROOT), NOT the `/opt/manta` git clone — so a
`git pull` on the box does NOTHING for the site; files must be COPIED into the
webroot. Before this workflow that copy was a hand-run `scripts/release/publish.sh`
step, which is exactly why merged site/install changes silently never went live.
The workflow scp's `website/*.{html,png}` + `scripts/install.sh` +
`llms-install.md` into the webroot, then VERIFIES each URL is 200 AND
byte-matches the repo (`sha256`), failing red on any mismatch. Runs on
GitHub-hosted `ubuntu-latest` (this repo is PUBLIC — free) and SSHes to prod
with the `PROD_SSH_KEY` repo secret (private half of the deploy key; public
half is in the prod box's `authorized_keys`), written to `/tmp/prod_key` (0600)
per job. Verified assets: `/` (index), `privacy.html`, `terms.html`,
`install.sh`, `llms-install.md`.

### Push gateway (`gateway-v*`) — GitHub-hosted, pull + restart + health-check

`.github/workflows/gateway-deploy.yml`. The gateway runs
`node /opt/manta/src/gateway/index.mjs` as systemd `manta-gateway` on the prod
box (`/opt/manta` is a clone tracking `origin/main`). Deploy = `git -C
/opt/manta reset --hard origin/main` + `systemctl restart manta-gateway`, then
health-poll `GET gateway.mantaui.com/healthz`: any 200 means "up"; a connection
failure after ~30s of retries FAILS the workflow. **Kept SEPARATE from `web-v*`
on purpose:** restarting the gateway only interrupts in-flight APNs deliveries
(brief — APNs retries for the window), so a static website copy must never
bounce it — only tag `gateway-v*` when gateway code the service runs actually
changed. Same GitHub-hosted `ubuntu-latest` + `PROD_SSH_KEY` secret.

The gateway is the ONLY thing the operated backend still does post-BET-198
("drop the relay"): phones connect directly to `https://<box_id>.boxes.mantaui.com`
(Caddy on the box reverse-proxies 127.0.0.1:8787), and the box fans out
APNs via `POST gateway.mantaui.com/push` with a `gateway_token` it got back
from `POST /register` at install time. Web Push (VAPID, for the PWA) stays
box-local and unchanged — it doesn't touch the gateway.

