# Working notes for v3 of the example (Figma-like canvas). Delete when the page and spec carry this.

Status 28 Dec 2026: research started, NOTHING built yet. Page and spec are still v2 (tip 66d7e8eab6).

## The user's two messages
1. Toolbar inside the canvas like Figma; double-click to go deeper; no controls next to the element; should feel familiar to a Figma user.
2. "research how other tools do it, it should stay basic, moving elements around, changing text, resizing but intuitive";
   look for open-source libraries that help.

## Done
- Figma help pages fetched and saved in the research library: "Figma Design canvas conventions: toolbar tools,
  selecting nested layers, moving in auto layout, zoom, comments" (5 pages stored; size label, text editing, H and
  nudge are from search excerpts only; the letters V, Shift+P, Shift+L and a keyboard resize shortcut are NOT verified).
- Library entry from v2 still fresh: "In-page editing libraries … in a sandboxed frame" (moveable, interactjs, sortablejs …).
- Guides to retrieve again before writing code: modern-web-guidance skill is loaded; no search run yet this round.
- playwright-core is installed in /tmp/opencode/task-e0845a3a/pw (scratch, may be wiped).

## Not done
- Research of other tools (Webflow, Framer, Onlook, Builder.io, Plasmic, Cursor's visual editor, Claude's design
  editing, devtools; Canva, Excalidraw): none fetched yet.
- Libraries, looked at again: GrapesJS, Craft.js, Puck, Onlook, Moveable, Selecto, interact.js, dnd-kit (its plain DOM
  package), pragmatic-drag-and-drop, SortableJS, @panzoom/panzoom. Numbers, and a real try of the best one or two in
  the example (plan: Moveable for handles, dnd-kit or pragmatic-drag-and-drop for move, panzoom for the canvas).
- The rework itself, the checks, the spec, the two new blocks on the page.

## Design plan (settled in thought, not yet drawn)
- Scope: move, change text, resize. Around them: select and go deeper, undo/redo, pan and zoom, comment. Draw is one
  quiet toolbar entry (pen; arrow and box behind it). Delete is the Delete key only. No Size / Place / Text rows.
- Toolbar floating bottom-centre of the canvas, icons with tooltips and shortcut letters, one active tool:
  Use (the mockup's buttons work) · Move (V) · Hand (H, Space held) · Text (T: one click edits a text) · Comment (C) ·
  Draw. It replaces the strip above the boards and "Add a note" as the way in. The head button becomes the quiet
  "3 changes · Send" (list on request), with Undo / Redo beside it. Shortcuts never fire while typing.
- Select: hover outlines what a click would select; click = outermost part of the board under the pointer;
  double-click or Enter = one level in; double-click on text = edit in place; Shift+Enter = parent; Tab = sibling;
  Ctrl/Cmd-click = deepest. Esc: leaves text editing, then goes out one level at a time (asked in the brief; Figma's
  Esc clears the selection, so this is a departure to report).
- Move: drag the element; a line shows the place; arrow keys reorder. Boards reorder by their name (not free: a
  board's position on the canvas is not part of the page; report as a departure).
- Resize: small square handles on the corners, edges draggable, size label under the selection. The label also says
  when the layout decides ("asked 274 · layout gives 290"). Keyboard resize: Ctrl/Cmd + arrows (unverified as Figma's).
- Comment: a pin, with a small bubble at the pin (text, Add, Esc). A drawing opens the same bubble for its words.
- Canvas: Ctrl/Cmd-wheel and pinch zoom; Space-drag and Hand pan. Inline on the proposal page a plain wheel scrolls
  the page; "Open full size" (a dialog filling the window) shows the product behaviour, where the canvas fills the
  viewer and the wheel pans.
- The mockup's own switcher: one slim row in the mockup's head. Simulated voice: a mic button opening a small list.
  Outcome sentences (voice answers, "Not done") become a short message above the toolbar. No hint lines.
- Phone: Use, Select, Comment; tap selects, tap again goes in, tap a selected text edits it; 44 px handle targets;
  Undo / Redo buttons. Left out: drawing, hand and zoom (the page scrolls), shortcuts.
- Two open decisions, if still real after the research: (1) which tool is on when a mockup opens (Use recommended);
  (2) whether ordinary pages without boards get the toolbar too, in place of "Add a note".
- Keep: derived previews and snapshot undo, one Send, clean checks on the next version, perfect-freehand, the checks
  folder (rewrite to the new behaviour), `data-feedback` ids on blocks that stay.
