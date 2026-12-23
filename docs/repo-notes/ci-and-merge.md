# CI, the main ruleset and macOS install smoke

Read this on demand: workflows, required checks, main ruleset, install smoke, git sync. Moved out of the root AGENTS.md with the text unchanged.

<!-- from "## Build / run" -->

**CI runs on fresh GitHub-hosted runners — free + unlimited, and in parallel.**
MantaUI is a **PUBLIC** repo, so GitHub-hosted standard runner minutes are free
and effectively unlimited, with **20 concurrent jobs**. On 2026-08-01 the repo
dropped its last self-hosted runner (`manta-dev-runner`, the old single dev-box
runner that serialized every job into one queue) and moved **every** workflow to
`ubuntu-latest` (or `macos-15` / `windows-latest` where needed). Before the
2026-07-27 pass a PR cost **13.2 minutes of exclusive runner time** across six
jobs in three workflow files, four of them repeating the same checkout and
`npm ci`; the one-runner queue that motivated that cost discipline is gone.

Two non-minute caveats that still matter on a free public repo: **artifact +
GitHub Packages storage is 500 MB (GitHub Free) and shared** — keep artifact
retention short (e.g. 7d, not 90d) and prune old releases, because the
`server-tarball`, `windows-desktop`, and `macos-install-smoke` jobs upload large
artifacts — and Actions **cache** is 10 GB/repo. Minutes themselves aren't a
budget.

**Freestyle VM checks run on CI's toolchain, from a prepared snapshot.** `~/.local/bin/fs-run.sh mantaui <worktree> '<cmd>' dev-manta-base`: the command is the check itself. Don't install Node or run `npm ci` in it. `scripts/fs-run-prepare.sh` (sourced by `fs-run.sh` before the job) takes the Node major from `.nvmrc` (the `ci.yml` `setup-node` steps read the same file) and moves the snapshot's `node_modules` into the checkout, installing only the difference when `package.json` or `package-lock.json` differ. The snapshot also has git, tmux, xvfb with Electron's libraries (`node_modules/electron/dist/electron`) and the pinned `opencode`. Refresh it with `scripts/fs-snapshot.sh build`, then `promote`, when the lockfile, `.nvmrc` or `scripts/opencode-v2/version.mjs` changes; a stale snapshot only makes runs slower. Change the Node major in `.nvmrc` only (the box's vendored Node pin is separate, in `scripts/release/pack.mjs`).

Everything lives in `.github/workflows/ci.yml` as **two** jobs:

| Job | Required? | What |
|---|---|---|
| `typecheck-test` | **yes — the only one** | `npm run typecheck`, `npm test`, gitleaks secret scan, conditional dependency audit, advisory duplication sticky comment |
| `duplication-gate` | no | strict jscpd gate; de-required 2026-07-02 (flaky at token boundaries) but still goes red as a signal |

(The `E2E Smoke Test` job — Electron + Xvfb smoke under `xvfb-run -a` — was
removed from `ci.yml`: it was flakier than the deterministic gates. Its script
`scripts/check-e2e-smoke.sh` and `tests/e2e/**` stay in the repo, runnable
locally.)

The GATE-2 tamper-proof property still holds: `typecheck-test` runs on fresh,
ephemeral GitHub-hosted runners (arguably *more* isolated than the maintainer's
long-lived dev box), so the PM's `gh pr checks` check is still independent of
whatever an implementer agent claims locally. Job names are unchanged, so
`required-checks.json` and the `main` ruleset are untouched.

What changed (mirrors tenanture TEN-618): `security-gates.yml` and
`anti-spaghetti.yml` were deleted and their steps moved into `typecheck-test` —
same detectors, same blocking semantics, three fewer runner slots. `node_modules`
is cached on the lockfile hash and Playwright browsers on the same key, so
`npm ci` and the browser download run only when the lockfile actually moves;
that was the bulk of the waste. With jobs parallel, splitting a job out no longer
queues other PRs — only keep a step a step when the logic is co-located.

**`macos-install-smoke.yml`** (GitHub-hosted `macos-15`, Apple Silicon) installs
the box END-TO-END the way a user does (`curl mantaui.com/install.sh | bash`) and asserts the macOS-only path
actually works: LaunchAgents load and stay alive, manta-server + opencode answer
on loopback, the tail prints a 6-digit pairing code, no `systemctl` advice is
ever printed (BET-277), `manta pair` mints a fresh code, `/auth/claim` exchanges
it for a real box token, that token drives a tmux RPC (which catches the launchd
PATH trap — launchd agents do NOT inherit a login-shell PATH, so a Homebrew-only
`tmux` is invisible to the server), and a re-install preserves the box identity.
Triggers: manual, weekly cron, and PRs that touch `scripts/install*.{sh,mjs}` /
`scripts/launchd/**` (those run the BRANCH copy of the script, deployed from the
PR's own commit — install.sh resets `$MANTA_HOME` to `origin/main`, so without
that a PR's server/plist changes would never be the ones under test). Gateway
registration is stubbed to a dead loopback port for the INSTALLER, but the
server re-registers itself on boot, so each run still leaves one throwaway
`<box_id>.boxes.mantaui.com` A record on the prod zone.

**Two environment traps this workflow found, both of which made a macOS box
look installed-and-paired while being unusable.** Neither is reachable from a
unit test; if you touch service definitions or tmux invocation, keep them in
mind:

- **A service gets no PATH.** launchd hands an agent
  `/usr/bin:/bin:/usr/sbin:/sbin`; it does NOT inherit a login shell's PATH.
  macOS ships no tmux, so tmux is always a Homebrew binary and was invisible to
  manta-server — `tmux:new-session` 500'd with ENOENT while `listProjects`
  swallowed the error and reported an empty box. Both plists now carry a PATH
  rendered by `launchd_agent_path` in install.sh.
- **A service gets no LOCALE, and tmux mangles its own output without one.**
  Under a non-UTF-8 locale tmux sanitises "unprintable" bytes in `-F` output,
  so the TAB field separator `src/server/tmux.mjs` relies on came back as `_`:
  `list-sessions` reported the session name as `<name>_<attachedFlag>` and every
  window line then failed to match a session and was silently dropped. Fixed at
  the single tmux spawn point (`tmuxSpawnEnv`) rather than in a plist/unit, so
  it holds under launchd, systemd, the nohup fallback and any hand-rolled
  supervisor. **Linux was latently exposed too** — the systemd unit declares no
  locale either; it only escaped because the box runs tmux 3.4.
- **Windows SSH auth fails for non-Unix reasons.** The OpenSSH Agent service is
  disabled by default on Windows 10/11, and PuTTYgen writes `.ppk` keys OpenSSH
  cannot read. Both surface as a generic `Permission denied (publickey)` over SSH
  with no hint of the real cause — a Windows user with an unconfigured agent or a
  PuTTY-only key sees the preflight's auth-failed step and nothing more. The
  installer's preflight now runs two LOCAL probes (`windows-agent` via `ssh-add -l`,
  `key-format` via the `~/.ssh/id_*` file header) on `process.platform === 'win32'`
  and surfaces a structured failure with the Windows-specific fix, but only when
  auth already failed — a working Windows setup (unencrypted OpenSSH key, or a key
  the agent already holds) must not be blocked by a stray `.ppk` file sitting
  unused in `~/.ssh`. See `src/main/installer/preflight.ts` (BET-362).

**`main` is governed by ONE system: the ruleset** (Settings → Rules → Rulesets →
"main"). The legacy per-branch protection rule was deleted 2026-07-27 because
GitHub enforces the UNION of both, so having two overlapping configs meant an
edit in one screen silently did nothing — exactly what happened while shrinking
the required checks. The ruleset also carries the guarantees the classic rule
did not (no deletion, no force-push, PR required) and, unlike classic
protection, is readable through the API with an ordinary token, so the sync rule
below can actually be verified. Do not re-add a classic branch protection rule.

Two rules that are load-bearing, not stylistic:

- **The dependency audit runs on a PR only when that PR changes
  `package.json`/`package-lock.json`.** Its result depends on the dependency
  set, not on the PR's code, so auditing every PR re-measures `main` — and the
  day a new upstream advisory lands, every open PR goes red at once through no
  fault of its own. `dep-audit-nightly.yml` covers `main` daily instead, so an
  advisory surfaces as one red run and one fix issue. tenanture hit the mass-red
  failure five times (TEN-574/585/588/589/606) before splitting it this way.
- **`required-checks.json` must stay in sync with the `main` branch ruleset's
  required contexts.** They are two separate places (one in git, one in GitHub
  config). Requiring a context no job produces blocks every PR forever, so when
  changing job names update the ruleset FIRST, then merge the workflow change.

The ruleset itself is deliberately **not strict** (branches need not be up to
date with `main` before merging). Do not turn that on: with several agent PRs in
flight it forces every merge to invalidate every other PR, which is O(N²) rebase
+ re-review + re-run churn. tenanture enabled it (TEN-386) and had to undo it
(TEN-617).

Git-synced (since 2026-05-16). Single source of truth:
`git@github.com:antoinedc/MantaUI.git` (public). Both the remote dev box
(`dev@157.90.224.92:/home/dev/projects/better-ui`) and the Mac are clones
tracking `origin/main`. **No more rsync** — push from whichever side you
worked on, `git pull` on the other before starting. Commit as you go;
`git log` is the cross-session audit trail.

