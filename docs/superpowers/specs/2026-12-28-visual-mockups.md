# Visual mockups: boards, editing tools and voice (converged proposal)

28 Dec 2026. Status: **proposal, nothing built.** Every new control here is unapproved until the user says yes (§13).
The page the user reads: `docs/screens/visual-mockups/proposal.html` (one file, no network, works in the locked frame).

Two models (Astra 6.3 and Fable 5.2) each wrote a proposal without seeing the other's, then criticised both. This is the one
converged answer. Where they differed is in §14.

**The user's answers to the first version (28 Dec 2026):** boards on a surface: yes. Diagrams without being asked: yes. The
order of the steps: "order doesn't matter". Resize: "a more complete resizing toolset, including moving things around,
drawing, etc...". So §7 and step 3 are now **editing tools**, and the earlier "left out" list (drawing tools, moving by
hand, editing text) is overruled. The user then said "just update the mockup for now": the build of step 1 is stopped and
nothing is being built from this document. What is still open is in §13.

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
| Head button "Add a note" / "Notes 3" / "Done" | Yes (`src/renderer/work/PageNotes.tsx`) | One button whose words say what it does | Unchanged. The editing tools live inside it (open decision c, §13) |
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
| **Nothing pressed** | Prerequisite not met, request unclear, page changed since, or Add a note is on | The reason, or one short question |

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
- Opened **fitted** (all boards visible). Drag moves the view; buttons, Ctrl/⌘ + wheel and trackpad pinch zoom; a board's
  name zooms to it (a 24 px target at every zoom); Fit returns. Keyboard: arrows, +, −, 0.
- A click inside a board uses the board. A drag starts moving after 4 px, so it never clicks.
- **Phone (< 760 px): the boards stack in order and the page scrolls as usual.** No transform at all.
- Wide touch screens: a finger moving up or down scrolls the page; sideways moves the boards.
- A plain wheel always scrolls the page.
- Pan and zoom come from the box's in-page script plus three buttons in the page head (− / + / Fit), never from the author.
  Technical reason: pointer and wheel events over a frame never reach the app, so the gestures must be handled inside the
  page; the script only sets a transform on the boards' container.
- Without the script (shared public copy, older box, iPhone today) the same page is simply its boards in a wrapping row.
- No drawing tools, layers, free rearranging, or second file format. Zoom is a view, not stored in the page.

### States

| State | When | What the user sees | Primary action |
|---|---|---|---|
| Ideal | Page with boards opens | All boards fitted, names above them | Use a board |
| One board | Only one board marked | A plain page; no zoom buttons | — |
| Zoomed | After zoom or a board's name | Part of the surface; Fit is the way back | Fit |
| Narrow | < 760 px | Boards stacked, no zoom buttons | Scroll |
| Adding a note | "Done" showing | Crosshair; clicks pick elements; drag still moves the view | Click an element |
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

Inside the existing "Add a note" (open decision c). No second mode and no new button in the head.

Pressing "Add a note" shows one toolbar: **Select · Pen · Arrow · Box | Undo · Redo**, in words. Select is on, and behaves
as "Add a note" does today: a click picks an element and never reaches the mockup. "Done" or Esc leaves, and the mockup
takes clicks again. Voice waits while the tools are on.

### 7.1 What is in, and what is not

| Tool | Asked or proposed | One line |
|---|---|---|
| Resize | Asked | Three handles on the selected element, or − / + |
| Move | Asked ("moving things around") | A new place in the order, by a grip or two buttons (§7.3) |
| Draw: Pen, Arrow, Box | Asked ("drawing") | A mark on top that means "look here" (§7.4) |
| Change text | **Proposed** (decision a) | One field in the note box, for an element that is only text |
| Delete this element | **Proposed** (decision a) | Hidden in the preview; "Put it back" restores it |
| Undo, Redo | **Proposed** (decision a) | One step per gesture; Ctrl/⌘ Z, Ctrl/⌘ Shift Z |
| Select what it sits in | **Proposed** (decision a) | The way to pick a container that has no free area to click |

Left out, each with its reason: placing things freely (a web page's layout decides positions; a free position holds at one
width only); duplicate, and adding new boxes or text to the design (draw where and say what: the agent builds it); colours
and spacing (free values leave the product's palette); selecting several at once and alignment guides (select what they sit
in; the layout aligns); a text tool for drawings (every mark carries the note's words); resizing a drawing (draw it again).

### 7.2 Two kinds of mark

- **A change to the design** (size, place, text, delete) acts on the real element. It shows at once, with a dashed outline
  and "yours · not built yet". The agent is asked to build exactly that, and the next version is checked.
- **A drawing** sits on top of a board in one marker colour the design never uses. It always means "look here". It is never
  built as drawn; the note's words say what to do. The note box shows what the agent will be told ("arrow from Start
  button to Meter"), so nobody has to guess how a drawing is read. Its answer cannot be checked for the user and is never
  marked built.

This is the whole rule, so the user is never asked "did you mean a box in the design or a box around something?".

### 7.3 Move

- Moving changes the **order**. The element is dropped between two siblings, or into another container of the same board;
  a line shows the place before the drop, and the layout reflows. A board moves among the boards the same way.
- By pointer: a grip on the selected element's left edge. It is the only place where a drag moves the element; a drag
  anywhere else still moves the boards. Near the edge of a container the place is beside it, not inside it.
- Without dragging: "Move up" / "Move down" in the note box ("Move left" / "Move right" in a row), and the arrow keys on
  the grip. Each press walks one place, in and out of containers. The box says the place in words: "Now first in Body,
  before List."
- Back at its delivered place, the move is dropped from the note.
- Honest cases: "The layout decides the place here: it did not move on screen" when the order changed and the picture did
  not; "The layout gives it no width here, so it can't be seen" when the new container squeezes it to nothing.
- Under the hood the same element is moved (never a copy), with `moveBefore` where the browser has it and `insertBefore`
  otherwise (the app's window is Chromium 126, which lacks `moveBefore`; both paths pass the checks in §18).

### 7.4 Draw

- A draw tool makes **one mark**, then Select comes back by itself. On a phone that is also what lets the page scroll again.
- Pen follows the pointer; Arrow goes from one point to another; Box is dragged around something. A click without a drag
  draws nothing and says so.
- The box works out what the mark is about from the elements under it: "from A to B", "around A, B and 2 more", "over A".
- A drawing can be dragged to another place on its board and removed. It stays with its board and its screen.
- A drawing needs a pointer. By keyboard, a note on the element says the same thing.

### 7.5 Text and delete

- Text: one field, shown for an element whose content is only text. Empty is refused ("Text can't be empty… use Delete this
  element"). Elements with several parts say why there is no field.
- Delete hides the element in the preview and nothing else. Notes on elements inside it stay, and say so after Send.

### 7.6 One note per element, and undo

- Each element has at most one note: words, plus up to four changes (size, place, text, deleted). Each drawing is its own
  note. All of them are numbered and go in the one Send.
- Previews are **derived from the notes** on top of the version as delivered. Undo puts the notes back as they were and
  derives the page again, so undoing everything gives back the delivered page exactly (markup and positions; tested).
- One undo step per gesture (a drag, a press, a run of typing). Up to 100 steps, for as long as the page is open; the
  history ends at Send.
- Kept **on the box** per page and version, as in the first version of this proposal: drafts and their previews survive a
  restart and show on another device. A preview is applied only on the version it was made on.
- While the tools are on, every element takes keyboard focus so Tab and Enter can select it; "Done" removes that again.

### 7.7 Send, and what is checked on the next version

Send asks the agent to build the changes. Each note adds data lines inside the existing `page-provided` fence: the change,
from → to, what was measured in the preview, the container and neighbours for a move, the screen.

The **next version is checked clean**, without replaying any preview, on the note's own screen (declared choices only):

| Change | Resolved when | Otherwise |
|---|---|---|
| Size | Each changed axis within 4 px: "Size built in v4: measured 62 px tall" | Stays open: "you asked for 274 px wide, v4 measures 290 px wide", plus the agent's reason |
| Place | Same container, and the same neighbours among the elements both versions have: "Moved in v4: found first in Body, before List" | Stays open with both places in words |
| Text | The element reads the same words | Stays open with both texts |
| Delete | The element is no longer found | Stays open: "you asked to delete Start button, and it is still in v4" |
| Any change, element gone | — | "Not placed": nothing could be checked |
| Drawing | Never | "Not checked: a drawing is a pointer, so only you can judge the answer", with the agent's reply |
| Words only | Never by the box | "Not checked: a note in words is yours to judge" |

A note with several changes is resolved only when every one of them is. The summary line counts four things and never
adds them up as success: "6 built as asked, 3 not met, 2 not placed, 3 not checked".

### 7.8 Named operations (for voice later)

`resize(element, width?, height?)`, `move(element, container, before | end)`, `set-text(element, text)`,
`delete(element)`, `mark(kind, board, from?, to?, words)`, `note(element, words)`, `undo`, `redo`. The pointer, the buttons
and the keyboard already go through these; a later voice step would call the same ones. Voice editing is **not** in the
four steps.

### 7.9 Desktop, phone, keyboard

- Desktop: everything above.
- Phone and narrow windows: select, resize (44 px handles and − / +), the two Move buttons, text, delete, undo and redo,
  and one drawn mark at a time. No grip: a finger drag there scrolls the page. The toolbar stays at the top while the page
  scrolls. The note box takes about half the screen (not yet tried on a real phone).
- Keyboard: Tab reaches every element, Enter selects it, arrow keys on a handle resize or move, Esc steps out one level at
  a time (draw tool → Select → note box → the tools), and focus goes back to where it was.

### States (the note box)

| State | When | What the user sees | Action |
|---|---|---|---|
| Empty | Element just selected | "Type a note", its size, its place in words, its text if it has one | Close (an empty note is dropped) |
| Changed | Any tool used | "290 → 206 px", the new place, "yours, not built yet"; a Reset beside each change | Close |
| Layout decides | Measured ≠ asked, or moved without moving on screen | The sentence, in the warning colour and in words | Close (the note keeps what was asked) |
| Squeezed away | A move leaves it with no width or height | "The layout gives it no width here… Give it a width with +, or move it again." | + or Move |
| Can't be moved | The whole screen of a board | Move buttons off, with "Select the board to move it." | Select what it sits in |
| No single text | Element with several parts, or none | The reason, in place of the field | — |
| Deleted | Delete pressed | The element is gone from the preview; the button reads "Put it back" | Put it back |
| Drawing | A mark just made, or selected | "The agent is told: …"; "Say what should change here" | Close, Remove note |
| Left open | Esc, Done or another element picked | A note with words or a change is kept; an empty one is dropped | — |
| Sent | After Send | Read-only; the tools are off on the new version | — |
| Save failed (box unreachable) | Draft can't be stored | Everything stays on screen; "Not saved on the box yet. Trying again." | Retry |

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
  when the page changed since, when another page is open, or while Add a note is on.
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

### Step 3: editing tools

- [ ] The toolbar appears with "Add a note" and goes with "Done"; with Select on, a page behaves exactly as "Add a note"
      does today (the existing pin tests pass unchanged).
- [ ] Resize: handles on any selected element, each target ≥ 24 × 24 px (44 on touch); arrows; − / +; "layout decides" is
      said when measured ≠ asked by more than 1 px.
- [ ] Move: by the grip and by the two buttons; a line shows the place; the same element is moved, never a copy; works
      with and without `moveBefore`; a drag anywhere but the grip never moves an element.
- [ ] Draw: one mark per tool press; the note box says what the agent is told; a drawing never reaches the mockup's own
      controls and is never marked built.
- [ ] Text and delete as in §7.5.
- [ ] Undo of every step returns the delivered page exactly: same markup, same positions. Redo returns the edited one.
- [ ] After any mix of edits, "Done" leaves a mockup whose own controls still work.
- [ ] Drafts and previews survive an app restart and show on a second device; a preview never appears on a newer version.
- [ ] A new version is checked clean on the note's screen, per the table in §7.7; a note with one unmet change stays open.
- [ ] A draft that can't be saved keeps everything on screen and says so.
- [ ] Phone: a swipe scrolls the page except while a draw tool is on; the toolbar stays in reach.
- [ ] Keyboard: every element can be selected, resized, moved, retyped and deleted without a pointer.

### Step 4: voice

- [ ] The general chooser's request contains no label from any page (test on the request body).
- [ ] The second choice can return only a stored id, "none" or "unclear"; anything else is treated as unclear.
- [ ] "Don't show…" presses nothing.
- [ ] A control wired to nothing ends in "not done". A control with no named result ends in the weaker sentence.
- [ ] A request made before the page changed is refused, as is one during Add a note.
- [ ] The added delay is measured and written down before release.

## 13. New concepts (each needs the user's yes)

| New concept | Asked for, or proposal | Value | What it takes | Decision |
|---|---|---|---|---|
| Boards with move, zoom, Fit; a board's name zooms to it | Asked ("full on Figma Canva") | Compare designs, see a whole flow | In-page script, three head buttons | **Answered: yes** |
| Resize, move and draw (pen, arrow, box) inside Add a note; "yours, not built yet" | Asked ("a more complete resizing toolset, including moving things around, drawing") | Change a size or a place by hand; point instead of describing | In-page script (about 30 kB in the example), note data, checks | Asked; how it works is open in **b** and **c** |
| Change text, Delete this element, Undo and Redo, Select what it sits in | Proposal | Fewer changes to put into words; safe trying | Same script | **a** (`decide-resize`) |
| Moving means a new place in the order, never a free position | Proposal | The request is exact and can be checked | — | **b** (`decide-move`) |
| The tools live inside Add a note, not behind a separate Edit button | Proposal | One mode; words and edits in one Send | — | **c** (`decide-mode`) |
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
| Text editing in place | Not included | Included | Left out | Not asked for |

## 15. Libraries

| Library | Version (date) | Licence | Numbers | Use |
|---|---|---|---|---|
| mermaid | 13.0.0 (16 Dec 2026, a new major 12 days old) | MIT | 30.3 M downloads in the week of 21–27 Dec; 91,670 stars; installs 38 packages, 39 MB, every one MIT, none a browser (own install) | Author time only, pinned. Not shipped |
| ajv | 8.20.0 | MIT | already in `package.json` | Validate the `manta-views` block |
| parse5 | 8.1.1 (7 Nov 2026) | MIT | 1 dependency (`entities`), 387 kB unpacked; 0 advisories | Option for reading the stored HTML at delivery |
| (none) | — | — | about 60 lines in the example | Pan and zoom |
| perfect-freehand | 1.2.3 (1 Feb 2026) | MIT | 6.0 M downloads in the week of 21–27 Dec; 5,915 stars; 4.5 kB minified, 2.0 kB gzipped; no dependency | The pen stroke's outline. Inlined in the in-page script with its notice |
| (none) | — | — | the example's notes and tools together: 452 lines, 30 kB minified, 10.8 kB gzipped (today's `pinScript.mjs` is 17 kB) | Resize, move, the insertion line, arrow, box, undo |
| *Not used:* moveable | 0.53.0 (3 Dec 2023) | MIT | 0.11 M; 10,760 stars; last push 3 Jun 2024; 249 kB minified, 81 kB gzipped | Exact under zoom in the frame test, but unreleased for three years and fifteen times the note script |
| *Not used:* interactjs | 1.10.29 (22 Nov 2026) | MIT | 1.0 M; 12,948 stars; 100 kB, 30 kB gzipped | Gestures only, reports screen pixels: the zoom maths and everything else would still be ours |
| *Not used:* sortablejs | 1.15.7 | MIT | 5.3 M; 37 kB, 12.9 kB gzipped | Reorders the real element during the drag, and its drag copy ignores the zoom |
| *Not used:* konva, fabric | 10.14.0, 7.4.0 | MIT | 196 kB and 299 kB | A canvas layer: the mockup would stop being a real page |
| *Not used:* @excalidraw/excalidraw | 0.18.1 | MIT | 31 dependencies | A whole editor with its own file format |
| *Option, not used:* @zumer/snapdom, html-to-image | 3.11.1, 2.3.59 | MIT | 366 kB and 321 kB | A picture of a drawing for the agent. Both worked in the locked frame; the written description stays the contract |
| *Not used:* @panzoom/panzoom | 4.6.2 (2 Apr 2026) | MIT | 2,486 stars, last push 2 Nov 2026 | Not needed for boards on a plane |
| *Not used:* beautiful-mermaid | 1.1.3 (26 Feb 2026) | MIT, depends on elkjs (EPL-2.0 OR GPL-3.0-or-later) | 11,322 stars, last push 6 May 2026 | Replaced by official Mermaid |
| *Not used:* @mermaid-js/mermaid-cli | 12.2.0 | MIT | needs puppeteer ^25 (a browser) | The `mermaid` package's own command needs none |
| *Not used:* tldraw | 5.7.0 | needs a licence key in production | — | Paid, and a second file format |

Library test (Chrome 148, a frame with `sandbox="allow-scripts"` and the page policy, boards scaled to 80%): sortablejs,
interactjs, moveable, perfect-freehand, snapdom and html-to-image all ran with no network request and no console message.
Konva, fabric, roughjs (4.6.6, 27 kB) and selecto (1.26.3, 64 kB) were sized only, not run.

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

## 18. Checks made on the example page

Chrome 148 through Playwright; the scripts are in `docs/screens/visual-mockups/src/checks/` (148 checks, all passing on the
committed page). Run as a plain file and inside a frame with `sandbox="allow-scripts"` served with the page policy; light
and dark; 1440 px, 780 px and 390 px touch.

- No console message, no request beyond the page itself, no horizontal overflow, no target under 24 × 24 px (a board's name
  keeps 24 px when zoomed out); lowest text contrast 4.79:1 in every state, light and dark (the number on a "not checked"
  note measured 3.79:1 and was fixed).
- Every tool, by pointer: resize by handle, buttons and keys; move by the grip (the line shows, the same element lands),
  by the buttons in and out of containers, and a board among boards; Esc cancels a drag; a drag on an element's body moves
  the boards, never the element; text, with empty refused; delete and put back; pen, arrow, box, and a drawing dragged.
- **Undo of every step gives back the delivered page exactly** (markup and every element's position), at each width, in
  the locked frame, and with `moveBefore` removed. Redo gives the edited page again. After "Done" the markup is byte for
  byte the delivered one once everything is undone.
- **The mockup still works after editing:** the moved, resized Start button still starts a sandbox; a changed title keeps
  the user's words through the mockup's own redraw; switching screens is still confirmed; drawings stay with their screen.
- **Nothing claims a success it did not check:** on the next version each note's sentence was compared with what the page
  really holds (sizes, order, text, presence). A missed size, a refused move and a refused delete stay open with both
  values; an element that is gone is "Not placed"; drawings and notes in words are "Not checked"; the next version carries
  no preview and no drawing.
- Phone: a finger resizes by a 44 px handle, moves with the buttons, draws one mark while the page stays still, then
  scrolls again; a finger on a drawing moves the drawing; Undo stays in reach.
- Keyboard and reduced motion: every element reached by Tab and selected by Enter; Esc steps out and focus returns; Ctrl/⌘ Z
  in a text field edits the field, elsewhere it undoes a step; no animation runs under reduced motion.
- Still true from the first version: a control wired to nothing ends in "Not done"; "Don't show the error" presses nothing;
  reopening a note sets the screen through the declared choice and never replays "Start a sandbox".
- Under the product's real note script (`src/server/pinScript.mjs`) and reader (`feedbackSpots`): the box reads exactly the
  three open decisions, all three are placed by id, and while the real "Add a note" is on a click on the mockup's control
  changes nothing.

**Not checked:** the app's own window (Chromium 126; only the missing `moveBefore` was imitated), a real iPhone or iPad
(touch was driven through Chrome), Safari and Firefox, a screen reader, a stylus, how the note box feels at half a phone
screen, the time the second voice choice adds, and Mermaid 13 output in Safari. The agent in the example is simulated, so
whether a real agent builds a move or a text change as asked is untested.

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
