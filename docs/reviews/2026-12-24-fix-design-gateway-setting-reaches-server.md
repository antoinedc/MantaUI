# Fix design: the installer's gateway setting reaches the server (#448) (2026-12-24)
Reviewed: main `96f6f8a0`, and #277's branch `needs-build-install-sh-treats-ma-2` (`5e3167c3`, merges cleanly, in review).
Choice: the installer adds the setting to the service while rendering it, only when it is set. No template change.

## Problem and root cause
CONFIRMED (the installer's own Linux render step, run with `off`, writes no gateway setting; the macOS step read).

- `MANTA_GATEWAY_BASE` has three readers: the installer (`install.sh:1669`), registration at every server start (`gatewayRegister.mjs:103`), phone alerts (`push.mjs:805`).
- The two service renderers (`install.sh:1267` macOS, `:1492` Linux) don't pass it on. The background fallback (`:1529`) inherits it already.
- So `off` still registers the box with the production gateway, which publishes a public DNS record for it. The macOS install check documents that it leaves one record per run.
- With a custom gateway: the server starts before the installer registers, so it registers with production first. After that the box can hold the custom gateway's token but send alerts to production, which refuses them (401). Read from code, not run end to end.
- Normal installs never set it and are unaffected.

## Options
| Option | Right on the failing and neighbouring cases | Fit | Verdict |
|---|---|---|---|
| Installer inserts the entry while rendering, only when set | Yes, on both systems; default output is unchanged | Independent of the release's templates | **Chosen** |
| New `@@…@@` placeholder in both templates (as for the channel) | Yes, when versions match | `install.sh` ships with `web-v*`, the templates with `server-v*`. Old installer + new release leaves a literal placeholder; new installer + old release does nothing | Rejected |
| Always write the resolved address | Yes | Freezes today's default address on every box | Rejected |
| Store it in a file the server reads | Yes | A new setting store for a developer switch | Rejected |

## Build brief for @dev
Start from main with #277's branch merged in (or after it lands): it gives `off` its meaning in the installer.

1. `install.sh`, beside the `MANTA_CHANNEL` default: `MANTA_GATEWAY_BASE="${MANTA_GATEWAY_BASE:-}"`, then drop one trailing `/`. The registration step uses this same value.
2. One extra expression in each renderer. Both were run on the real templates with GNU sed: no change when empty, one entry when set, opencode's plist untouched.
   - Linux: `-e "s|^Environment=MANTA_CHANNEL=|${MANTA_GATEWAY_BASE:+Environment=MANTA_GATEWAY_BASE=$MANTA_GATEWAY_BASE\n}&|"`
   - macOS: `-e "s|<key>MANTA_CHANNEL</key>|${MANTA_GATEWAY_BASE:+<key>MANTA_GATEWAY_BASE</key><string>$MANTA_GATEWAY_BASE</string>}&|"`
3. `gatewayRegister.mjs:103`: an empty value means the default, as in the other two readers. Today it calls `/register` with no host (reproduced). The explicit test override still comes first.
4. `scripts/smoke/box-update.sh:93-95`: on macOS use PlistBuddy `Set`, falling back to `Add`. `Add` fails on an existing key, so this check would break as soon as a published release and installer contain this fix.
5. Installer help text: the setting also applies to the installed server, and running the installer again without it returns to the default.

**Settled**
- Re-run without the setting: back to the default, like the channel. The installer itself registers with the default in that same run.
- Existing boxes: nothing to migrate, the earlier choice was never recorded. Updates don't re-render the service, so a set value survives them.

**Out of bounds**: the templates, a shared render helper, address validation, `MANTA_RELEASE_HOST` (#621), `push.mjs`, anything under `.github/`, any new control.

**Acceptance** (`scripts/install.test.mjs`, `gatewayRegister.test.mjs`)
- Run the render code sliced from `install.sh`, not a copy of its sed list, for Linux and macOS. Unset and empty give today's output exactly; `off` and `http://127.0.0.1:9/` give exactly one entry, without the trailing slash.
- The rendered plist parses; opencode's service never gets the setting.
- Independent case: the templates of the last published server release, rendered by the new installer, also get the entry (one manual check, result in the report).
- Registration with an empty value calls the default address; `off` calls nothing.
- Removing either expression turns a test red.

Size: S. One pull request.

## After release
The installer half goes live with a `web-v*` tag; the empty-value fix (step 3) with a `server-v*` tag.
Live check: a throwaway Tailscale or macOS install with `MANTA_GATEWAY_BASE=off`. The service shows `off`, and after a restart `~/.manta/auth.json` has no `gateway_token` or `gateway_host`.

## For the lead
`.github/workflows/macos-install-smoke.yml:24-31` says every run leaves a DNS record. That becomes false once this is live. Comment only; tasks can't publish CI files.

## Decisions for the user
None.

## Unverified
- The macOS expression on a real Mac (BSD sed); it uses only `&` and no newline.
- The published 1.5.0 archive itself. Its release commit (`a8ff89eb`) was checked for the line both expressions attach to.
- Whether any real box uses a custom gateway.
