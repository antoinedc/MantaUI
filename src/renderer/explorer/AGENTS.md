# File explorer (src/renderer/explorer/)

Notes for `src/renderer/explorer/`, moved out of the root AGENTS.md with the text unchanged. OpenCode loads this file when you read a file under `src/renderer/explorer/`.

## File explorer (clickable paths + in-app viewer)

Chat sessions turn file paths the box confirms into links; a click opens the
file in a per-session **Explorer** panel (read-only CodeMirror viewer, rendered
Markdown, images/video, optional tree, quick open, expand). Design sources:
`docs/superpowers/specs/2026-11-02-file-explorer.md` (behaviour),
`docs/screens/explorer/contract.md` (exact primitives/classes/constants),
`docs/screens/explorer/mockup.html` (wins on looks),
`docs/screens/explorer/conformance.md` (deliberate differences).

- **Server.** `src/server/filePath.mjs` is the one file-access policy (see
  `/api/peek`, above); `src/server/files.mjs` serves `fs:resolve-paths`,
  `fs:list` and `fs:git-status` (wire types in `src/shared/fsTypes.ts`). Quick
  open reuses `opencode:find-files`. Expected refusals are RETURNED as
  `{ok:false, reason}`, never thrown.
- **Links (renderer).** `pathLinks.ts` (pure detection), `usePathResolution.ts`
  (batched, cached, invalidated by file-changing tools and `resync`), `FileLink`
  in `Linkified.tsx` (the one anchor for a confirmed path; unconfirmed paths stay
  plain text), the remark plugin + `fileContext` in `MarkdownBody.tsx`, and the
  `argPath` slot on `ToolCard`. Ownership is captured at render time as
  `{sessionId, cwd}`; clicks fire `EXPLORER_OPEN_EVENT`.
- **Panel.** `src/renderer/explorer/`: `ExplorerPanel.tsx` (shell, top bar, rail),
  `ExplorerTree.tsx` (headless-tree), `ExplorerViewer.tsx` + `CodeViewer.tsx`
  (CodeMirror 6, colours from the transcript's prism themes via
  `prismHighlight.ts`), `ExplorerQuickOpen.tsx`, `MediaBody.tsx`, `filePeek.ts`
  (authenticated reads + size/binary guards), `layout.ts` (constants),
  `explorerStore.ts` (state).
- **Layout state.** Per session: `manta:explorer:<sessionId>` =
  `{open, ratio, treeOpen, treeWidth}` in localStorage (debounced); the open
  file, tree root, history and Expanded flag are in memory. The right slot holds
  EITHER the Explorer or Artifacts: `setRightPanel(sessionId, "explorer" |
  "artifacts" | "none")` is its only writer — every opener (toggles, ⌘E / ⌘I,
  path clicks, `manta-open-review`) goes through it. Split via
  `react-resizable-panels` v4; a content width under 680 px shows the Explorer
  Expanded.
- **Sidebar button + window corners.** ⌘B hides the sidebar
  (`manta:sidebarHidden`). There is no floating control: the button
  (`SidebarToggleButton`) sits in the sidebar's Workspace header left of search,
  and while the sidebar is hidden `<SidebarRevealButton/>` is the first control of
  the top-left pane header (session header, terminal titlebar, Routines; the
  Explorer top bar in Expanded). Exactly one element owns each window corner:
  App sets `--tl-inset-x` / `--banner-inset-x` / `--pane-inset-x` /
  `--pane-inset-top` (`cornerInsetVars` in `explorer/layout.ts`; the old
  `--sidebar-hidden-inset` is gone) — the top banner reads `--banner-inset-x`, pane
  headers read `--pane-inset-x`. On Windows exactly one header per column stack
  reserves `--titlebar-inset-right`. Full rules: `docs/screens/explorer/contract.md`
  (§Window-corner variables); `tests/visual/window-controls.visual.ts` guards that
  nothing sits under the OS controls.
- **Explorer slide.** The visible chat keeps a collapsible Explorer panel
  (collapsed = closed) that slides on a `flex-grow` transition while
  `data-animating` is on the split (programmatic open / close / Expanded only,
  never a drag); its content holds a fixed width during the slide and unmounts
  after a close. `Segmented`'s active highlight is one `layoutId` pill.
- **SlidePanel.** Fleet's Details slides on the same timing through `SlidePanel.tsx` (a width transition on `--motion-base` / `--ease-out`, `.manta-slide-panel` in `index.css` beside the Explorer's `data-animating` rule; no motion under reduced-motion; content held, `inert`, until the slide ends). Use it for any right-hand panel outside a resizable split; don't hand-roll another slide.
- **Demo seam.** The `explorer` demo state (`?demo&desktop&state=explorer`) serves
  a "manta" workspace (`api/demoExplorer.ts`) over a pretend filesystem
  (`api/demoExplorerFs.ts`, names/sizes equal to the mockup's); the viewer's file
  reads go through `setPeekFetch` in `explorer/filePeek.ts`, which demo mode
  points at the fixture. The `explorer-*` visual rows reach their states by
  clicking real path links. The mockup is drawn dark, so those rows set the
  mockup's theme from the capture's colour scheme; `VISUAL_COLOR_SCHEME=dark
  npm run visual:compare -- <id>` reviews the dark pairing (default light).

