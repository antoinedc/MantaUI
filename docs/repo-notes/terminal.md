# Terminal, PTY, tmux and mouse mode

Read this on demand: Terminal.tsx, xterm, PTY, tmux config, mouse. Moved out of the root AGENTS.md with the text unchanged.

## Mouse mode — design decision, do not re-litigate

**Mouse is ON through the whole pipeline (tmux + claude).** This matches what
claude does in a native terminal: wheel scrolls claude's conversation,
drag-select goes to claude.

A previous design tried to turn mouse OFF in both tmux and claude so xterm.js
could own selection and drag-select wouldn't snap. That broke wheel-scroll
inside the claude TUI: xterm.js falls back to wheel→arrow keys in alt-screen,
and claude treats up/down as prompt-history navigation. Claude even surfaces
this with a "Scroll wheel is sending arrow keys · use PgUp/PgDn to scroll"
hint, which is its way of telling you mouse forwarding is broken.

Do NOT reintroduce:
- `tmux set -g mouse off` overrides at attach time.
- `CLAUDE_CODE_DISABLE_MOUSE=1` in the claude launch command.
- xterm.js parser handlers that swallow DECSET 1000/1002/1003/1006 enables.

If a user reports drag-select "snapping to bottom" while *in shell scrollback*
(not the claude TUI), the culprit is usually a tmux `copy-pipe-and-cancel`
binding on `MouseDragEnd1Pane`. `-and-cancel` exits copy mode, which snaps
the viewport. That's a tmux-side rebinding (e.g. `copy-pipe-no-clear` plus
`set-clipboard external`), not a MantaUI-side override. The claude TUI itself
does not enter tmux copy mode for drags — claude has its own mouse tracking
and tmux passes through.

## Tmux config approach — drop-in, no surprises

MantaUI does NOT modify `~/.tmux.conf` automatically. Settings shows config
status read-only; `tmuxSetupConfig` exists but is opt-in via UI only.
Backup at `~/.tmux.conf.pre-MantaUI` on the remote if it was ever modified.

<!-- from "## Patterns worth knowing" -->

- **One PTY per active project**, kept mounted across renders. Switching
  between sessions inside a project uses `tmux select-window` over the
  local tmux socket (no PTY reconnect).
- **OSC 52 → Mac clipboard** via custom parser handler in `Terminal.tsx`
  (xterm.js's built-in addon-clipboard doesn't work in Electron because
  `navigator.clipboard.writeText` is gated on user gesture).
- **ResizeObserver skips fit when container is hidden** (< 50px). Without
  this, switching projects re-flows scrollback at min width.
- **Active-effect resize dance** (`Terminal.tsx`) does wide-then-narrow on
  re-activation to un-wrap lines cramped while hidden. Don't simplify this;
  a naive shrink-then-restore doesn't actually coalesce wrapped lines.
- **Shift+Enter → newline** in `Terminal.tsx`. xterm.js routes input through
  a hidden textarea; the browser default for Shift+Enter there is to insert
  `\n`, which the inner claude TUI then receives as submit. We catch the
  event in `attachCustomKeyEventHandler`, call `preventDefault()` to kill
  the textarea side, and manually `ptyWrite("\x1b\r")` — the same sequence
  iTerm2's `/terminal-setup` sends. Don't drop the `preventDefault()`.

- **OSC 8 hyperlinks → `linkHandler` on the xterm constructor** (`Terminal.tsx`, #1892). xterm's default
  handler calls `window.open()` with no URL, which the Electron main process denies, so a click (Claude's
  sign-in link) did nothing. The handler parses the address with the shared http/https policy
  (`src/shared/externalUrl.mjs`, also behind `windowSecurity.ts` and the `openExternal` IPC handler,
  `openExternalChecked`) and opens it through the Electron preload's `openExternal` directly when present (the HTTP adapter's
  `window.api.openExternal` swallows a preload rejection and retries via `window.open`, so the error
  would never surface), else `window.api.openExternal` (web/mobile); a refused address or a failed open
  shows a fixed-text error toast (never the address: a sign-in link carries a one-time state). `WebLinksAddon` (plain URLs) is separate and unchanged. `Terminal.test.tsx` mounts the
  component with xterm stubbed (also with the real HTTP adapter and a rejecting preload) and fails if the
  `linkHandler` registration or the direct preload call is removed.
