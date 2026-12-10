# Project cwd resolution (resolveProjectCwd)

Read this on demand: creating a tmux window or opencode session, ~ in a cwd. Moved out of the root AGENTS.md with the text unchanged.

## Patterns worth knowing

- **New window / new chat-session cwd inheritance** — every code path that
  creates a tmux window or an opencode session resolves the cwd through ONE
  helper, `resolveProjectCwd(sessionName, inputCwd)` in `buildHandlers`
  (`src/server/rpc.mjs`). It is the SOLE resolver — HTTP-only means there is no
  longer a desktop-main copy (the old `src/main/index.ts` duplicate was deleted
  with the SSH path). Applied by all four consumers: `tmux:new-session`,
  `tmux:new-window`, `opencode:fork-session`, `opencode:clear-session`.
  Precedence (BET-120): **explicit non-tilde cwd → stored project `defaultCwd`
  in config → LIVE tmux session dir (`listProjects()` first-window pane path) →
  `"~"`** as last resort. The live-tmux fallback matters because the stored
  config (`~/.manta/config.json` `projects[]`) is only populated by the
  desktop project-create flow and is empty/stale for sessions created any other
  way — without it, every new window silently dropped into `$HOME`. **Renderer
  must pass `cwd ?? ""`** (or omit it), NOT `cwd || "~"` — the literal tilde
  would defeat the resolver. Tests: `src/server/rpc.test.mjs` covers empty /
  tilde / explicit / stored-meta-precedence / live-tmux-fallback.
  - **GOTCHA — opencode does NOT reject a tilde dir; it silently corrupts
    it.** `resolveProjectCwd` deliberately returns a possibly-tilde path
    (`~/projects/x`) — it picks *which* cwd, not an absolute one. opencode's
    `session.create` requires an absolute directory and resolves a
    tilde-relative one against its OWN server process cwd (the remote
    `$HOME`), persisting the corrupt `/home/<user>/~/projects/x` into session
    metadata forever. Expansion is therefore mandatory at the **single
    creation chokepoint**, NOT in `resolveProjectCwd`: `createSession`
    (`src/server/opencode.mjs`) expands a leading `~` itself via `expandTilde`
    (from `src/shared/paths.mjs`) against the server process's own `$HOME` —
    the renderer (desktop + mobile) reaches it the same way over `/rpc`.
    `forkSession` is unaffected — it inherits the parent's directory from
    opencode and passes no cwd. Regression tests:
    `createSession expands a leading ~ …` in `src/server/opencode.test.mjs`
    (red/green verified). Do NOT "simplify" by moving expansion back into a
    caller — the chokepoint is what makes the corruption unreachable.
  - **GOTCHA — tmux does NOT expand `~` either; it silently falls back to
    `$HOME`.** `tmux new-window -c '~/foo'` and `tmux new-session -c '~/foo'`
    BOTH accept the literal tilde but resolve it against the tmux server's
    own cwd (typically `$HOME`) and exit code 0 — silently landing every
    project created with the UI's default `~` cwd in the home directory.
    This is the BET-307 tmux-side chokepoint: `tmux.mjs`'s
    `resolveCwdOrThrow` is the single place a caller-supplied cwd becomes a
    real directory handed to tmux or opencode. It expands `~` via the
    shared `expandTilde` (now living in `src/shared/paths.mjs` — three
    copies used to live in `tmux.mjs`, `opencode.mjs` and `pluginManifest.mjs`,
    all deleted) and rejects a missing directory with a loud error before
    any tmux call (and before any orphan opencode session is created in
    chatMode). Applied at exactly three sites: `newSession`, `newWindow`,
    and the exported `newWindowGetIndex` (which `rpc.mjs:363` calls
    directly for fork-session). Regression test: `resolveCwdOrThrow` cases
    in `src/server/tmux.test.mjs` + the `node -e` e2e in BET-307. Do NOT
    "simplify" by passing the cwd through unchanged — the chokepoint is
    what makes the silent `$HOME` fallback unreachable.

