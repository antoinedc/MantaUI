# Visual mockups: boards, resize and voice (converged proposal)

28 Dec 2026. Status: **proposal, nothing built.** Every new control here is unapproved until the user says yes (§13).
The page the user reads: `docs/screens/visual-mockups/proposal.html` (one file, no network, works in the locked frame).

Two models (Astra 6.3 and Fable 5.2) each wrote a proposal without seeing the other's, then criticised both. This is the one
converged answer. Where they differed is in §14.

## 1. The problem

- **Who:** the person reviewing a mockup an agent made, at a desk or by voice.
- **Need:** compare several designs at once, change a size by hand instead of describing it, and say which screen to show.
- **In the way:** a mockup is one page with a hand-made switcher. Nothing tells the app what that switcher can do, so a note
  forgets the screen it was written on, voice can't press anything, and a size change has to be put into words.
- **We'd know it worked when:** a note reopens its own screen; a resize comes back built and measured; "show me the limit"
  ends with that screen showing, or with an honest "not done".

The user's words this answers: "a full on Figma Canva", select, resize, click, comment; "the mockup should maybe declare that
it can take this action... the underlying work to be more declarative".

## 2. What exists today, and what is new

| Concept | Exists? (where) | Today | In this design |
|---|---|---|---|
| Page artifact, versions, lineage | Yes (`src/server/work/artifactBook.mjs`, `pageStore.mjs`) | Stored HTML, served in a frame with `sandbox="allow-scripts"` and the page policy (`src/server/widgets.mjs`, `WIDGET_CSP`) | Unchanged. Boards and diagrams are the same kind of page |
| Head button "Add a note" / "Notes 3" / "Done" | Yes (`src/renderer/work/PageNotes.tsx`) | One button whose words say what it does | Unchanged. Resize lives inside it |
| Notes pinned on an element, numbered markers | Yes (`src/server/pinScript.mjs`, markers in a closed shadow root in the page) | Anchor = marked id, else path, else text quote | Changed: a note also stores its screen (step 1) and may carry a resize (step 3) |
| Marked spots `data-feedback` / `data-feedback-ask` | Yes (`feedbackSpots` in `pageStore.mjs`, read at `deliver`) | Every marked spot is listed under "Asked for feedback" and numbered, with or without a question | Changed (small): a spot with no question becomes an anchor only (§8) |
| Notes list groups "Your notes", "Not placed", "Earlier notes" | Yes (`pageNotesView.ts`) | A sent note counts as resolved as soon as a newer version exists | Changed in step 3 for resize notes only: resolved needs a matching measurement |
| Where drafts live | `pageNotesStore.ts`: "in memory for the session" | Lost when the app restarts | **New** in step 3: kept on the box |
| "Send 3 notes", "It will come back as v4 of this page." | Yes (`PageComposer.tsx`) | One message to the agent, page text fenced as `page-provided` data | Unchanged; more data lines in the fence |
| What a mockup's switcher can do | **No.** Not found in `src/server`, `src/renderer`, `docs/opencode-plugins-v2/manta/tools/deliver.ts` | The switcher is plain HTML the app knows nothing about | **New:** the declaration (§3) |
| Boards, pan, zoom, Fit | **No** | A page scrolls | **New** (§5) |
| Resize handles | **No** | — | **New** (§7) |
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

## 7. Resize

Inside the existing "Add a note". No new mode, no new button in the head.

- Select **any element**: three handles (width, height, corner), drawn in the page like today's markers. Arrow keys move a
  focused handle 8 px. The note box also has − / + for width and height, so nothing requires dragging.
- The size **applies at once** and is measured. Where the layout gives a different size, the note says so in place: "The
  layout decides the width here: you asked for 306 px and it gives 290 px. The note still asks for your size."
- It is **yours, not built yet**: dashed outline and that label on the element and in the list. "Undo resize" restores the
  exact original; "Remove this note" removes both.
- Kept **on the box** per page and version: it survives closing the panel and restarting the app, and shows on another
  device. The preview is applied only on the version it was made on.
- **Send asks the agent to build it in.** The note adds data lines: from → to, the size measured in preview, the parent's
  width, the viewport width, the screen.
- The **next version is measured clean**, without replaying the preview, on the note's own screen (declared choices only):
  - within 4 px on each changed axis → resolved: "Built in v4: measured 206 px wide";
  - otherwise it **stays open**: "you asked for 306 px wide, v4 measures 290 px", plus the agent's reason if it gave one;
  - element not found → "Not placed", open.
- No editing of text in place: it was not asked for.

### States (the note box)

| State | When | What the user sees | Primary action |
|---|---|---|---|
| Empty | Element just selected | "Type a note", current width and height | Add note (off until there are words or a size) |
| Resized | A handle or − / + used | "290 → 206 px", "yours, not built yet", Undo resize | Add note |
| Layout decides | Measured ≠ asked | The sentence above, in the warning colour and in words | Add note (keeps the asked size) |
| Nothing to add | Add note with no words and no size | "Write a note, or resize the element, first." | — |
| Left open | Esc, Done or another element picked | A note with words or a size is kept; an empty one is dropped | — |
| Sent | After Send | Read-only; "It will come back as v4 of this page." | — |
| Save failed (box unreachable) | Draft can't be stored | Words and size stay on screen; "Not saved on the box yet. Trying again." | Retry |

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
- Notes, resize and voice on a page need notes built for iPhone first. That is its own project, **not in these four steps**.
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

### Step 3: resize

- [ ] Handles on any selected element, in the page, each target ≥ 24 × 24 px (44 on touch); arrows; − / +.
- [ ] Applies at once; "layout decides" is said when measured ≠ asked by more than 1 px.
- [ ] Draft and preview survive an app restart and show on a second device; Undo restores the original exactly.
- [ ] The preview never appears on a newer version.
- [ ] A new version is measured clean on the note's screen: within 4 px resolves; otherwise open with asked and measured;
      missing element is "Not placed" and open.
- [ ] A draft that can't be saved keeps the user's words and size on screen and says so.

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
| Boards with move, zoom, Fit; a board's name zooms to it | Asked ("full on Figma Canva") | Compare designs, see a whole flow | In-page script, three head buttons | **a** |
| Resize handles and − / + inside Add a note; "yours, not built yet"; Undo resize | Asked ("resize") | Change a size by hand | In-page script, note data, measurement | **b** |
| Notes kept on the box | Proposal, needed by b | Drafts survive a restart | New store on the box | part of **b** |
| Per-note outcome on the next version (built / still open with why) | Proposal, needed by b | "Done" is never claimed for a size that was not met | Measurement; optional one-line answer per note from the agent at `deliver` | part of **b** |
| A note's screen ("on “Sandbox limit reached”") | Proposal | A note is read where it was written | Step 1 | none: no new control |
| Diagram drawn unasked | Proposal | Systems and workflows are easier to follow | Guidance only | **c** |
| Voice on the open mockup | Asked ("ready for voice") | Hands-free review | Step 4 | in **d** (order) |
| The order of the steps | — | — | — | **d** |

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
| *Not used:* @panzoom/panzoom | 4.6.2 (2 Apr 2026) | MIT | 2,486 stars, last push 2 Nov 2026 | Not needed for boards on a plane |
| *Not used:* beautiful-mermaid | 1.1.3 (26 Feb 2026) | MIT, depends on elkjs (EPL-2.0 OR GPL-3.0-or-later) | 11,322 stars, last push 6 May 2026 | Replaced by official Mermaid |
| *Not used:* @mermaid-js/mermaid-cli | 12.2.0 | MIT | needs puppeteer ^25 (a browser) | The `mermaid` package's own command needs none |
| *Not used:* tldraw | 5.7.0 | needs a licence key in production | — | Paid, and a second file format |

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

Drawing tools, layers, free rearranging of boards, text editing in place, a second file format, voice on old mockups,
anything on iPhone beyond stacked boards, drawing diagrams on the box, and changing the stored page from a resize (most
mockups draw their screens by script, so the box cannot find the element in the file).

## 18. Checks made on the example page

Chrome 148 through Playwright, files opened directly and inside a frame with `sandbox="allow-scripts"` served with the page
policy; light and dark; 1440 px, 1024 px touch, 780 px, 759 px, 390 px touch.

- No console message, no request beyond the page itself, no horizontal overflow, no target under 24 × 24 px (a board's name keeps 24 px when zoomed out to 30%); lowest text
  contrast 4.63:1.
- A control wired to nothing: "Not done" by click and by voice. A control with no named result: "Changed, not confirmed".
- "Don't show the error": nothing pressed, also when the error is showing.
- A missed resize (a row) stays open with asked and measured; a removed element is "Not placed"; a met one is "Built in v4".
  The next version carries no preview.
- Reopening a note sets the screen through the declared choice; the "Start a sandbox" count is not replayed.
- Phone: no transform, a swipe over the boards scrolls the page (500 → 905 px), a sideways swipe does nothing. Tablet: an
  up/down swipe over the surface scrolls the page; a sideways one moves the boards.
- Under the product's real note script (`src/server/pinScript.mjs`): the box reads exactly the four decision spots; all
  four are placed by id; while the real "Add a note" is on, a click on the mockup's control changes nothing.

**Not checked:** the app's own window (Chromium 126), a real iPhone or iPad, a screen reader, the time the second voice
choice adds, and Mermaid 13 output in Safari.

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
- Package data (deps.dev, 28 Dec 2026): mermaid 13.0.0, parse5 8.1.1.
- Modern web guidance: `drag` (handles as buttons, pointer capture, keyboard, a no-drag alternative), `accessibility`.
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
  note([You add a note or resize]) --> agent[Agent builds the next version]
  agent --> meas[Measured: as asked?]
  meas -->|yes| closed([Note closed])
  meas -->|no| open([Note stays open, with why])
```

Phone: the first seven lines as `graph TD`, and the last four as a second `graph TD`.
