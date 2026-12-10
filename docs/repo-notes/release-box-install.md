# Prod box topology, clean install, sudo strategy

Read this on demand: install.sh, installer preflight, sudo strategy, prod box layout. Moved out of the root AGENTS.md with the text unchanged.

<!-- from "## Release & CD pipeline — TAG-DRIVEN, one manual step" -->

### Prod box topology (why deploys are shaped this way)

- **Prod box** `root@91.107.196.2` (Hetzner "manta"), zone `mantaui.com`.
- **`/opt/manta`** = git clone tracking `origin/main`. The GATEWAY runs from
  here. A `git pull` here updates gateway code (needs a service restart to take
  effect) but does NOT update the served website.
- **`/var/www/mantaui`** = Caddy WEBROOT, served statically per-request. Only
  files explicitly copied here go live: `index.html`/`privacy.html`/`terms.html`
  (from `website/`), `install.sh` (from `scripts/`), `llms-install.md`,
  `Manta-latest.dmg` + `latest-mac.yml` (desktop), `releases/*` (tarballs).
- **Caddyfile is NOT in the repo** — it lives only on the box (`/etc/caddy/`),
  unversioned. `gateway.mantaui.com` (gateway) and one
  `<box_id>.boxes.mantaui.com` per registered box have their own Caddy
  blocks there. (The old dedicated serve-page vhost was retired in BET-343 —
  pages now share the box's own hostname on the `/pages/<sub>` path, so no
  wildcard DNS record, no OVH DNS-01 cert, no extra port.)
- **`scripts/release/publish.sh`** is the OLDER manual all-in-one deploy
  (tarball + desktop + server + install.sh, run from a laptop over
  `MANTA_PROD_HOST`). The tag-driven workflows above supersede it for
  site/gateway/desktop; the Linux box server tarball is now ALSO built by the
  `server-v*`-tagged `.github/workflows/server-tarball-deploy.yml` workflow
  (both x64 + arm64, built natively on a GitHub-hosted matrix + merged into a
  single two-arch manifest before publish). `publish.sh` remains the manual
  full-release path — the loop over `linux-x64`/`linux-arm64` covers the same
  arches, and preflight refuses to publish unless BOTH are present.

### A clean install runs the RELEASE's source, not `main`'s

**A box's dependencies come from the release tarball and nowhere else** — it
has no compiler and never runs an install step of its own. So the source tree
must be the one those dependencies were built for. `install.sh` extracts the
tarball, then re-materialises the full source from git at **the release's own
commit** (`git_sha` in `RELEASE.json`), falling back to `origin/main` only for
a tarball old enough to carry no stamp.

It used to reset to `origin/main` unconditionally, which paired TODAY's source
with the LAST RELEASE's dependencies. The consequence is worth stating plainly
because nothing about it is visible from the repo: **from the moment any PR
adds a dependency until the next release is published, EVERY clean install is
broken — on prod as well as staging** — while already-installed boxes are
perfectly fine, because their update path takes source and dependencies
together from one tarball. The box dies on an unresolved import before it can
bind, so the only symptom is the installer's "server did not become healthy"
timeout pointing at `systemctl status`. That is what happened on 2026-08-15
(the plan-page work added four packages).

Two consequences to keep in mind:

- **Merging does not ship server code to new boxes; publishing a release
  does.** That was already true of existing boxes and is now uniformly true.
- **A dependency added to `package.json` reaches a box only through a new
  tarball.** No box ever resolves one at runtime.

A preflight (`check_release_dependencies` in install.sh, `findMissingDependencies`
in install-lib.mjs) backstops the rest of the class — a fork via
`MANTA_REPO_URL`, a hand-run `git pull`, a half-extracted tarball — by naming
the missing packages at install time instead of leaving a health timeout.

### The public install path is all-or-nothing (BET-980)

**An install either completes its chosen ingress path fully, or it fails —
there is no degraded success.** A public-path box needs a Debian/Ubuntu-family
distro AND the ability to run commands as root (real root or `sudo -n true`).
Those two capability checks run in a **preflight (scripts/install.sh step 3.5)
BEFORE the first mutation**, so a box that would finish unreachable instead
refuses to start with nothing written and nothing to roll back. The tailscale
and macOS paths never need root or a specific distro and are unaffected. Mid-
path public failures (gateway registration, the DNS poll, the Caddy vhost
write/reload) are all fatal too — `die`, never warn-and-continue — so the
"Installed." banner and pairing block are only reachable on a genuinely
complete install. Do not reintroduce a degrade-and-continue flag (the old
degraded-success handling was deleted with this rule).

### The sudo strategy machine + `~/.manta-sudo-pass` contract (BET-979)

**How the installer runs commands as root.** All privileged calls in
`scripts/install.sh` go through `sudo_priv`, which dispatches on a single
`SUDO_STRATEGY` resolved ONCE in the 3.5 preflight (before the first
mutation) by `resolve_sudo_strategy`:

| Strategy | Condition |
|---|---|
| `root` | already `uid 0` — commands run bare |
| `askpass` | `~/.manta-sudo-pass` exists — `sudo -A` ($SUDO_ASKPASS echoes the staged password) |
| `nopasswd` | `sudo -n true` succeeds — `sudo -n` |
| `tty` | a human's interactive terminal (`curl … \| bash`) — `sudo` reads the password from `/dev/tty` |
| `none` | nothing usable — the public path refuses to start (BET-980's fatal) |

The desktop installs with `MANTA_NONINTERACTIVE=1`, so strategy 4 (tty) is
never taken from the app — it only ever uses root / askpass / nopasswd. The
desktop's TS side mirrors this as `PreflightProbes.sudoAccess` (`root` |
`nopasswd` | `password` | `none`); `password` means the desktop shows the
sudo modal.

**`~/.manta-sudo-pass` is a cross-process contract** between the desktop and
install.sh — never persist it on the desktop, never log it, never put it in a
`send()` payload. Flow: the desktop stages the password to the box over a
**separate, short ssh call** (`WRITE_SUDO_PASS_CMD`, delivered via stdin, not
argv so it is invisible to `ps`), then runs the install (`sudo_priv` →
`askpass` sidesteps the forced-pty so sudo doesn't hang on a tty prompt via
`-A`), then deletes it (`CLEAR_SUDO_PASS_CMD`, always — success, failure,
cancel, decline, renderer disconnect). install.sh owns the SUDO_ASKPASS
helper itself and also removes the file on an EXIT trap. The desktop never
recreates the privileged call sites; `sudo_priv` is the only place that
invokes sudo (plus the `sudo -n true` capability probe in the strategy
resolver).

