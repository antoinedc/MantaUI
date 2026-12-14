# Release identity and the pinned opencode binary (scripts/release/)

Notes for `scripts/release/`, moved out of the root AGENTS.md with the text unchanged. OpenCode loads this file when you read a file under `scripts/release/`.

<!-- from "## Release & CD pipeline — TAG-DRIVEN, one manual step" -->

### A release is identified by its COMMIT, not its version number

**You do not need to bump `package.json` to ship a server release.** A box
decides whether it is already running the published build by comparing the
commit that build was made from — `git_sha`, stamped into both `RELEASE.json`
(what the box is running) and `releases/manta-latest.txt` (what is published).
Same commit → skip, no download. Different commit → update, even when both
sides carry the same version string.

This replaced a version-only comparison, which had a silent and expensive
failure mode: a release cut without a version bump was indistinguishable from
the installed one, so `self-update.sh` reported `already at <version>` and
every box skipped a REAL update. Nothing errored, no workflow went red, and
the only symptom was that the fix never appeared in production — which on
2026-08-15 read as "the merged PR didn't work" and sent a debugging session
after application code that was already correct.

Consequences worth knowing:

- **`version` is now purely a human/compatibility concern.** It still drives
  the desktop↔box compatibility matrix (`src/shared/compatibility.mjs`), so
  bump it for a real release; just don't rely on it to move code onto boxes.
- **Two published releases may legitimately share a version.** Log lines
  therefore print the commit alongside it — `0.0.29 → 0.0.29` alone reads like
  a no-op.
- **The decision is `release_is_current` in `scripts/lib/release.sh`** (pure,
  unit-tested in `release.test.mjs`), not inline in `self-update.sh`. It falls
  back to comparing versions when EITHER side has no commit — a box installed
  before stamps existed, or a tarball packed outside a git checkout — so the
  behaviour is never worse than before.
- **Never publish a manifest whose `git_sha` covers only some arches.**
  `merge-manifest.mjs` drops the key entirely unless every sidecar agreed, and
  hard-fails if two arches report different commits. A partial stamp is worse
  than none: a box whose own arch shipped unstamped would never match the
  published sha and would reinstall the same tarball on every check, forever.
- Two arches built from different commits is now a hard publish error rather
  than something only a version mismatch could have caught.

### The opencode binary is PINNED and ships in the release (OpenCode V2 cutover)

`opencode upgrade` is gone from self-update (and installing opencode via
`opencode.ai/install` from install.sh): following upstream is exactly what a
cutover can't afford. The release tarball bundles the pinned V2 binary
(`vendor/opencode/opencode` + a `.sha256` sidecar; version in
`scripts/opencode-v2/version.mjs`, staged by `scripts/release/pack.mjs`), and
ONE idempotent routine — `src/server/upgradeV2Prepare.mjs` (`prepare`), run by
install.sh, self-update.sh and manta-server's boot hook — does the box side:

- `~/.manta/opencode-password` (32 hex, 0600) created if absent. All three
  supervisors (systemd unit, launchd plist, nohup fallback) hand the same value
  to opencode as `OPENCODE_PASSWORD`; the unit/plist is therefore owner-only.
- The pinned binary → `~/.opencode/bin/opencode`, integrity-checked against the
  sidecar (refuses to install on mismatch). The previous V1 binary is kept as
  `~/.opencode/bin/opencode-v1` — the rollback target.
- The V2 plugins (`manta`, `manta-claude-max`, `manta-optimizer` from
  `docs/opencode-plugins-v2/`) → `~/.config/opencode/plugins/`; the global
  config gets the `external_directory: ask` permission rule.
- Manta's V1 tools (`~/.config/opencode/tools/*.ts`), the V1 plugins
  (`manta-accounts.ts`, `manta-optimizer.ts`) and the `opencode-claude-auth*`
  `plugin` entries are retired (backed up for rollback) — unless a V1 history
  DB still has to be migrated, in which case that waits for the upgrade flow.
- It never restarts anything; `opencode_restart_plan` /
  `should_skip_self_update` in `scripts/lib/release.sh` decide that from
  "binary changed / plugins changed / migration pending". A box with V1 history
  to migrate must NOT have opencode restarted by the update: the service stays
  pinned to V1 and manta-server's upgrade flow restarts it in order.

Failure policy: non-fatal for a CLI-only update; **fatal after a payload swap**
(a box on a new release with half-installed V2 pieces is worse than a failed
update). A fresh install (no V1 DB) goes straight to V2 with no migration.

There is no `installation.update-available` event on V2; the opencode-update
forwarder in `serverUpdate.mjs` stays inert. The box update banner is driven by
manta releases only. The pre-cutover "two-hop" caveat applies once: an installed
box runs the self-update.sh it ALREADY had for the first update to this
release, so the new server code (upgradeV2Service) finishes the job.


### One build, three roles: `bin/manta` (v3 plan, U13)

The tarball ships `bin/manta` → `src/cli/manta.mjs` (`coordinator`, `worker <run|status|…>`, `migrate`, `--version`). The services still run `node src/server/index.mjs` today; `manta coordinator` starts the same thing. `worker` and `migrate` load `src/worker/index.mjs` / `src/migrate/index.mjs` (`export main(argv)`) when the release has them, else exit 3 "not built in this release".

- The per-arch manifest carries `sha256_bin_manta_<archkey>` (the hash of `bin/manta` in that tarball; `merge-manifest.mjs` passes it through).
- `scripts/release/smoke-packed.sh <dist> [--serve]` is the per-target CI smoke (`server-tarball-deploy.yml`): hash, `--version` ×3, conformance reducers smoke when the runner exists; `--serve` also starts the coordinator in a throwaway HOME and asks `/api/version`.
- The worker service (`scripts/systemd/manta-worker.service`, `scripts/launchd/com.mantaui.worker.plist`) is written only by `install.sh --with-worker`, rendered by `scripts/install/render-worker-unit.mjs` from a **captured** environment (`scripts/install/captured-env.schema.json`), never from a default list: agents must start with today's exact PATH, variables, private /tmp and memory limits (plan §13.3). It is independent of manta-server; an update (`update_worker_after_swap` in `scripts/lib/release.sh`) restarts it only when it reports idle, else logs "worker restart deferred".
