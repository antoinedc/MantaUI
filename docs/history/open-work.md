# Open work list as of 2026-05-18

Background and history, moved out of the root AGENTS.md with the text unchanged. Not loaded into any session: read it only to learn why something is the way it is.

## Open work (as of 2026-05-18)

- **Open subagent as its own chat-mode window.** Phase 1 ships read-only
  inline subagent rendering (see "Subagent rendering" section above).
  Phase 2 is the "Open as session" affordance: a button on the TaskBody
  header that creates a fresh chat-mode tmux window stamped with the
  child's existing opencode sessionId — no new opencode session. The
  plumbing is server-side: `src/server/tmux.mjs` `newWindow` +
  `maybeCreateChatSession` (add an `existingSessionId` short-circuit so it
  stamps the child's id instead of creating a session); the
  `opencode:fork-session` handler in `src/server/rpc.mjs` is the template to
  copy minus the fork POST. Needs a new `opencode:adopt-session` `/rpc`
  channel + httpApi method, ensuring `rememberSessionDirectory`
  (`src/server/opencode.mjs`) runs so the per-directory SSE stream opens
  before the renderer mounts the panel.
- **Global model preference** — `AppConfig.defaultModel` (Settings UI, persisted to `config.json`). New sessions and `/clear` fall back to this when no per-session localStorage entry exists. `/clear` also carries the current per-session override forward to the new session id before refresh.
- **Live refresh polling** — sidebar updates only on MantaUI's own actions.
- **Command palette (⌘K)** — fuzzy switch + actions (~150 lines).
- **Reconnect-on-drop UI** — HTTPS has no reconnect banner today.
- **Mobile create flow** — `+` on the mobile session list currently only
  re-syncs; the new-session/new-project modal (desktop `Sidebar.tsx`) is not
  yet lifted into a mobile sheet.

