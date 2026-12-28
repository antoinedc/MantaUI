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

## Update 2 (research done, build starting)
Library entries saved: "Visual editors on live HTML and simple canvases…" (Lovable, v0, Cursor, Onlook fetched; Webflow, Framer,
Canva, Builder from search excerpts) and the libraries entry (dnd-kit, pragmatic, panzoom, GrapesJS, Craft.js, Puck added).
Figma pages read by curl confirm: size in a blue label under the selection; double-click or Enter edits text; V = Move.
H (hand) and P (pen) are NOT confirmed from a page read.

What the research changed:
- The toolbar inside the preview, bottom centre, with select / text / draw / comment is exactly Lovable's shape: keep it.
- Text tool: one click on any text edits it (Lovable, and it spares three double-clicks on real nested HTML).
- On live pages most tools select the element under the pointer and go UP; Figma selects the outer thing and goes IN.
  We follow Figma (user asked) and add: hover outline + name tag, Ctrl/Cmd-click deepest, Text tool straight to a text.
- Resize handles on live HTML are rare (v0, Claude Design); most use a panel. We keep handles, and the size label says
  what the layout really gives.
- Pending edits + undo + one Send/Apply is common (v0, Lovable): keep.
- Shortcuts only while the canvas has focus (Lovable keeps them off by default; WCAG 2.1.4).

Libraries: tried dnd-kit/dom and pragmatic-drag-and-drop in a locked frame under 80% scale (harness, not the example).
dnd-kit reorders and clones in the real DOM mid-drag (breaks derived previews / exact undo), 36 kB gz. pragmatic = native
drag, no finger start in the simulation, gives only "over which element". Neither computes the gap in a container.
Verdict so far: keep own code for select / move / resize (reasons above), keep perfect-freehand, try @panzoom/panzoom
(3.8 kB gz, MIT) in the real example for pan / zoom / pinch and adopt it if it holds.

Build plan: src/v3/ holds the new pieces (markup.html, style.css, script parts) and src/rework.py applies them to template.html.
Tools: use | move (V) | hand (H) | text (T) | comment (C) | pen/arrow/box (P). S.adding = tool != use.
Selected element is covered by an overlay box that takes the drag (mouse and finger); dblclick goes in; corners + edges resize.
Full size = <dialog popover="manual"> (not showModal: Esc must step out one level, a modal's Esc closes it).
Head: Undo, Redo, "N changes" (popover list), Send, mic (simulated voice popover), full size. No hint lines.

## Update 3 (stopped here: pieces written, NOT yet applied, nothing tested)
template.html and proposal.html are still v2 (untouched). The v3 pieces are in src/v3/:
style.css (new rules), markup.html (new example section), js3.js (canvas, pointer, full size), js4a.js (overlay, pick,
select, resize), js4b.js (drag to move), js4c.js (text in place, Delete, comment bubble), js4d.js (toolbar, keys, changes
list). `python3 src/v3/rework.py` applies them to template.html ONCE (it asserts the v2 line anchors, replaces the old
script ranges bottom-up, patches say / endDraw / moveTo / Send / reset, swaps the markup, drops dead CSS, prints leftovers).
It has never run to the end: expect small fixes. Line numbers in it are "old.js" = template line - 524.
Next: run rework.py, fix leftovers, `python3 build.py`, act as a Figma user in Chrome, then: shrink the rest of the page,
add the two blocks ("How other tools do it", "What we could build on"), at most 2 open decisions (which tool is on when a
mockup opens; whether pages without boards get the toolbar instead of Add a note), rewrite src/checks/*.mjs, update the
spec, try @panzoom/panzoom in the real example (bundle in /tmp may be gone: npm i @panzoom/panzoom@4.6.2, esbuild),
delete src/v3 and this file, commit.
Guides retrieved (modern-web-guidance): toolbar, tooltip, dialog, ime-safe-enter-submit; 2d-panning returned nothing.

## Update 4: rework APPLIED and working (do NOT run rework.py again; edit template.html directly, src/v3 is stale and to delete)
Smoke run in the locked frame (desktop, Chrome): select → double-click in three levels → edit text in place → Esc ladder →
drag to move → corner and edge resize → arrows reorder → Tab / Shift+Enter / Enter → comment bubble → draw → Space-pan,
Ctrl-wheel zoom, Shift+1 → undo all (exact original) → redo → Send → v4 checks. No console message.
Fixed on the way: thin elements (edge grabbed from outside), markers under the handles, undo with focus on body, toast above toolbar.
Scratch scripts: /tmp/opencode/task-e0845a3a/smoke.mjs and dbg.mjs (may be wiped; not the real checks).
Still to do: phone by finger, full-size view, dark, shrink the rest of the page + the two research blocks + ≤2 decisions,
rewrite src/checks/*.mjs (all eight still test v2 and will fail), spec, panzoom try, delete src/v3 + this file.
