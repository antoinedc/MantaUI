# U13 — One build, three roles: packaging (Wave 0)

Branch: `v3/u13-packaging` from `origin/main`. Estimate: 2 agent-days. Depends on: nothing. Runs in parallel with U1, U2, U15.

## Goal

Manta is splitting into an app, a **coordinator** (today's server) and a **worker daemon**, all from one build, all on the same server in v1 (proposal: `git show fad4f636:docs/proposals/2026-12-14-manta-coordinator-workers-v3.md`, §1, §4.2, §13.3, Appendix C U13). This unit prepares the **packaging and service plumbing** so later units only drop code in: one `manta` entry point with role subcommands inside the existing self-contained release tarball, a user service for the worker next to the server's, self-update covering both, and CI smoke per target. It must not change how any install behaves today.

## What exists (read before you change it)

- `scripts/release/pack.mjs` (+ `merge-manifest.mjs`, `stage-opencode.mjs`, `publish.sh`): self-contained per-arch tarballs (linux-x64, linux-arm64, darwin-arm64) with vendored Node and prebuilt node-pty; darwin must build on macOS.
- `scripts/install.sh`; `scripts/systemd/manta-server.service`, `scripts/systemd/opencode-serve.service`; `scripts/launchd/com.mantaui.server.plist`, `com.mantaui.opencode.plist`.
- `src/server/serverUpdate.mjs` (self-update), `src/server/index.mjs` (server entry).
- CI: `.github/workflows/ci.yml`, `macos-install-smoke.yml`.

## What to build

1. **Entry point** `src/cli/manta.mjs` (shipped in the tarball, runnable with the vendored Node): `manta coordinator` (starts exactly what `node src/server/index.mjs` starts today: in Wave 0 the coordinator *is* today's server), `manta worker <run|status|--version>` (`run` loads `src/worker/index.mjs` if present, else exits 3 with "worker not built in this release"; U6 fills it), `manta migrate …` (same pattern, loads `src/migrate/index.mjs`; U12), `manta --version` / `manta <role> --version` (version + protocol major from `src/shared/workerProtocol/constants.mjs` if present, else "protocol: none").
2. **Pack** includes `src/cli/` and the future role folders (`src/worker/`, `src/migrate/`, `src/coordinator/`, `src/shared/workerProtocol/`) in the allowlist; a bin shim `bin/manta` in the tarball.
3. **Worker service templates**: `scripts/systemd/manta-worker.service` and `scripts/launchd/com.mantaui.worker.plist`. Requirements:
   - Independent of the server: **no** `BindsTo=`, `PartOf=`, `Requires=` on `manta-server`; its own `Restart=on-failure`; so a coordinator restart or update leaves the worker (and its agents) running.
   - **Agent environment parity (§13.3 of the proposal; a user requirement):** the worker starts opencode as the same OS user with the same HOME, PATH (incl. `~/.local/bin`), environment, private-/tmp setting and memory limits as today's opencode service. The template therefore takes its `Environment=` lines, PATH, `PrivateTmp`, `MemoryHigh/MemoryMax` and drop-ins from a **captured environment object**, never from a built-in default list. Build `scripts/install/render-worker-unit.mjs`: `render({ captured, platform }) → unit text` + `writeDropIns(captured.dropIns)`. The capture itself (reading today's opencode service and its drop-ins) is U12's; you define the `captured` shape in `scripts/install/captured-env.schema.json` and test with fixtures. Never print or log variable values (they include passwords); tests compare names and hashes.
4. **install.sh**: writes the worker unit **only** with `--with-worker` (used by U14's rehearsal); without it, the install is byte-for-byte today's (no user-visible change until the release that ships migration).
5. **Self-update** (`serverUpdate.mjs`): after unpacking a release, if the worker unit is installed, restart it **only when the worker reports idle** (until U6 exists: leave the worker unit untouched and log "worker restart deferred"); the server restart path is unchanged.
6. **Release manifest**: add the sha256 of `bin/manta` to the per-arch manifest so the worker can verify a downloaded build later (Appendix A "Versioning").
7. **CI**: per target, after pack: `bin/manta --version`, `bin/manta coordinator --version`, `bin/manta worker --version`; and if `tests/worker-conformance/run.mjs` exists, a smoke `--adapter reducers --seeds 5` (skip with a message if not).

## Out of scope

The worker daemon, coordinator changes, migration, environment capture from the live service, enabling the worker on any existing install, Windows, any UI. Touching this box's installed units or `~/.config/systemd`. New dependencies.

## Acceptance tests

1. Static unit-file tests: the worker unit has no dependency binding to the server and its own restart policy; the rendered unit from three captured-env fixtures (systemd with drop-ins, launchd, minimal) contains exactly the captured variable names, PATH, PrivateTmp and memory limits, and nothing else injected; values never appear in test output.
2. `install.sh` without `--with-worker` produces the same files as on `main` (diff test in a temp HOME); with it, the worker unit is written and enabled.
3. `pack.mjs` tests: the tarball contains `bin/manta`, `src/cli/manta.mjs` and the allowlisted role folders; manifest carries the new sha256; existing `pack.test.mjs` and `merge-manifest.test.mjs` pass.
4. `manta coordinator` starts today's server (smoke on a Freestyle VM: starts, `/api/version` answers, stops); the three `--version` commands work from the packed tarball on linux-x64.
5. `serverUpdate` test: with the worker unit present, an update does not restart it and logs the deferral.

Runs: packing and the server smoke are heavy: Freestyle only, e.g. `~/.local/bin/fs-run.sh mantaui <worktree> '[ -d node_modules ] || npm ci; node scripts/release/pack.mjs --out /work/out --arch x64 && tar -xzf /work/out/manta-*-linux-x64.tar.gz -C /tmp && /tmp/manta-*/bin/manta --version' dev-manta-base` (adapt names to what pack produces). darwin is covered by the existing macOS CI job, not by you locally. Targeted tests while iterating; `npm test && npm run typecheck` once at the end on Freestyle.

## Who reviews

@tech-lead at R1.

## Rules for every v3 unit

- **Repo**: MantaUI (`/home/dev/projects/better-ui`, npm, Node 24). Create your own worktree and branch from `origin/main`. Commit on that branch and push it. **No pull request, never merge, never force-push, never touch another checkout.**
- **Read first**: the repo's `AGENTS.md` (release, installer and box sections) and the proposal at commit `fad4f636`.
- **Heavy work never runs on this box** (no full test suite, no full typecheck, no build or pack, no docker): only on Freestyle via `~/.local/bin/fs-run.sh mantaui <your-worktree> '<cmd>' dev-manta-base`, in the Shell tool's background mode. If the `dev-manta-base` snapshot is missing, say so; don't create or delete snapshots.
- **Fix loops run targeted tests only**; the full check once at the end, again only if code changed after it.
- **No new dependencies; no user-facing control, screen or workflow step.**
- **Don't change the spec.** If it is wrong or ambiguous, write the question and your proposed answer in your report and carry on with the rest.
- **Report**: branch and head sha; files; each acceptance test with the command and its result line; what you didn't do and why; open questions.
