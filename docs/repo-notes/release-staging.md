# Staging channel and the staging test box

Read this on demand: staging deploy, the staging test box. Moved out of the root AGENTS.md with the text unchanged.

<!-- from "## Release & CD pipeline — TAG-DRIVEN, one manual step" -->

### Staging channel — ON DEMAND ONLY, never auto-fires (BET-371)

A parallel `staging/` subtree on the SAME prod webroot (`/var/www/mantaui/staging/...`),
served as `https://mantaui.com/staging/...` from the existing Caddy vhost —
no new host, no DNS, no TLS cert. Staging is **manual-only**: it never fires on
a push, merge, or tag. Tag triggers (`web-v*`, `server-v*`, `mac-v*`) keep
meaning **prod**; staging is triggered by hand after the spec change lands.

**URL layout** (one prefix, three artifact dirs, mirroring prod):
| Artifact | prod destination | staging destination |
|---|---|---|
| `install.sh`, `llms-install.md` | `/var/www/mantaui/` | `/var/www/mantaui/staging/` |
| server tarballs + manifest | `/var/www/mantaui/releases/` | `/var/www/mantaui/staging/releases/` |
| desktop update feed + DMG | `/var/www/mantaui/updates/` | `/var/www/mantaui/staging/updates/` |
| desktop canonical download | `Manta-latest.dmg` (under `downloads/`) | `Manta-Staging-latest.dmg` (under `staging/downloads/`) |

**Triggers (three commands, no new workflow files):**
```
# Website — current main → /var/www/mantaui/staging
gh workflow run website-deploy.yml -f channel=staging
# Server tarballs — rebuilds all arches natively + publishes
gh workflow run server-tarball-deploy.yml -f channel=staging
# Desktop DMG — Codemagic REST API (no GitHub action); overrides MANTA_CHANNEL=staging
CMK=$(secret_provide CODEMAGIC_API_KEY)
curl -s -X POST -H "x-auth-token: $(cat $CMK)" -H "Content-Type: application/json" \
  -d '{"appId":"6a5bfe08d7050a29d2f33802","workflowId":"mac-desktop","branch":"main",\
       "environment":{"variables":{"MANTA_CHANNEL":"staging"}}}' \
  https://api.codemagic.io/builds
```
Each workflow carries a `/staging/` guard step that fails RED if `channel=staging`
and the resolved destination path lacks `/staging/` — a staging run that
silently writes to prod is the only dangerous failure mode, and the guard makes
it impossible rather than unlikely. The mac-desktop build's overlay
(`electron-builder.staging.yml`, created in BET-370) changes appId +
productName + URL scheme + update-feed URL + dmg filename so staging can
install side-by-side with prod on the same Mac.

### Staging TEST BOX — disposable, reset it freely

`dev@135.181.255.249` (Hetzner `ubuntu-2gb-hel1-1`) is a **throwaway staging
box** used to test the installer, pairing, and the mobile/desktop clients
end-to-end against a real box that is NOT anyone's working machine. **It carries
no work worth keeping: wipe it, re-install it, revoke its tokens, restart its
services, change its config — no coordination needed.** Do NOT do any of that to
the dev box (`dev@157.90.224.92`) or the prod box.

- Installed the normal user way (`curl mantaui.com/install.sh | bash`), so it
  is a plain box install at `~/manta` (runtime node at
  `~/manta/runtime/node/bin/node`), NOT a git clone of this repo. There is no
  `~/projects/better-ui` on it.
- Services are `systemd --user`: `manta-server` (127.0.0.1:8787) and
  `opencode-serve`. Restart with `systemctl --user restart manta-server`.
- Public ingress is the standard gateway path: `~/.manta/ingress.json` is
  `{"mode":"public"}` and `~/.manta/auth.json` carries `gateway_host`
  `<box_id>.boxes.mantaui.com` — i.e. the box is reachable from a phone /
  simulator over HTTPS with no tunnel. `GET /` returns **401** from outside;
  that is the auth gate working, not a broken box.
- Pair a client against it by minting a code ON the box —
  `ssh dev@135.181.255.249 manta pair` — then
  entering the code plus the `https://<box_id>.boxes.mantaui.com` server URL in
  the client. `/auth/pair` is loopback-only and needs the box token by design, so
  the SSH hop and the box's own `manta pair` are mandatory (a bare `curl` is refused).
- Its SSH host key changes whenever it is reimaged. A
  `REMOTE HOST IDENTIFICATION HAS CHANGED` warning for this IP is expected —
  `ssh-keygen -R 135.181.255.249` and reconnect.

