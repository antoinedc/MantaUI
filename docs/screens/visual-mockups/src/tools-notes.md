# Editing toolset: working notes (not finished)

28 Dec 2026. Status: **research and design decisions only.** `tools.html` is not built and the spec's resize step is not yet
replaced. This file exists so the next session starts from here; delete it when `tools.html` and the spec update land.

## Decisions reached (to draw and to write into the spec)

**Tools in.** Asked for: Resize, Move, Draw (Pen, Arrow, Box). Proposed: Edit text, Delete element, Undo / Redo, "select
what it sits in" (needed to reach a container).
**Tools out, one line each.** Duplicate (say it in a note; odd on script-drawn pages). Align and snap guides (the layout
aligns; moves are reorders). Multi-select (every operation acts on one named element; pick the container instead). Adding
a design box, arrow or text (a drawing shows where, the words say what). Colour and spacing (free values leave the
product's palette; say it in words). A separate Text tool (every mark already carries words, shown beside it). Resizing a
drawing (redraw it). Free placement of design elements (see Move).

**Toolbar.** Select · Pen · Arrow · Box | Undo · Redo. Words, not icons. A draw tool makes one mark, then returns to
Select with the mark's words field open (this is also what lets a phone scroll again).

**Move (point 2).** Moving changes order: drop between siblings, or into another container of the same board; an
insertion line shows where; the rest of the layout reflows. A board moves among boards the same way. No free placement
for design elements; drawings are placed freely. Drag starts from a grip on the selected element (a drag on the body
still moves the canvas). No-drag way: Earlier / Later buttons that walk the slots in document order, in and out of
containers, skipping hidden ones. If the layout ignores the new order, say "the layout decides the place here".
Strongest argument against: it cannot express "nudge this 12 px" or an overlap.

**Two kinds of mark (point 3).** Changes to the design (resize, move, text, delete) act on real elements and show as
"yours · not built yet". Drawings sit on top in one marker colour and always mean "look here": never built as drawn. The
note box shows what the agent is told ("Arrow from Start button to Meter"). With no words it is sent as "look here" and
the agent must answer in words. Strongest argument against: someone draws a box expecting a box.

**Mode (point 4).** One mode, inside the existing "Add a note": pressing it shows the toolbar with Select active, which
behaves as today. Every edit is a numbered note in the one Send. Esc: draw tool → Select → nothing selected → leave.
Strongest argument against: the label "Add a note" undersells moving and drawing; alternative to offer is renaming it or
a separate Edit button.

**Coming back (point 5).** One note per element holding words plus up to four changes; each drawing is its own note.
Changes apply at once (the note is created on the first change); previews are derived from the notes, so undo restores a
snapshot and re-derives. Checked on a clean next version, on the note's own screen:
- resize: measured, within 4 px;
- move: same container and same neighbours as the preview showed at Send;
- text: the element's text equals yours;
- delete: the element is no longer found (weaker: it could have been renamed; worded "not found in v4");
- drawings and word-only notes: **not checked**; listed as "answered, not checked: yours to judge" with the agent's reply.
Unmet stays open with asked, found and the agent's reason. Undo history lasts for the session; the drafts themselves are
kept on the box.

**Operations for voice later (point 6).** `resize(element, width?, height?)`, `move(element, container, before | end)`,
`set-text(element, text)`, `delete(element)`, `mark(kind, board, from?, to?, words)`, `note(element, words)`, `undo`,
`redo`.

**Phone (point 7).** By finger: select, resize (44 px handles and − / +), move by Earlier / Later, text, delete, undo,
redo, and drawing one mark at a time (the page cannot scroll over a board only while a draw tool is armed). Left out:
dragging to move. iPhone native still has no notes on a page at all.

**Three decisions for the user.** (1) the proposed extras: text, delete, undo/redo; (2) move = reorder, no free
placement; (3) one mode inside Add a note.

**Wording.** The product already says "Remove" for taking a note out of the list (`PageNotes.tsx`), so the design change
is "Delete this element" / "Put it back", never "Remove".

## Example page plan

Copy `template.html`; drop voice, diagram, shapes, steps and the table. Keep "Show" and "Start a sandbox" to prove the
mockup still works after editing. Name more parts (`Title row`, `Body`, `List`, row names, the board itself). Simulated
v4: builds sizes except rows; builds moves except into the title row; refuses to delete the Start button; drops the
footnote; drawings answered, not checked. Disable the tools on v4 with the reason. Tests to write: undo returns the
exact original markup and rects; a click on "Start a sandbox" still works after every kind of edit; no outcome without a
measurement.

## Libraries (npm week 21–27 Dec 2026; sizes are own esbuild bundles, minified / gzipped)

| Library | Version (date) | Licence | Downloads / stars | Size | Verdict |
|---|---|---|---|---|---|
| perfect-freehand | 1.2.3 (1 Feb 2026) | MIT | 6.0 M · 5,915 | 4.5 kB / 2.0 kB | **Adopt** for the pen |
| moveable | 0.53.0 (3 Dec 2023) | MIT | 0.11 M · 10,760, last push 3 Jun 2024 | 249 kB / 81 kB | Out: unreleased for three years; 14× today's in-page script |
| selecto | 1.26.3 (3 Dec 2023) | MIT | 0.88 M | 64 kB / 20 kB | Out: multi-select is out |
| interactjs | 1.10.29 (22 Nov 2026) | MIT | 1.0 M · 12,948 | 100 kB / 30 kB | Out: only gestures, which pointer events already give |
| sortablejs | 1.15.7 (11 Feb 2026) | MIT | 5.3 M · 31,201 (stars 1 day old, library) | 37 kB / 12.9 kB | Out: see test |
| roughjs | 4.6.6 (20 Nov 2023) | MIT | 30.3 M | 27 kB / 9.2 kB | Out: plain SVG is enough |
| konva | 10.14.0 (9 Dec 2026) | MIT | 3.3 M · 15,565 | 196 kB / 60 kB | Out: a canvas layer; SVG stays sharp when zoomed and is in the page |
| fabric | 7.4.0 (18 May 2026) | MIT | 1.4 M | 299 kB / 93 kB | Out: same |
| @excalidraw/excalidraw | 0.18.1 (20 Apr 2026) | MIT | 2.9 M · 138,230 | not bundled here (31 dependencies) | Out: a whole editor |
| @zumer/snapdom | 3.11.1 (23 Dec 2026) | MIT | 1.3 M | 366 kB / 130 kB | Option for a picture of a drawing |
| html-to-image | 2.3.59 (28 Dec 2026) | MIT | 13.6 M | 321 kB / 106 kB | Option, same |
| tldraw | — | paid licence | — | — | Out |

Today's in-page note script is 17 kB (`src/server/pinScript.mjs`) and is put inline into every page.

**Own test, Chrome 148, each library inlined in a frame with `sandbox="allow-scripts"` and the page policy, inside a
container scaled to 80%:** all six ran with no network request and no console message.
- sortablejs: reorders within and across containers, but it moves the real element while the pointer is still down, and
  its drag copy ignores the zoom (240 px wide for a 192 px element, centre 33 px off the pointer).
- interactjs: drag and resize events fire; distances are screen pixels, so they must be divided by the zoom.
- moveable: handles sit exactly on the scaled element and sizes come back in layout pixels. It works; it is ruled out on
  age and size.
- perfect-freehand: returns the outline of a stroke; no DOM needed.
- snapdom and html-to-image: both made a PNG of an element inside the locked frame (13 kB as text for a 262 px box at
  2×). So a picture of a drawing can be made by the page itself; the written description stays the contract.

Not tested: konva, fabric, roughjs and selecto in the frame (sizes only); Excalidraw's size; Safari; the app's Chromium 126.

Conclusion: adopt perfect-freehand; write resize, move, the insertion line and undo in the box's own script (an estimate
of about 250 lines, not yet written), because the candidates either expect to own the layout or weigh more than the
whole script they would join.

## Guides read (modern-web-guidance)

`drag-and-drop` (grip handle with `touch-action: none` on the handle only, pointer capture, one pointer, Escape cancels,
a drop marker instead of shifting, move once on release, visible move buttons, live announcement, reduced motion),
`move-dom-element-without-losing-state` (`moveBefore()` with a feature check and `insertBefore` fallback: Chrome 133+,
so the app's Chromium 126 needs the fallback), `ime-safe-enter-submit` (for the text field). Deviation to state: the
guide draws the marker with `position: fixed` and no transformed ancestors; the boards are zoomed, so the marker goes in
the overlay layer instead.
