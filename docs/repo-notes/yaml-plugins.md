# YAML plugins (pluginManifest, capExecutor)

Read this on demand: plugin manifests, capExecutor, plugin.write. Moved out of the root AGENTS.md with the text unchanged.

## Plugins — YAML manifests (v2, BET-189)

User/AI-authored YAML manifests at `~/.manta/plugins/<name>.yaml` on the
**machine the user wants to drive** (today: only the connected Mac —
`host:"mac"` is the only accepted value). Replaces the v1 TypeScript handler
model (BET-183/184/185): `src/main/handlers/iosBuild.ts` and the `HANDLERS`
map are gone. A plugin is now one YAML file; the executor reads every
`*.yaml` in the folder on startup + on every `fs.watch` burst and dispatches
matching capabilities. The generic job spine (`src/server/capabilities.mjs`,
`/api/cap*`, SSE envelopes, sweep, completion-notify) is **byte-identical**
to v1 — v2 only changed what runs inside the executor.

**Read first**: `docs/mantaui-plugins.md` (spec v3 — constants + the
shared-manifest module + execution semantics) and
`docs/plugins-authoring.md` (author-facing schema reference). Constants live
in `mantaui-plugins.md` and there only.

### Manifest schema + grammar limits

- **One YAML file, validated by a shared module.**
  `src/shared/pluginManifest.mjs` is the single source of truth — imported
  by BOTH `src/main/capExecutor.ts` (the executor that reads manifests off
  disk and runs them) and `src/server/plugins.mjs` (the in-memory registry
  the renderer reads). Pure functions only, no `electron`/`node:fs` deps
  beyond YAML parsing + `resolveCwd`'s existence check. Every public
  function is unit-tested in `src/shared/pluginManifest.test.ts`.
- **Grammar limits are deliberate — extensions are refused on principle.**
  The `if:` expression has EXACTLY three forms (`inputs.<id>`,
  `inputs.<id> == <token>`, `inputs.<id> != <token>`). No `${{ }}`, no
  operators, no functions, no function-call forms. Unknown top-level or
  per-step keys fail validation with `unknown key "<key>"` — typo
  protection. If a use case seems to demand a new grammar form, that's a
  MantaUI change, not a plugin change.
- **`host` accepts ONLY `"mac"` in v2.** Anything else fails with
  `host: only "mac" is supported`. Other hosts are not implemented;
  adding them is a design decision.

### Shared-module rule

`src/shared/pluginManifest.mjs` is the only place that parses + validates
manifests and computes `buildEnv`/`resolveCwd`/`evalIf`. **Never copy
manifest logic into the executor or the server.** Adding a new validation
rule there is reflected in every consumer and every test. The single
exception is `host`-routing in the executor — `plugin.write` is a
built-in that runs the same validator, writes the YAML to
`~/.manta/plugins/<name>.yaml`, and rescans.

### Hot reload + registry publish

- The executor `fs.watch`es `~/.manta/plugins/` (500ms debounce) and
  rescans on change, at startup, and on every SSE (re)connect.
- After every scan, the executor PUTs `/api/plugins/registry` to
  manta-server (Bearer auth, same header helper) with the current rows
  — including INVALID manifests with their `error` so Settings and
  `plugin_list` can show parse failures. Server keeps it in-memory only
  (`src/server/plugins.mjs`); the executor republishes on every reconnect,
  covering server restarts.
- Adding/editing a YAML does NOT require restarting MantaUI or the
  executor.

### `plugin.write` built-in

The only hard-coded capability in v2 is `plugin.write`: a `capability:"plugin.write"`
job validates its YAML payload, writes `~/.manta/plugins/<name>.yaml`,
rescans, and returns `{name, valid: true}` — or the validator errors
verbatim. Everything else is a manifest lookup. The runner has NO
`HANDLERS` map and NO `CapHandler`/`CapCtx` indirection — only a
`plugin.write` branch and the manifest runner. Adding capability #N is
writing one YAML file, not editing TypeScript.

### Trust model (toggle only)

The "Run plugins on this machine" toggle in **Settings → Plugins** (desktop
only, `MobileSettings.tsx` untouched) is the ONLY gate. Default OFF. The
executor gates itself at startup on `pluginsEnabled`. With the toggle
OFF, the plugin system is dormant: no scan, no registry publish, no job
dispatch. There is no per-plugin confirmation — every plugin under
`~/.manta/plugins/` runs whatever commands it says. The folder is treated
like `~/.ssh/authorized_keys`: only the user (or the AI on their explicit
request) puts files there.

The config rename `capExecutorEnabled` → `pluginsEnabled` is a one-time
migration in `src/main/config.ts` (`src/shared/configMigration.mjs` is the
electron-free, unit-tested core). The v1 fields `iosBuildRepoPath` /
`iosSimulatorName` were DROPPED — there is no auto-generation of a
manifest from the legacy fields; the user re-authors once via the AI.

### Deletion of the TS handler layer (BET-189's hard rule)

The deletion list at the bottom of BET-189 is a deliverable, not a
suggestion. v1's `HANDLERS` map + `CapHandler` type consumers in
`capExecutor.ts`, the per-plugin TypeScript handlers, and the v1 AI tool
`ios_build` are gone. Re-adding ANY of them is the wrong fix — extend the
shared manifest module instead. Adding a new executor host is a v3
decision.

### Sweep-alignment timeout cap (30 min)

`parseTimeout` in `src/shared/pluginManifest.mjs` caps manifest timeouts
at 30 minutes. The reason: the server sweep
(`src/server/capabilities.mjs` `sweepCapJobs`) fails any `running` job at
30 min; a longer manifest timeout would be killed by the sweep anyway, so
raising the cap is impossible without raising the sweep (out of scope).
The executor's own per-job abort is 25 min — below the cap on purpose so
the Mac fails first and reports properly.

### macOS PATH gotcha (still true)

GUI-launched Electron apps do NOT inherit the user's shell PATH.
`Homebrew`/`nvm`-installed `npm`/`npx`/`pod` are invisible to a spawned
child and `exec` fails ENOENT even though the same command works in
Terminal. `capExecutor`'s `exec` builds its env as
`{...process.env, PATH: "/opt/homebrew/bin:/usr/local/bin:" + (process.env.PATH ?? "")}`
(Apple Silicon + Intel Homebrew). The ENOENT rejection message tells the
user to install via Homebrew — never silently swallow it.

### busConsumer (one SSE code path, still true)

`src/main/busConsumer.ts` is the ONLY SSE consumer in `src/main/`. Both
`desktopNotify` (filter `kind === "desktopNotify"`) and `capExecutor`
(filter `kind === "capJob"` + catch-up via `onConnect`) build on it. No
module-level singletons — each `createBusConsumer` call owns its own
state. `desktopNotify.ts` is ~40 lines; `capExecutor.ts` adds zero SSE
plumbing of its own.

