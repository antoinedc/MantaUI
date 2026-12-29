# Visual mockups: boards, editing tools and voice (converged proposal)

28 Dec 2026. Status: **building approved; step 1 in progress.** The user saw the clickable example on 28 Dec 2026 and said "this is
great lets go". The lead took the recommended answers to the two open decisions (§13): **a**, a mockup opens in Use; **b**, other
pages get the same toolbar with only Use and Comment. The paragraphs below are the history that led there.
The page the user reads: `docs/screens/visual-mockups/proposal.html` (one file, no network, works in the locked frame).

Two models (Astra 6.3 and Fable 5.2) each wrote a proposal without seeing the other's, then criticised both. This is the one
converged answer. Where they differed is in §14.

**The user's answers to the first version (28 Dec 2026):** boards on a surface: yes. Diagrams without being asked: yes. The
order of the steps: "order doesn't matter". Resize: "a more complete resizing toolset, including moving things around,
drawing, etc...". So §7 and step 3 are now **editing tools**, and the earlier "left out" list (drawing tools, moving by
hand, editing text) is overruled. The user then said "just update the mockup for now": the build of step 1 is stopped and
nothing is being built from this document. What is still open is in §13.

**The user's answers to the second version (28 Dec 2026):** "can we have a toolbar in the canvas like figma to switch between
the different modes… double clicking to go further… I don't really like controls next to the box, this should feel familiar
to someone using figma", then "research how other tools do it, it should stay basic, moving elements around, changing text,
resizing but intuitive… open source libraries too". §5, §7, step 3, §13, §15, §18 and §19 were rewritten for that; the rest
is unchanged. The three earlier open decisions are gone (the user's answer settled where the tools live; text, delete and
undo are in the example to be judged there); two new ones replace them.

Wording: the product says "note" ("Add a note", "Notes 3"). The toolbar's tool is called **Comment**, as in Figma, with C as
its key; the list is called "changes". If the toolbar is approved, "note" in the head goes away with open decision b.

## 1. The problem

- **Who:** the person reviewing a mockup an agent made, at a desk or by voice.
- **Need:** compare several designs at once, change a size, a place or a text by hand instead of describing it, point at
  something by drawing on it, and say which screen to show.
- **In the way:** a mockup is one page with a hand-made switcher. Nothing tells the app what that switcher can do, so a note
  forgets the screen it was written on, voice can't press anything, and every change has to be put into words.
- **We'd know it worked when:** a note reopens its own screen; an edit made by hand comes back built and checked; "show me the limit"
  ends with that screen showing, or with an honest "not done".

The user's words this answers: "a full on Figma Canva", select, resize, click, comment; "the mockup should maybe declare that
it can take this action... the underlying work to be more declarative".

## 2. What exists today, and what is new

| Concept | Exists? (where) | Today | In this design |
|---|---|---|---|
| Page artifact, versions, lineage | Yes (`src/server/work/artifactBook.mjs`, `pageStore.mjs`) | Stored HTML, served in a frame with `sandbox="allow-scripts"` and the page policy (`src/server/widgets.mjs`, `WIDGET_CSP`) | Unchanged. Boards and diagrams are the same kind of page |
| Head button "Add a note" / "Notes 3" / "Done" | Yes (`src/renderer/work/PageNotes.tsx`) | One button whose words say what it does | On a mockup the toolbar in the canvas replaces it (§7.1). Other pages: open decision b (§13) |
| Notes pinned on an element, numbered markers | Yes (`src/server/pinScript.mjs`, markers in a closed shadow root in the page) | Anchor = marked id, else path, else text quote | Changed: a note also stores its screen (step 1) and may carry up to four changes to its element, or be a drawing (step 3) |
| Marked spots `data-feedback` / `data-feedback-ask` | Yes (`feedbackSpots` in `pageStore.mjs`, read at `deliver`) | Every marked spot is listed under "Asked for feedback" and numbered, with or without a question | Changed (small): a spot with no question becomes an anchor only (§8) |
| Notes list groups "Your notes", "Not placed", "Earlier notes" | Yes (`pageNotesView.ts`) | A sent note counts as resolved as soon as a newer version exists | Changed in step 3 for notes that carry a change: resolved needs a matching check (§7.7) |
| Where drafts live | `pageNotesStore.ts`: "in memory for the session" | Lost when the app restarts | **New** in step 3: kept on the box |
| "Send 3 notes", "It will come back as v4 of this page." | Yes (`PageComposer.tsx`) | One message to the agent, page text fenced as `page-provided` data | Unchanged; more data lines in the fence |
| What a mockup's switcher can do | **No.** Not found in `src/server`, `src/renderer`, `docs/opencode-plugins-v2/manta/tools/deliver.ts` | The switcher is plain HTML the app knows nothing about | **New:** the declaration (§3) |
| Boards, pan, zoom, Fit | **No** | A page scrolls | **New** (§5) |
| Editing tools: resize, move, draw, change text, delete, undo and redo | **No.** Today a note is words pinned on an element | — | **New** (§7) |
| Diagram recipe | **No** | Agents draw diagrams by hand or not at all | **New** guidance, no control (§8) |
| Voice command on a page | Partly (`src/server/voice/commands.mjs`: `open_page`, `go_back`) | Voice can open the newest page, not use it | **New** command and a second, separate choice (§9) |
| Notes on a page on iPhone | **No.** `mobile/native/MantaUI/PageViewerScreen.swift` is "Done, title, version menu, and the page"; no note, pin or feedback code in it | Pages open and switch versions | Unchanged by these four steps (§11). An earlier draft of this proposal assumed notes existed there: wrong |

## 3. The declaration

**Rule:** the mockup marks its own controls and names what must be visible afterwards. Its look stays free.

### 3.1 Three attributes

| Attribute | On | Meaning |
|---|---|---|
| `data-manta-control="<name>"` | a `<select>`; or each button/radio of a choice, with `data-manta-value="<value>"`; or a single button (an action) | "Pressing this sets choice `<name>`" (or runs action `<name>`) |
| `data-manta-shows="<result>"` | an `<option>`, an option button, or an action button | "Afterwards, something carrying this result name must be showing" |
| `data-result="<result> [<result>…]"` | any element the page shows for that screen | The named result. Several names allowed, space-separated (state, theme, width on one root) |

- Names and results: `[a-z][a-z0-9-]{0,39}`. Labels are the control's own words: the `<option>` text or the button's text
  (`aria-label` or `data-manta-label` when the text is not plain). A control's label is its `aria-label` /
  `data-manta-label`, else its name.
- Each option button says its control itself (flat), so nothing depends on nesting. A `<select>` is the one container.
- `data-manta-shows` is optional. Without it only the weaker check is possible (§4).

### 3.2 The optional `manta-views` block

Only for what a control in the stored file cannot say:

1. a choice whose options are **filled by script** (the stored `<select>` is empty);
2. a control the page **draws by script** (it is not in the stored file);
3. a **prerequisite** ("Try again" exists only on the error screen).

```html
<script type="application/json" id="manta-views">
{ "v": 1,
  "choices": { "<name>": { "label": "…", "values": { "<value>": { "label": "…", "shows": "<result>" } } } },
  "actions": { "<name>": { "label": "…", "when": { "<choice>": "<value>" }, "shows": "<result>" } } }
</script>
```

It is inert data. It can describe; it cannot press anything. Every entry must still have a marked element in the live page
when it is used.

### 3.3 Read, validated and stored at delivery

- Read from the stored HTML when `deliver` stores the page (`src/server/work/deliver.mjs`, next to
  `feedback: feedbackSpots(html)`), never by running the page.
- Validated: block ≤ 16 KiB; ≤ 8 choices; ≤ 64 values per choice; ≤ 32 actions; labels ≤ 80 characters, control characters
  stripped; unknown keys refused (Ajv 8.20.0 is already a dependency).
- An invalid or oversized declaration never blocks delivery: the page is stored as a plain page and the reason is returned.
- Stored with the version, like `feedback`. The live page's later reports are compared with the stored list; a control that
  is not in the stored list is never pressed for voice.
- **The agent is told what was read**, in the `deliver` result, so it can fix its own page:

```
Controls read from this page:
- state: 21 options (from manta-views), each names a result
- theme: 2 options, no result named: a change will be reported as "the page changed"
- width: 4 options, no result named
- retry (action): needs state = error; result servers-running
Not read: none
```

Technical choice for @dev: read the attributes with an HTML parser (parse5 8.1.1, MIT, one dependency) or extend the
existing tag scanner of `feedbackSpots`. The flat attributes make either possible. Recommendation: the parser, because the
stored labels are what voice is allowed to say and match.

### 3.4 Worked example: `docs/screens/servers/freestyle-mockup.html`

Today (lines 155–157 and 223–287): three plain selects, a `STATES` table in the script, and a State select filled by script.

```html
<label>State <select id="d-state"></select></label>
<label>Theme <select id="d-theme"><option>light</option><option>dark</option></select></label>
<label>Width <select id="d-w"><option>1280</option><option>1000</option><option>800</option><option>390</option></select></label>
```

Declared (the look does not change):

```html
<label>State <select id="d-state" data-manta-control="state"></select></label>
<label>Theme <select id="d-theme" data-manta-control="theme"><option>light</option><option>dark</option></select></label>
<label>Width <select id="d-w" data-manta-control="width"><option>1280</option><option>1000</option><option>800</option><option>390</option></select></label>

<script type="application/json" id="manta-views">
{ "v": 1,
  "choices": { "state": { "label": "State", "values": {
    "running": { "label": "Usual case",            "shows": "servers-running" },
    "full":    { "label": "Sandbox limit reached", "shows": "servers-full" },
    "error":   { "label": "Couldn’t load",         "shows": "servers-error" }
  } } },
  "actions": { "retry": { "label": "Try again", "when": { "state": "error" }, "shows": "servers-running" } } }
</script>
```

(18 more states in the real file: `idle`, `first`, `started`, `month`, `daily`, `account`, `refused`, `silent`, `server`,
`address`, `off`, `removed`, `settings`, `switching`, `unknown`, `older`, `loading`, `later`.)

Three small changes in the page's own script:

1. it fills the State select from the block instead of a second table, so each label is written once;
2. `draw()` puts the result name on the screen it draws: `$('page').dataset.result = 'servers-' + id`;
3. the "Try again" button it draws carries `data-manta-control="retry"`.

What follows from that, with no further work by the author:

- a note written on "Sandbox limit reached" stores `state: full, theme: light, width: 1280` and reopens it;
- "show me the limit" → the second choice returns `state:full` → the box's script sets the select and fires its change →
  `servers-full` is showing and none of the other 20 results is → "Sandbox limit reached is showing";
- Theme and Width name no result, so a change there is reported as "the page changed", never as a confirmed screen.

## 4. "Done" means the named result is visible

After a press the box's in-page script decides, within 600 ms:

| Verdict | When | Said (voice) / shown |
|---|---|---|
| **Done** | The option names a result; that name is on an element that is showing; no other result of the same choice is showing | "“Sandbox limit reached” is showing." |
| **Changed, not confirmed** | No result named; something changed outside the control itself | "“Compact” was pressed and the page changed. This mockup does not name what should appear." |
| **Not done** | Result named but not showing; or no result named and nothing changed | "“Paused” was pressed, but the mockup did not show it." |
| **Already there** | The named result is already showing | "“Usual case” is already showing." |
| **Nothing pressed** | Prerequisite not met, request unclear, page changed since, or a text or comment is being typed | The reason, or one short question |

- "Showing" = a person can see it: not hidden by `display`, `visibility` or `opacity`, and inside the visible part of the
  boards surface. When the boards were moved away, the script fits them back first and checks again; if it still can't be
  seen, the verdict is **Not done**.
- An option that names no result and was already selected is reported as "already selected, not confirmed", never as showing.
- Setting a dropdown and reading it back never counts. A control wired to nothing gives **Not done** in both checks. (In the
  blind phase Fable's runner reported success for a dropdown with no handler; this rule is the fix.)
- The weaker verdict is always worded as weaker.
- A page can name a result without drawing it. Then it has misreported its own content; it reaches nothing else.

The example page runs this exact check on itself: "Paused" is declared and wired to nothing, and fails by click and by voice.

## 5. Boards (the canvas)

- A page may lay several **named boards** of live HTML side by side: each board is a top-level element with
  `data-manta-board="<name>"`, laid out by the page's own CSS. Two to about twelve.
- Opened **fitted** (all boards visible). The Hand tool (H), or Space held, drags the view; Ctrl/⌘ + wheel and trackpad
  pinch zoom at the pointer; a board's name zooms to it (a 24 px target at every zoom); the zoom figure in the corner, or
  Shift + 1, fits everything again. Keyboard, with nothing selected: arrows move the view, + and − zoom.
- With the Use tool a click inside a board uses the board. A drag starts moving after 4 px, so it never clicks.
- **Full size** (a button in the head): the canvas fills the window and a plain wheel moves the view, as in a design tool.
  In the page, a plain wheel is left to the page. This is how the wheel conflict is settled: the page keeps its scroll, and
  the canvas gets the wheel only when it is the whole window. Esc still steps out of a selection there; the same button
  leaves.
- **Phone (< 760 px): the boards stack in order and the page scrolls as usual.** No transform at all.
- Wide touch screens: a finger moving up or down scrolls the page; sideways moves the boards.
- In the page a plain wheel always scrolls the page (see Full size above).
- Pan and zoom come from the box's in-page script plus the zoom figure and the Full size button, never from the author.
  Technical reason: pointer and wheel events over a frame never reach the app, so the gestures must be handled inside the
  page; the script only sets a transform on the boards' container.
- Without the script (shared public copy, older box, iPhone today) the same page is simply its boards in a wrapping row.
- No drawing tools, layers, free rearranging, or second file format. Zoom is a view, not stored in the page.

### States

| State | When | What the user sees | Primary action |
|---|---|---|---|
| Ideal | Page with boards opens | All boards fitted, names above them | Use a board |
| One board | Only one board marked | A plain page; no zoom figure, no Hand tool | — |
| Zoomed | After zoom or a board's name | Part of the surface; the zoom figure is the way back | Shift + 1 |
| Full size | The head button | The canvas fills the window; the page behind cannot be reached; the wheel moves the view | The same button |
| Narrow | < 760 px | Boards stacked; no zoom, no Hand, no Full size | Scroll |
| A tool is on | Any tool but Use | Clicks go to the tool and never reach the mockup; Space + drag still moves the view | — |
| No script | Public copy, old box | Boards in a wrapping row | Scroll |

## 6. Notes that remember their screen

- When a note is made on a declared page, it stores the current value of each declared **choice** (derived from which named
  result is showing, so it is the screen, not the control's claim) and the version.
- The Notes list says it: "Meter · on “Sandbox limit reached”".
- Opening the note sets those choices again by pressing the page's own controls, then reveals the marker. If a choice can't
  be set, the note still opens and says which screen could not be reopened.
- **Replay uses declared choices only.** Never an action, never a product answer, never anything typed. In the example,
  "Start a sandbox" changes the count and is not replayed.
- The message to the agent carries the screen inside the existing `page-provided` fence (data, escaped as today).
- Messages between app and frame follow the pins pattern: fixed shapes, accepted only from the parent / this frame's window.

**Old mockups** (no marks) open and take notes exactly as today. The script may guess a plain dropdown's current value to
add one text line of context to a note ("made with State = Sandbox limit reached"). A guess is never replayed and never
offered to voice.

## 7. Editing tools

**Changed on 28 Dec 2026 after the user's second round** ("a toolbar in the canvas like figma… double clicking to go
further… I don't really like controls next to the box… it should stay basic, moving elements around, changing text,
resizing but intuitive"). The note box, the grip, the − / + buttons and the strip of tools above the boards are gone. What
follows replaces the earlier §7.

The rule for every choice below: do what Figma does, so nothing has to be learned; depart only where a real web page
forces it, and say so (§7.10).

### 7.1 The toolbar

One floating toolbar inside the canvas, bottom centre: icons, a name and a letter on hover or focus, one tool on at a time.

| Tool | Key | A click does | Asked or proposed |
|---|---|---|---|
| Use | — | Reaches the mockup, as today. On when a mockup opens (open decision a) | **Proposed**: needed once clicks can mean "select" |
| Move | V | Selects; a drag moves; handles resize; double-click goes in | Asked |
| Hand | H, or hold Space | Drags the view | Asked ("like figma") |
| Text | T | Edits the text under the pointer at once | Asked ("changing text"); the one-click tool is a proposal taken from Lovable |
| Comment | C | Pins a small bubble at the element; with something selected, C comments on it | Exists today as "Add a note" |
| Draw | P | Pen; Arrow and Box sit in a small bar above the toolbar while Draw is on | Asked earlier ("drawing"); kept as one quiet entry |

- The toolbar replaces "Add a note" and "Done" as the way in and out on a mockup: no second way to do the same thing.
  Whether other pages get it too is open decision b.
- Letters work only while the canvas or the toolbar has focus, never while typing (WCAG 2.1.4).
- While any tool but Use is on, a transparent layer takes every click, so nothing reaches the mockup. The mockup's own
  switcher above the canvas and voice stay usable.
- Head of the viewer: Undo and Redo (shown once there is something to undo), "N changes" (opens the list; each row can be
  removed), one **Send**, Full size. Nothing else. No hint lines anywhere.
- Left out, each with its reason: placing things freely (a web page's layout decides positions; a free position holds at
  one width only); duplicate, and adding new boxes or text (draw where and say what: the agent builds it); colours and
  spacing (free values leave the product's palette); selecting several at once, alignment guides, rotation, a properties
  panel; a Delete button (the Delete key does it).

### 7.2 Select, and go deeper

- Hover outlines what a click would select. A click selects the **outermost** part of a board under the pointer.
- **Double-click goes one level in**; again goes further; on a text it starts typing. Once inside, a click picks among the
  parts at that level. Ctrl/⌘ + click selects the deepest part directly.
- **Esc goes out one level at a time**, then deselects, then (on another tool) returns to Move.
- Keyboard: Enter goes in (with nothing selected: the first board), Shift + Enter selects the parent, Tab and Shift + Tab
  walk the parts at the same level.
- A part that only wraps a whole board is passed over, so the first click lands on something useful.
- A click on a board's name selects the board; a click on empty canvas deselects.
- The selection shows as a thin outline with the part's name above it and its **size in a small label under it**.

### 7.3 Move

- **Drag the selected element itself.** A line shows the place and the container it will land in is outlined; nothing in
  the page changes until release. Esc cancels. The dragged element follows the pointer, see-through.
- Moving changes the **order**: between two siblings, or into another container of the same board. The layout reflows. A
  board moves among the boards the same way (boards do not float freely: one rule for everything).
- Near the edge of a container the place is beside it, not inside it. Where several edges lie on each other, each further
  step out needs the pointer twice as close (8, 4, 2 px). A part never lands inside another part of its own kind: a row
  dropped on a row goes beside it. Nor does a control (button, link, field) ever land inside another control: it goes beside it.
- Without dragging: the arrow keys move the selection one place, walking in and out of containers. A sentence says where
  it landed ("Start button is now in List, after More line").
- Back at its delivered place, the move is dropped from the change.
- Honest cases: "The layout decides the place here, so nothing moved on screen" and "The layout gives it no width there,
  so it can't be seen: resize it, or move it again."
- Under the hood the same element is moved (never a copy), with `moveBefore` where the browser has it and `insertBefore`
  otherwise (the app's window is Chromium 126, which lacks `moveBefore`; both paths pass the checks in §18).

### 7.4 Resize

- Four corner handles and four edges on the selection, 8 px squares with 24 px targets (44 px by finger). An edge is
  grabbed from just outside the element, so a thin element can still be dragged by its middle.
- The label under the selection shows the size the layout really gives. When that is not what was asked, it says both, in
  the warning colour: "290 × 36 · asked 28 tall".
- Handles change width and height only; the element keeps its place in the layout.
- Without dragging: Ctrl/⌘ + arrows, 1 px; with Shift, 10 px.

### 7.5 Text, comment, delete, draw

- **Text is edited in place**, on the element itself: double-click or Enter on a selected text, or one click with the Text
  tool. Enter or Esc keeps it; an empty text is not kept. An element made of several pieces of text says so ("go one level
  in, or leave a comment"). Ctrl/⌘ Z while typing undoes typing.
- **Comment**: a small bubble at the element, with one field, Done and Remove. Enter closes it; left empty, nothing is
  kept. A numbered pin stays. After Send the same bubble shows the outcome.
- **Delete** or Backspace hides the selected element in the preview and nothing else. Undo brings it back.
- **Draw** makes one mark, then Move comes back by itself. Pen follows the pointer; Arrow goes from one point to another;
  Box is dragged around something. The mark's bubble asks for words. A drawing always means "look here" and is never built
  as drawn; what the agent is told ("arrow from Count to Meter") is worked out from the elements under it. A drawing can be
  dragged and removed. It needs a pointer; by keyboard, a comment says the same thing.

### 7.6 One change per element, and undo

- Each element has at most one change: words, plus up to four edits (size, place, text, deleted). Each drawing is its own.
  All are numbered and go in the one Send.
- Previews are **derived from the changes** on top of the version as delivered. Undo puts the changes back as they were
  and derives the page again, so undoing everything gives back the delivered page exactly (markup, attributes and
  positions; tested, and the test found and removed two leftovers: an empty `class` after a drag and one from the test
  tool itself).
- One undo step per gesture (a drag, a key press, a run of typing). Up to 100 steps; the history ends at Send.
- Kept **on the box** per page and version, as before: drafts and previews survive a restart and show on another device.
  A preview is applied only on the version it was made on.

### 7.7 Send, and what is checked on the next version

Send asks the agent to build the changes. Each adds data lines inside the existing `page-provided` fence: the change,
from → to, what was measured in the preview, the container and neighbours for a move, the screen.

The **next version is checked clean**, without replaying any preview, on the change's own screen (declared choices only):

| Change | Resolved when | Otherwise |
|---|---|---|
| Size | Each changed axis within 4 px: "Size built in v4: measured 62 px tall" | Stays open: "you asked for 274 px wide, v4 measures 290 px wide", plus the agent's reason |
| Place | Same container, and the same neighbours among the elements both versions have: "Moved in v4: found first in Body, before List" | Stays open with both places in words |
| Text | The element reads the same words | Stays open with both texts |
| Delete | The element is no longer found | Stays open: "you asked to delete Start button, and it is still in v4" |
| Any change, element gone | — | "Not placed": nothing could be checked |
| Drawing | Never | "Not checked: a drawing is a pointer, so only you can judge the answer", with the agent's reply |
| Words only | Never by the box | "Not checked: a note in words is yours to judge" |

A change with several edits is resolved only when every one of them is. The summary counts four things and never adds
them up as success: "6 built as asked, 3 not met, 2 not placed, 3 not checked". On the new version the count reads
"v4 · 14 answers"; the list stays closed until the person opens it (decided in #2355).

### 7.8 Named operations (for voice later)

`resize(element, width?, height?)`, `move(element, container, before | end)`, `set-text(element, text)`,
`delete(element)`, `mark(kind, board, from?, to?, words)`, `note(element, words)`, `undo`, `redo`. The pointer and the
keyboard already go through these; a later voice step would call the same ones. Voice editing is **not** in the four steps.

### 7.9 Phone (< 760 px)

The simplest version that works by finger: **Use, Move, Text, Comment**, each a 44 px target, in a toolbar that stays in
sight while the boards scroll.

- A tap selects; a tap on what is selected goes one level in; a tap on a selected text edits it. (A double tap is not
  used: by finger each tap is one step.)
- A drag that starts on the selected element moves it; any other swipe scrolls the page. Corner handles resize.
- Left out on a phone: Draw, Hand, zoom and Full size (the boards stack and the page scrolls), and every shortcut.
- Not tried on a real phone.

### 7.10 Where this departs from Figma, and why

| Figma | Here | Why |
|---|---|---|
| Esc clears the selection | Esc goes out one level, then clears | Asked for in the brief; Shift + Enter also selects the parent, as in Figma |
| Frames sit anywhere on the canvas | Boards reorder | One rule for moving; a mockup's boards are laid out by its own CSS |
| Outside auto layout, a drag places freely | A move is always a place in the layout | A real page has no free positions that survive another width |
| Every click selects | A Use tool lets clicks reach the mockup | The mockup is a working page, not a drawing |
| Handles also move the opposite edge freely | Handles change width and height only | The layout places the element |
| Arrow keys nudge 1 px; in auto layout they reorder | Arrows reorder, and walk in and out of containers | Every move needs a way without dragging (WCAG 2.5.7, 2.1.1) |
| Tab always cycles layers | Tab cycles only while something is selected | Otherwise Tab must leave the canvas for keyboard users |
| The pen stays on | Draw makes one mark, then Move returns | A mark here is a pointer, not a drawing session |
| Hover names appear in the layers panel | The name sits on the selection | There is no layers panel |

Not confirmed on a Figma page read, and used anyway as the common convention: H for the hand, P for drawing. Figma has no
keyboard resize that fits a page; Ctrl/⌘ + arrows is this proposal's own.

### States

| State | When | What the user sees | Action |
|---|---|---|---|
| Nothing changed | A mockup just opened | The toolbar with Use on; no Undo, no count, no Send | Pick a tool |
| Hover | Move on, pointer over a part | A thin outline on what a click would select | Click |
| Selected | After a click | Outline, name above, size below, eight handles | Drag, resize, double-click, Delete |
| Inside | After a double-click or Enter | The selection one level in; clicks pick at that level | Esc goes out |
| Typing | Double-click or Enter on a text, or the Text tool | The text itself is editable; the handles are gone | Enter or Esc keeps it |
| Dragging | A drag on the selection | The element follows, see-through; a line and an outlined container show the place | Release, or Esc |
| Layout decides | Measured ≠ asked | "290 × 36 · asked 28 tall" in the warning colour | — (the change keeps what was asked) |
| Moved without moving | The order changed and the picture did not | A sentence saying so | Undo, or leave it |
| Several pieces of text | Text asked on a part with more than one piece | "…is more than one piece of text. Go one level in, or leave a comment." | Go in |
| Comment open | Comment tool, or C | A bubble at the pin | Done, Remove, Esc |
| Changes waiting | One change or more | Undo, Redo, "N changes", Send | Send |
| List open | "N changes" pressed | Each change in words, numbered as on the page, each with a remove button | Press one to go to it |
| Sending | Send pressed | "Sending…" in place of the count | — |
| Next version | It arrived | "v4 · N answers"; the list, opened by the person, shows each outcome; editing tools are off with the reason | Start over (example only) |
| Save failed (box unreachable) | A draft can't be stored | Everything stays on screen; "Not saved on the box yet. Trying again." | Retry |

## 8. Diagrams

**When (the agent decides, unasked, if the user says yes to §13 c):** a fork, a loop, or three or more parts that talk to
each other. Never for a simple answer.

**Recipe (author time; nothing ships in the app or the box):**

1. Write the Mermaid text. One connected flow per text.
2. Draw it with the official tool, pinned: `npx -y mermaid@13.0.0 render flow.mmd --format svg > wide.svg`.
3. Two drawings: wide (`graph LR`) and phone (`graph TD`). Read the `viewBox`: the wide one must be at most about 1,200
   units wide, the phone one at most 420. A phone drawing that is wider is split into one drawing per flow.
4. Paste the SVG inline. Show the wide one only where its text stays about 12 px (drawn at 85% of its size or more: on
   this page from 1,000 px), the narrow ones below that, side by side when there is room.
5. Colours: set the tool's `--mermaid-*` variables on the wrapper from the page's own tokens (light and dark). Keep the
   drawing's own font: the boxes were sized for it.
6. Give each drawing a text description (`aria-label` on the `<svg>`).
7. Check the pasted SVG has no `<script>`, no `foreignObject`, no address, and no `id` attribute.

Measured on this page's diagram (Mermaid 13.0.0, Node 22, no browser): 11 boxes; wide 1,161 × 359; as one phone drawing it
came out 837 wide, so it is two (407 × 504 and 411 × 430); 21 kB in all; 0 `id` attributes and 0 `url(#…)` references in
all three, so the two orientations cannot collide.

**A note on one box.** Checked with the product's real in-page script: a click on a box in "Add a note" already makes a
pin, but it lands on the text line (`tspan`, text "showing?"), with no stable id. Decision 6 asks for an anchor on each box
(`data-feedback="flow-chk"` on the box's `<g>`, a different id in each orientation). **That needs one small product change
first:** today every marked spot is listed under "Asked for feedback" as "Waiting for your note" and gets a numbered marker,
question or not (`noteGroups` and `marksFor` in `pageNotesView.ts`), and a spot that is not displayed still gets its marker.
A diagram of 11 boxes in two orientations would add 22 such entries (the limit is 50 per page). So step 1 includes: *a
marked spot with no question is an anchor only: no marker and no list entry until it has a note; a spot that is not
displayed is not drawn.* Until then the recipe leaves the boxes unmarked, as this page does. Known limit after the change:
a note made on a box in one orientation is listed everywhere but drawn only at the width it was made on.

Moving the drawing into delivery (the box draws from text) stays a later option, only if agents get the recipe wrong.
No Dagre, no beautiful-mermaid.

## 9. Voice

Checked against `src/server/voice`: it fits the existing shape.

- Today (`chooser.mjs`): one request to the small model picks a command; code checks it (`checkChoice`); commands that act in
  the window go through `inWindow`, which never reports success without the window's `did` (`commands.mjs`). The chooser
  already receives the open page's title and the user's notes inside `<data>`. A second, separate model call already exists
  for project questions (`lookup.mjs`).
- **The general chooser never receives text written inside a page.** It gets one new fact, a boolean: the open page has
  stored controls. It gets one new command with no arguments: "this is about the open mockup".
- **A second, separate choice** then runs: it sees the user's words and the **stored** labels as data, and has exactly one
  ability: return one stored option, "none" or "unclear". Code checks the answer is exactly one stored id. It cannot message
  a project, open anything, or write a note.
- Natural phrasing is accepted ("show me what happens at the limit"). A negation around an action is unclear, never the
  action (the chooser's existing rule): "Don't show the error" presses nothing.
- **Bound to the open page:** the request carries the artifact id, the version and the page's state counter. It is refused
  when the page changed since, when another page is open, or while a text or a comment is being typed. (Second round: a
  tool being on no longer stops voice. A tool only changes what a click on the canvas does; the mockup's switcher and voice
  stay usable. The example shows this; the rule for typing is this document's and is not in the example.)
- The press and the verdict are §4. The spoken sentence uses the stored label.
- A page with no stored controls: "This mockup doesn't say what it can show." Old mockups are never guessed.
- **Added delay: one more model round trip. Not measured.** The first choice's time limit today is 4 s (`CHOOSE_MS`).

## 10. Safety

- The frame stays `sandbox="allow-scripts"` under the page policy. No new permission, no network, no storage in the page.
- Everything read from a page is data: stored with caps, shown and spoken to the user, given only to the second choice
  inside `<data>`. It never reaches the general chooser and is never treated as an instruction.
- The second choice can only return an id from the stored list. The worst a hostile page can do is get one of its own
  controls pressed, or misreport its own screen.
- A press is a scripted click inside the page's own frame. It is not a real user gesture, so it cannot open a window or use
  the clipboard on the user's behalf.
- Sizes and screens in a note are page-provided data, fenced and escaped like today's page text. A page can fake them; that
  only misleads its own feedback.
- Drafts on the box sit behind the same access checks as the artifact calls, with caps on count and length.
- The shared public copy gets no script, as today.

## 11. iPhone

- Checked in `mobile/native/MantaUI/PageViewerScreen.swift`: the page viewer has Done, the title, the version menu and the
  page. There is **no note on a page of any kind** (no pin, no whole-page composer).
- Step 2: boards stack there with no work, because stacking is the page's own layout.
- Notes, the editing tools and voice on a page need notes built for iPhone first. That is its own project, **not in these four steps**.
- Not checked: whether the box's in-page script is part of what the iPhone app loads.

## 12. Order, and what "done" means for each step

Each step is useful alone.

### Step 1: notes remember their screen, the declaration, the diagram recipe (no new control)

- [ ] `deliver` returns the controls it read, per control: options, which name a result, what was dropped and why.
- [ ] A broken or oversized declaration never blocks delivery; the reason is returned.
- [ ] A note on a declared page stores its choices and version; the list shows "on “…”".
- [ ] Opening the note reopens that screen through the page's own controls; a choice that can't be set is named, and the
      note still opens.
- [ ] Never pressed when reopening: an action, an unmarked control, anything on an unmarked page. Test: a declared action
      with a counter is not incremented.
- [ ] The note's screen reaches the agent inside the `page-provided` fence.
- [ ] An unmarked page behaves exactly as today (existing tests pass unchanged).
- [ ] The agent guidance (`deliver` tool description) has the declaration in three lines and the diagram recipe.
- [ ] A marked spot with no question is an anchor only (§8).
- [ ] Converted as the first real fixture: `docs/screens/servers/freestyle-mockup.html` (§3.4). Acceptance compares what is
      visible, not what a control reports.

### Step 2: boards

- [ ] A page with 2–12 boards opens fitted at 1440 × 900 and 1024 × 768; nothing clipped.
- [ ] Drag, buttons, Ctrl/⌘ + wheel, pinch, board name, Fit, and the keyboard keys all work.
- [ ] A click inside a board reaches it; a drag does not click.
- [ ] A plain wheel and an up/down swipe scroll the page. Below 760 px there is no transform.
- [ ] Markers stay on their elements at every zoom.
- [ ] Without the script the page is still readable (boards in a wrapping row).

### Step 3: the toolbar

- [ ] One toolbar inside the canvas; exactly one tool on; letters only with focus on the canvas or the toolbar.
- [ ] Use: every click reaches the mockup. Any other tool: no click reaches it.
- [ ] Select: click the outer part, double-click or Enter in, Esc or Shift + Enter out, Tab across, Ctrl/⌘ + click deepest;
      hover outlines what a click would select.
- [ ] Move: drag the selection; a line and an outlined container show the place; the same element is moved, never a copy;
      works with and without `moveBefore`; arrow keys do the same without dragging.
- [ ] Resize: eight handles, each target ≥ 24 × 24 px (44 by finger); Ctrl/⌘ + arrows; the label says so when measured ≠
      asked by 1 px or more.
- [ ] Text in place, comment, delete and draw as in §7.5; a drawing never reaches the mockup's controls and is never
      marked built.
- [ ] Undo of every step returns the delivered page exactly: same markup, same attributes, same positions. Redo returns
      the edited one.
- [ ] After any mix of edits, Use leaves a mockup whose own controls still work.
- [ ] Drafts and previews survive an app restart and show on a second device; a preview never appears on a newer version.
- [ ] A new version is checked clean on the change's screen, per the table in §7.7; a change with one unmet edit stays open.
- [ ] A draft that can't be saved keeps everything on screen and says so.
- [ ] Phone: the four tools by finger; a swipe scrolls the page unless it starts on the selection; the toolbar stays in sight.
- [ ] Keyboard: everything but drawing without a pointer.
- [ ] On a page that is not a mockup, today's "Add a note" behaves as today until open decision b is answered.

### Step 4: voice

- [ ] The general chooser's request contains no label from any page (test on the request body).
- [ ] The second choice can return only a stored id, "none" or "unclear"; anything else is treated as unclear.
- [ ] "Don't show…" presses nothing.
- [ ] A control wired to nothing ends in "not done". A control with no named result ends in the weaker sentence.
- [ ] A request made before the page changed is refused, as is one while a text or a comment is being typed.
- [ ] The added delay is measured and written down before release.

## 13. New concepts (each needs the user's yes)

| New concept | Asked for, or proposal | Value | What it takes | Decision |
|---|---|---|---|---|
| Boards with move, zoom, Fit; a board's name zooms to it | Asked ("full on Figma Canva") | Compare designs, see a whole flow | In-page script, three head buttons | **Answered: yes** |
| A toolbar inside the canvas with Move, Hand, Text, Comment, Draw; select and go deeper; drag to move; handles to resize; text edited in place | Asked ("a toolbar in the canvas like figma", "double clicking to go further", "moving elements around, changing text, resizing") | Change a size, a place or a text by hand, the way a design tool does | In-page script (44 kB in the example, 16 kB compressed), change data, checks | **Asked** |
| A Use tool (clicks reach the mockup) and which tool is on at opening | Proposal, needed once a click can mean "select" | The mockup keeps working | — | **a** (`decide-first-tool`) |
| The toolbar replaces "Add a note" / "Done" on mockups; on other pages too? | Proposal | One way to leave a note | The same script on every page | **b** (`decide-plain-pages`) |
| Full size view | Proposal | Settles wheel = scroll the page or move the canvas | A top-layer element in the page | none: say no and the wheel stays with the page |
| "N changes" with a list, in place of the Notes panel | Proposal | The canvas stays clear | — | none: follows from the toolbar |
| Delete key, Undo and Redo | Proposal | Safe trying; fewer changes to put into words | Same script | none asked; say no and they go |
| Moving means a new place in the order, never a free position; boards too | Proposal, kept from the first round | The request is exact and can be checked | — | none: shown in the example |
| Notes kept on the box | Proposal, needed by the tools | Drafts survive a restart | New store on the box | part of step 3 |
| Per-note outcome on the next version (built / still open with why / not checked) | Proposal, needed by the tools | "Done" is never claimed for a change that was not met, or for a drawing | Checks in §7.7; optional one-line answer per note from the agent at `deliver` | part of step 3 |
| A note's screen ("on “Sandbox limit reached”") | Proposal | A note is read where it was written | Step 1 | none: no new control |
| Diagram drawn unasked | Proposal | Systems and workflows are easier to follow | Guidance only | **Answered: yes** |
| Voice on the open mockup | Asked ("ready for voice") | Hands-free review | Step 4 | — |
| The order of the steps | — | — | — | **Answered: "order doesn't matter"** |

## 14. Where the two models disagreed

| Point | Astra 6.3 | Fable 5.2 | Chosen | Why |
|---|---|---|---|---|
| Declaration | An explicit list of screens, choices and moves; controls bound to it; a helper bundled in each page | Mark the page's ordinary controls; read them live | Mark the controls and name the result; a short list only for what a control can't say; stored at delivery | Least author work; "done" checked against what is visible; a stored list is a safer base for voice than a live read |
| "Done" | One visible named region per axis | The control reads the wanted value | The named result is visible; weaker check reported as weaker | Reading a dropdown back proved nothing (79 of 132 options were on dropdowns) |
| Canvas | Boards on an unbounded plane, pan/zoom bundled by each author | No canvas; notes on the page | Real boards, pan/zoom by the box's script, stacked on a phone | It was asked for; authors should not each ship pan and zoom |
| Resize scope | Only elements the author marked resizable | Any element | Any element, honest when the layout decides | None of the nine recent mockups marks anything resizable |
| Handles drawn by | The app, over the frame | The page, like today's markers | The page | Pages scroll inside the frame; markers already live there |
| Drafts | On the device | On the box | On the box | A draft made at the desk should be there on the next device |
| Diagrams | Official Mermaid at author time; Dagre for interactive flows | beautiful-mermaid, drawn by the box at delivery | Official Mermaid 13 at author time, two orientations | The official tool draws without a browser now; one stack; the other (MIT itself) has had no push since May and depends on elkjs (EPL-2.0 or GPL-3.0) |
| Voice matching | Exact label words, matched in the window; the box sees no labels | Labels to the general chooser as data | A second, separate choice over stored labels only | Natural phrasing without giving page text to the part that can message projects |
| Head button name | "Add a note" (correct) | "Comment" (from an out-of-date README) | "Add a note" / "Notes 3" / "Done" | It is what `PageNotes.tsx` renders |
| Text editing in place | Not included | Included | **In** since the second round | The user asked for "changing text" |

## 15. Libraries

| Library | Version (date) | Licence | Numbers | Use |
|---|---|---|---|---|
| mermaid | 13.0.0 (16 Dec 2026, a new major 12 days old) | MIT | 30.3 M downloads in the week of 21–27 Dec; 91,670 stars; installs 38 packages, 39 MB, every one MIT, none a browser (own install) | Author time only, pinned. Not shipped |
| ajv | 8.20.0 | MIT | already in `package.json` | Validate the `manta-views` block |
| parse5 | 8.1.1 (7 Nov 2026) | MIT | 1 dependency (`entities`), 387 kB unpacked; 0 advisories | Option for reading the stored HTML at delivery |
| (none) | — | — | about 60 lines in the example | Pan and zoom (see @panzoom/panzoom below for why) |
| perfect-freehand | 1.2.3 (1 Feb 2026) | MIT | 6.0 M downloads in the week of 21–27 Dec; 5,915 stars; 4.5 kB minified, 2.0 kB gzipped; no dependency | The pen stroke's outline. Inlined in the in-page script with its notice |
| (none) | — | — | the whole example script (mockup, toolbar, tools, canvas, simulated agent and voice): 798 lines, 44 kB minified, 16 kB gzipped (today's `pinScript.mjs` is 17 kB) | Select and go deeper, move, resize, text in place, comment, arrow, box, undo |
| *Not used:* moveable | 0.53.0 (3 Dec 2023) | MIT | 0.11 M; 10,760 stars; last push 3 Jun 2024; 249 kB minified, 81 kB gzipped | Exact under zoom in the frame test, but unreleased for three years and fifteen times the note script |
| *Not used:* interactjs | 1.10.29 (22 Nov 2026) | MIT | 1.0 M; 12,948 stars; 100 kB, 30 kB gzipped | Gestures only, reports screen pixels: the zoom maths and everything else would still be ours |
| *Not used:* sortablejs | 1.15.7 | MIT | 5.3 M; 37 kB, 12.9 kB gzipped | Reorders the real element during the drag, and its drag copy ignores the zoom |
| *Not used:* konva, fabric | 10.14.0, 7.4.0 | MIT | 196 kB and 299 kB | A canvas layer: the mockup would stop being a real page |
| *Not used:* @excalidraw/excalidraw | 0.18.1 | MIT | 31 dependencies | A whole editor with its own file format |
| *Option, not used:* @zumer/snapdom, html-to-image | 3.11.1, 2.3.59 | MIT | 366 kB and 321 kB | A picture of a drawing for the agent. Both worked in the locked frame; the written description stays the contract |
| *Tried, not used:* @panzoom/panzoom | 4.6.2 (2 Apr 2026) | MIT | 2,486 stars, last push 2 Nov 2026; 9.7 kB minified, 3.8 kB gzipped | Works on HTML it did not create, in the locked page, no network. Wheel zoom kept the point under the pointer exactly and a 60 × 30 px drag moved the plane 60 × 30 px. **Reasons it is not used:** its pinch adds zoom per pixel instead of following the fingers (100 → 200 px apart gave 1.375×, not 2×); it writes `user-select: none` and `touch-action: none` on the plane and its parent, which typing in place and a page that scrolls by finger both need undone; and it would replace 60 lines that work |
| *Tried, not used:* @dnd-kit/dom | 0.5.4 (12 Dec 2026) | MIT | 18,130 stars, last push 21 Dec 2026; 110 kB minified, 36 kB gzipped | Ran in the locked frame at 80% scale. **Reasons:** it reorders the real elements during the drag and adds a copy of the dragged one, so the delivered page is not intact mid-gesture and exact undo is no longer ours to guarantee; it sorts items of one list and does not work out a place in an arbitrary container; 36 kB against 16 kB for everything |
| *Tried, not used:* @atlaskit/pragmatic-drag-and-drop | 4.0.2 (20 Dec 2026) | Apache-2.0 | 12,811 stars, last push 26 Dec 2026; 22 kB minified, 7 kB gzipped | Ran in the locked frame. **Reasons:** it rides the browser's own drag and drop, which gave no drag from a simulated finger; it reports which element is under the pointer, so the place in the container, the line and the edge rules would still be ours |
| *Not used:* grapesjs | 0.23.9 (3 Nov 2026) | BSD-3-Clause | 26,552 stars | A whole editor that edits its own component model, not a page the agent wrote |
| *Not used:* @craftjs/core, @puckeditor/core | 0.2.12 (Feb 2025), — | MIT | Puck: 13,913 stars | React editors for components registered with them |
| *Not a library:* Onlook | — | Apache-2.0 | — | A desktop app on live code where the agent makes each edit; read for its conventions only |
| *Not used:* beautiful-mermaid | 1.1.3 (26 Feb 2026) | MIT, depends on elkjs (EPL-2.0 OR GPL-3.0-or-later) | 11,322 stars, last push 6 May 2026 | Replaced by official Mermaid |
| *Not used:* @mermaid-js/mermaid-cli | 12.2.0 | MIT | needs puppeteer ^25 (a browser) | The `mermaid` package's own command needs none |
| *Not used:* tldraw | 5.7.0 | needs a licence key in production | — | Paid, and a second file format |

Library test (Chrome 148, a frame with `sandbox="allow-scripts"` and the page policy, boards scaled to 80%): sortablejs,
interactjs, moveable, perfect-freehand, snapdom and html-to-image all ran with no network request and no console message.
Konva, fabric, roughjs (4.6.6, 27 kB) and selecto (1.26.3, 64 kB) were sized only, not run.

Second round (28 Dec 2026, same Chrome, same policy): @dnd-kit/dom, @atlaskit/pragmatic-drag-and-drop and @panzoom/panzoom
were each run in a harness page under the policy (boards at 80%, or panned and zoomed), not swapped into the example. The
starting assumption was that a kept-up library beats our own code; each part that stayed ours has its reason in the table.
GrapesJS, Craft.js and Puck were read, not run: they do not take a page they did not build.

## 16. What the recent mockups say (two counts, two methods)

Both ran on the same nine files, unchanged: `docs/screens/asks/mockup.html`, `servers/freestyle-mockup.html`,
`servers/mockup.html`, `start-work/mockup.html`, `iphone/proposal.html`, `handoff/proposal.html`,
`failed-tasks/mockup.html`, `accounts-plan-hold/mockup.html`, `docs/superpowers/specs/work-modes/r9/app.html`.

- **Fable's count (each option started from a different one; Chrome 148, 1440 × 900, opened as files):** 132 enabled
  options on 29 guessed choices. The control read the option for all 132; the page changed outside the control for **130**.
  The two that changed nothing are "Cleaning a server: works / fails", a setting for a later outcome. 79 of the 132 are on
  dropdowns, where "the control reads it" cannot fail. Two of the 29 choices are the drawn product's own controls, not the
  mockup's switcher. The reader capped a choice at 24 options, which hid four states of the Servers dropdown (found by Astra).
- **Astra's count (options pressed one after another in sequence; not re-run here):** 135 options: **107** changed the page,
  21 were already selected, 7 failed because an earlier choice had removed the control.

Conclusion used here: ordinary controls already cover most switching in recent mockups, which is why the declaration marks
them rather than replacing them; and guessing is not good enough for voice or replay, which is why old mockups get neither.

## 17. Left out

Layers, placing things freely, a second file format, voice on old mockups, voice editing, anything on iPhone beyond stacked
boards, drawing diagrams on the box, and changing the stored page from an edit (most mockups draw their screens by script,
so the box cannot find the element in the file; the agent builds the change). The editing tools left out are in §7.1.
On a phone: Draw, Hand, zoom and Full size (§7.9).

## 18. Checks made on the example page

Chrome 148 through Playwright; the scripts are in `docs/screens/visual-mockups/src/checks/` (**238 checks, all passing on
the committed page**; they were rewritten for the toolbar, and every one acts as a person would: mouse, keys or finger).
Every script loads the page under the page policy (`sandbox allow-scripts`, no network); `locked-frame.mjs` also runs it
inside a real `<iframe sandbox="allow-scripts">`. Light and dark; 1440, 1280, 780 and 390 px touch.

| Script | Checks | What it walks |
|---|---|---|
| `tools.mjs` | 65 | A Figma user by mouse: toolbar, hover, select, three levels in, text in place, Esc out, drag to move, edge and corner resize, layout-decides label, Delete, comment, pen / arrow / box, Space-pan, Ctrl-wheel zoom at the pointer, H, Shift + 1, Full size, the list, undo to the exact original, redo |
| `next-version.mjs` | 30 | Fourteen changes of every kind, one Send, then each answer compared with what v4 really holds |
| `keyboard.mjs` | 34 | No pointer at all: toolbar as one Tab stop, Enter / Shift + Enter / Tab, arrows move, Ctrl + arrows resize, text, C, Delete, the list, undo; reduced motion |
| `phone.mjs` | 52 | 390 px touch, light and dark: four 44 px tools, tap to select and go in, tap to type, finger drag to move, 44 px handles, swipe still scrolls, comment bubble clear of the toolbar, undo to the exact original, v4 |
| `locked-frame.mjs` | 51 | One of each edit inside a real locked frame, at 780 px, in dark, and with `moveBefore` removed |
| `contrast.mjs` | 1 | Lowest text contrast in five states, light and dark |
| `product-notes.mjs` | 5 | The page under the product's real note script and reader |

- No console message, no request beyond the page itself, no sideways overflow, no target under 24 × 24 px; lowest text
  contrast **4.79:1** (light) and 5.4:1 (dark) in every state.
- **Undo of every step gives back the delivered page exactly**: every element with its attributes, and every named part's
  position, at each width, by mouse, keys and finger, in the locked frame and with `moveBefore` removed. The test first
  proves the page really differs before undoing. It caught two leftovers in this round: an empty `class=""` on a dragged
  row (fixed: the drag marks the element with an attribute, which leaves nothing behind) and a style written by the test
  tool's own screenshot (the test's fault, fixed there). Attribute order is not compared: the mockup's own switcher
  re-adds `hidden`, which only changes the order attributes are written in.
- **The mockup still works after editing:** with changes in place, Use lets the moved, resized Start button start a sandbox.
- **Nothing claims a success it did not check:** on the next version each answer was compared with what the page really
  holds (sizes, order, text, presence). A missed size, a refused move and a refused delete stay open with both values; an
  element that is gone is "Not placed"; drawings and words are "Not checked"; v4 carries no preview and no drawing.
- A place is where the line showed: a row dropped on a row lands beside it, never inside; a part dropped at a container's
  edge lands beside the container; the container it will land in is outlined while dragging.
- Still true from the first version: a control wired to nothing ends in "Not done"; "Don't show the error" presses nothing.
- Under the product's real note script (`src/server/pinScript.mjs`) and reader (`feedbackSpots`): the box reads exactly the
  two open decisions, both are placed by id, and while the real "Add a note" is on a click on the mockup's control changes
  nothing.
- Looked at, not only measured: screenshots of each state in light and dark, desktop and phone, against Figma's look (thin
  accent outline, small square handles, size label under the selection, floating toolbar bottom centre).

**Not checked:** the app's own window (Chromium 126; only the missing `moveBefore` was imitated), a real iPhone or iPad
(touch was driven through Chrome), pinch on a touch screen, Safari and Firefox, a screen reader, a stylus, typing in place
on a `<button>` outside Chrome, the time the second voice choice adds, and Mermaid 13 output in Safari. The agent in the
example is simulated, so whether a real agent builds a move or a text change as asked is untested. Whether the tool is
intuitive is for a person to say: no test with users was run.

## 19. Sources

- Figma, "Work with the Figma agent in design files" (fetched 28 Dec 2026): "Click Dictate to speak your prompt"; code
  layers are "interactive prototypes backed by running code that sit directly on the canvas"; "The agent is currently only
  available in Figma Design from the desktop app or web browser."
  https://help.figma.com/hc/en-us/articles/37998629035799-Work-with-the-Figma-agent-in-design-files
- Figma MCP server, introduction (fetched 28 Dec 2026): agents "write native Figma content back to the canvas"; live UI
  becomes "editable design layers". https://developers.figma.com/docs/figma-mcp-server/
- Canva, Design Editing API (fetched 28 Dec 2026): apps edit rects, shapes, text, groups and embeds; "The only example of a
  page that has unbounded dimensions is a whiteboard". https://www.canva.dev/docs/apps/design-editing/
  Canva's MCP server: not fetched, not relied on.
- Anthropic, "Move from standalone Claude Design to Claude" (fetched 28 Dec 2026): "Pages built in React or plain HTML open
  and run. You can't edit them by hand in the Properties or Code panel."; "Convert to Artboards".
  https://support.claude.com/en/articles/17440474-move-from-standalone-claude-design-to-claude
- Research library, "AI design canvases (Claude Design, Figma, Canva) and ways a web page declares its actions" (0 days
  old): Claude Design artboards, drag and resize, pinned comments; WebMCP is a draft; tldraw's licence; download and star
  counts; the Mermaid and beautiful-mermaid tests.
- Package data (deps.dev, 28 Dec 2026): mermaid 13.0.0, parse5 8.1.1, perfect-freehand 1.2.3, moveable 0.53.0, interactjs
  1.10.29, sortablejs 1.15.7, konva 10.14.0, fabric 7.4.0, @excalidraw/excalidraw 0.18.1, @zumer/snapdom 3.11.1,
  html-to-image 2.3.59. Sizes are this box's own esbuild bundles (minified, then gzip).
- Research library, "In-page editing libraries (resize, move, reorder, freehand, element screenshot) in a sandboxed frame"
  (0 days old, marked thin) and "Reordering items on touch screens…" (1 day old: WCAG 2.5.7, a drag needs a way without
  dragging).
- How other tools select, go deeper, move, resize and edit text (all read 28 Dec 2026; research library entries "Figma
  Design canvas conventions…" and "Visual editors on live HTML and simple canvases…", 0 days old):
  - Figma help pages: Move is the default tool and V; Space gives the hand; T text; C comment; a click selects the parent,
    double-click or Enter goes in, Shift + Enter the parent, Tab the siblings, Ctrl/⌘ + click the deepest; a blue line shows
    the drop place in auto layout and arrow keys reorder there; the size sits in a blue label under the selection;
    Ctrl/⌘ + wheel and pinch zoom, Shift + 1 fits. Not confirmed on a page read: H, P, a keyboard resize.
  - Lovable, v0, Onlook: pages fetched. Cursor: its blog post "browser visual editor" only (the docs address returned a
    page for another product and is not relied on). Webflow, Framer, Canva, Builder.io: search excerpts of their help
    pages, not the pages themselves.
  - What they agree on, and is used here: an outline on hover; one click selects; text is edited in place; a move is a drag
    to a place marked by a line; Esc steps out; edits wait, with undo, behind one Send or Apply.
  - Where they split: editors of live pages (Webflow, v0) select the element under the pointer and go **up**; canvases
    (Figma, Canva, Framer) select the outer thing and go **in**. The user asked for the Figma way, so it is the one here,
    with Ctrl/⌘ + click and the Text tool as the two shortcuts to "the thing under the pointer". Resize handles on a live
    page are rare (v0 and Claude Design have them; the others use a panel). Lovable's toolbar sits bottom centre in the
    preview and its letter shortcuts are off by default.
- Package data for the second round (deps.dev and GitHub, 28 Dec 2026): @dnd-kit/dom 0.5.4, @atlaskit/pragmatic-drag-and-drop
  4.0.2, @panzoom/panzoom 4.6.2, grapesjs 0.23.9, @craftjs/core 0.2.12, @puckeditor/core. Sizes are this box's own esbuild
  bundles.
- Modern web guidance, second round: `toolbar` (one Tab stop, arrow keys inside, `aria-pressed`), `tooltip`, `dialog`
  (the Full size view is a `popover="manual"` dialog with the page behind made inert, because a modal's Esc would close it
  and Esc must step out of the selection), `ime-safe-enter-submit` (Enter ends typing only outside composition).
  Two stated departures: the example's tool names are CSS tips, not `popover="hint"` with `interestfor` (the app's
  Chromium 126 has neither, and the polyfill is a dependency), so they cannot be dismissed with Esc as WCAG 1.4.13 asks:
  the build should use the guide's pattern with its fallback. And the Full size view sets `inert` on the page itself, which
  the guide reserves for the browser's modal: a modal's Esc would close the view, and `closedby="none"` is not in Chromium 126.
- Modern web guidance: `drag` (handles as buttons, pointer capture, keyboard, a no-drag alternative), `accessibility`,
  `drag-and-drop` (a drop marker instead of live reordering, a keyboard way), `move-dom-element-without-losing-state`
  (`moveBefore` with a fallback), `ime-safe-enter-submit`.
  `2d-panning` is gated as a volatile feature and was not used; pan is plain pointer events with `touch-action: pan-y`.

### Mermaid text of the diagram on the page

```
graph LR
  click([You click]) --> ctl[The mockup's own control]
  say([You say it]) --> pick[Box picks one listed option]
  pick --> ctl
  ctl --> chk[Named result showing?]
  chk -->|yes| done([Done])
  chk -->|no| fail([Not done, and why])
  note([You add a note or edit]) --> agent[Agent builds the next version]
  agent --> meas[Checked: as asked?]
  meas -->|yes| closed([Note closed])
  meas -->|no| open([Note stays open, with why])
```

Phone: the first seven lines as `graph TD`, and the last four as a second `graph TD`.
