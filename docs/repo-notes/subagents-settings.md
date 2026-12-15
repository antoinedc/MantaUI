# Subagent management (Settings → AI)

Read this on demand: SubagentsCard, subagent agent blocks. Moved out of the root AGENTS.md with the text unchanged.

## Subagent management — auto-register + activation toggle (BET-123)

Settings → AI tab → `SubagentsCard` (mounts after `ProvidersCard`; **desktop
only**, same as BET-121 — not in `MobileSettings.tsx`). opencode's `task` tool
has no `model` argument; the only way to run a subagent on a chosen model is a
NAMED agent in `opencode.jsonc`'s `agent` key, dispatched via
`task(subagent_type: "<name>")`. On V2 an `agent` write is a config-file edit
followed by `POST /api/location/reload`, so it applies live — no restart, no
running turn ends.

**Maximally permissive, not opt-in.** Every model in
`window.api.opencodeModels()` gets an `agent` block automatically; the user
DEACTIVATES the ones they don't want, rather than hand-picking which to add.
One row per model, sourced from the model list — NOT from the configured
agent blocks — so a not-yet-registered model still shows up.

- **Naming**: `deriveSubagentName(providerID, modelID, taken)` in
  `src/shared/subagentSync.mjs` (pure, tested). Prefers the `modelGuide.mjs`
  catalog family key (`haiku`, `sonnet`, `gpt-4o`, ...) via the exported
  `familyKey()`; falls back to a slugified modelID, then providerID, then
  `"model"`. Collisions get a numeric suffix (`-2`, `-3`, ...), case-
  insensitive against the taken set.
- **Deactivation = the agent block is ABSENT from opencode.jsonc**, not a
  flag inside it (an `agent` block can't safely carry arbitrary MantaUI metadata
  without risking opencode rejecting unknown keys). The set of deactivated
  models is MantaUI-side state: `AppConfig.deactivatedSubagents: string[]`
  (`"providerID/modelID"` strings), persisted through the EXISTING
  `configGet`/`configUpdate` channels — no dedicated IPC channel was added
  for this; it's exactly a plain config field, same as `skillRegistryUrls`.
  NOT in `sharedConfig.mjs`'s `SHARED_CONFIG_KEYS` (device-local for now,
  matching that module's device-local-by-default stance for anything not
  explicitly listed there).
- **Reconciliation**: `reconcileSubagents({models, existingAgents,
  deactivated})` in `src/shared/subagentSync.mjs` (pure, tested) diffs the
  model list against the configured blocks + the deactivated set →
  `{upsert, remove}`. A model already registered is left untouched (preserves
  a user-renamed name/description); a block whose `model` doesn't match any
  known model is NEVER touched (a user's hand-made agent survives). The I/O
  wrapper `syncSubagents({models, deactivated})` in `src/server/providers.mjs`
  reads `opencode.jsonc`, reconciles, and applies via the EXISTING
  `setSubagents` writer (the single config writer: file edit + reload, see
  the AppConfig section above). A deactivated model's block is removed from
  opencode.jsonc by the same writer — upserts and removes alike hot-apply. No-op diffs skip
  the write
  entirely, so it's safe to call on every card open AND every activation
  toggle (`opencode:sync-subagents` RPC channel — mirrors `get`/`set-subagents`
  1:1). Idempotent: running it twice against its own output is a no-op.
- **Restart**: `opencode:restart` (`src/server/opencodeAdmin.mjs`,
  `restartOpencode()`) runs `systemctl --user restart opencode-serve` via
  `execFile` with a fixed argv array (never a shell string — no injection
  surface; it takes no external input). This is opencode's OWN systemd service,
  **separate from manta-server**, and restarting it DOES drop every in-flight
  opencode turn across every chat-mode window. Since V2 it is reserved for
  explicit user action (the Settings restart affordance, the provider connect
  flow that must re-auth) and the upgrade flow — a subagent or any other
  config edit never triggers it.
- Desktop reaches all of this the same way as every other opencode/data
  channel post-pairing: `window.api` is swapped to `httpApi` in `main.tsx`
  (`/rpc` to manta-server), so there is no separate Electron `ipcMain.handle`
  wiring for subagent channels — the `preload/index.ts` methods exist only as
  the `Api` type source + a residual pre-HTTP-mode implementation.
- Context-size badge (`Nk`) is `formatModelContextSize()` in `chatUtils.ts`
  (tested) — the single source for the `Math.round(context/1000)k`
  expression; `ModelPicker.tsx` and `SubagentsCard.tsx` both import it rather
  than re-deriving.
- Tests: `src/shared/subagentSync.test.ts` (naming + reconcile, 18),
  `src/server/providers.test.mjs` `syncSubagents` describe block (7),
  `src/server/opencodeAdmin.test.mjs` (restart, 3), `formatModelContextSize`
   in `chatUtils.test.ts` (2). All pure/injected-I/O — no real opencode.jsonc
   or systemctl call in the suite.

