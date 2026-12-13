# Keybindings

Read this on demand: a keyboard shortcut or the voice key. Moved out of the root AGENTS.md with the text unchanged.

## Keybindings

Window-scoped, in `App.tsx`. xterm-internal handlers (⌘C/V/F/K) live in
`Terminal.tsx` and only fire when the terminal has focus.

| Shortcut    | Action                                       |
| ----------- | -------------------------------------------- |
| ⌘N          | New project (workspace)                      |
| ⌘T          | New session in active project                |
| ⌘1..9       | Jump to nth (project, window) in sidebar     |
| ⌥⌘↑ / ⌥⌘↓ | Step prev/next session, wraps both ends     |
| ⌘I          | Toggle the Artifacts panel (chat pane active only) |
| ⌘,          | Open Settings                                |
| ⇧⌘M         | Voice (chat composer): tap toggles recording on/off, hold is push-to-talk |
| ⌘B          | Hide / show the left sidebar (app-wide, persisted) |
| ⌘E          | Toggle the file Explorer (chat session); opening it always shows the tree |
| ⇧⌘E / ⌥⌘E   | Explorer open: expand ↔ restore / toggle its tree |
| ⌘P          | Focus inside the Explorer: quick open |

The Explorer's full keyboard table (viewer, tree, quick open, divider, Esc
precedence) is the "Keyboard" section of
`docs/superpowers/specs/2026-11-02-file-explorer.md`; ⌥⌘E on a pane too narrow
for the tree refuses with a toast (`TREE_TOO_NARROW_REASON`).

The voice row is a capture-phase handler in `src/renderer/hooks/useVoice.ts`,
not a window-scoped `App.tsx` one; while a take is active, `Enter` stops +
sends, `Space` pauses/resumes (only when the composer textarea isn't focused),
and `Esc` discards. The old no-shift binding was retired — it collided with the
terminal's carriage return and sat on Wispr Flow's conflict list.

Flat order for ⌘1..9 / ⌥⌘ navigation comes from `flatSessions(projects)` —
the sidebar's top-down (project, window) tuple list. Don't reorder it without
checking the keybind handler.

