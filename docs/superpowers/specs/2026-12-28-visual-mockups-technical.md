# Visual mockups: technical plan for steps 1b, 2 and 3

28 Dec 2026, @tech-lead. Status: **plan, no product code.** It turns `2026-12-28-visual-mockups.md` ("the spec", § = its
sections) into contracts and @dev briefs, after the user approved the clickable mockup ("this is great lets go").
Sections of this file are written **P1.2**. Line numbers for the example mean
`docs/screens/visual-mockups/src/template.html` at `99178584`.

Out: iPhone, voice (step 4), changing the stored page from an edit.

Labels: **CONFIRMED** = read in the code or run; **ASSUMED** = chosen on what the code and spec support, not proven.

## P0. The shape in one page

- The page's frame runs the tools: it knows the elements, draws the overlays and shows the preview.
- **The app owns everything that lasts**: which tool is on, the list of changes, undo, Send. The frame proposes, the app
  accepts and sends the list back, the frame draws from that list. So there is one truth, and it survives the frame.
- **The box keeps the changes**, one row per change, and decides numbers and outcomes.
- A preview is always rebuilt: take back everything we wrote, find every element on the page as delivered, apply the list
  again. Undo is "send a shorter list".
- The next version is measured in a **second, hidden copy of the page** that gets no preview, so checking never flips the
  screens in front of the person.
- What the person types in a comment never enters the page. (A changed text has to.)

One gesture, end to end: drag released → frame sends `edit` (seq 7) and keeps the drag's picture → app checks it, adds the
undo step, sends the list with `ack: 7` → frame rebuilds the preview → the app writes the one change to the box. If the box
is away, everything stays on screen and the head says so.

**Browser facts checked for this plan** (Chromium headless shell 1228 on this box, own probe, 28 Dec 2026; the app's
Chromium 126 is still to be checked, by T2, T3 and T7):

| Question | Result |
|---|---|
| Does a frame hidden behind the visible one run its script and animation frames? | Yes: 251 animation frames in 2 s, the same as the visible one; `checkVisibility` true. One placed off screen gets 2, so never place it off screen |
| Can the page's own canvas element fill the frame as a `popover="manual"` inside `sandbox="allow-scripts"`, and be put back? | Yes: it covered the frame, and the markup afterwards was identical |
| Take back, re-apply, on markup a page redraws itself | Exact on a static page and after a full redraw; our own writes did not retrigger it (1 pass, no loop); a text the page changed under a preview became the new base ("12 of 16") |
| Known gap | If the page appends to a list whose last item we moved, undo puts that item after the new one. Rare, visible, gone on reload: accepted |

The example's own checks were not usable here (this box has no fonts, so text has no width); its 238 passes are the spec's.

---

## P1. Contracts

### P1.1 Words and what counts as a mockup

- **Board**: an element with `data-manta-board="<name>"` (1–60 characters).
- **Mockup**: a page whose *live* document has at least one board. Read live, never at delivery: pages draw boards by script
  (the example does).
- **Canvas**: the element with `data-manta-canvas`. Its first element child that contains every board is the **plane**. New
  agent-facing mark, not in the spec: the script needs a box to clip and one to move, and wrapping the author's markup at
  load would restart its content and break its CSS. Boards without a valid canvas still get the tools, just no pan and
  zoom, and `deliver` tells the agent.
- **Part**: a selectable element (P2.3). **Change**: one row in the list: words, edits, or a drawing. The UI says "change"
  on a mockup, "note" elsewhere.
- Every page already delivered has no board, so it gets Use and Comment only, until redelivered with boards.

### P1.2 Messages between app and frame

Rules, as for pins today (`pagePins.ts`): the frame accepts only from `parent`; the app accepts only from this frame's own
window, only the exact keys below, within the caps; anything else is dropped. The page can fake any of them: it can then
mislead its own feedback and nothing else, because everything that came from a frame is treated as page data (P1.7).
`mantaPins`, `pin`, `spot`, `esc`, `placed`, `mantaEndSpace`, `open` and `height` keep their shapes (plus 1a's additions,
and one optional `mantaPins.open: boolean`, sent on a mockup only: a comment or the notes list is open).
The new shapes live in one new file, `src/renderer/work/pageTools.ts`.

```ts
type Tool = "use" | "move" | "hand" | "text" | "comment" | "pen" | "arrow" | "box";

// ---- app → frame. Sent when the page has loaded and whenever a field changes. The frame is inert until the first one.
{ mantaTools: {
    v: 1,
    tool: Tool,
    can: "none" | "all" | "old" | "sending",  // none: draw no toolbar (T2 sends this, and T6 while its switch is off).
                                      // old: a newer version exists; only use, hand and comment work, and the toolbar says why
    latest: number,                   // for that sentence: "This is v3. Open v4 to edit."
    dark: boolean,                    // the app's theme (the frame can't know it)
    foot: number,                     // 0..1000 px the app covers at the frame's foot; the toolbar sits above it
    ack: number,                      // the last edit seq the app has dealt with, accepted or not
    changes: FrameChange[],           // ≤ 100: this version's unsent changes that have edits or a drawing
    views: FrameViews,                // same value as mantaPins.views (1a)
    do?: { seq: number, kind: "full" | "unfull" | "go" | "settle", key?: string } } }
                                      // settle: submit what is being typed, then answer {settled: seq}
type FrameChange = { key: string, n: number, target: Target, edits: Edits | null, draw: Draw | null };  // never the words

// ---- frame → app
{ canvas: { v: 1, boards: number, narrow: boolean, full: boolean, zoom: boolean } }   // answer to the first mantaTools, then on change. zoom: a valid canvas
{ tool:   { ask: Tool } }                                          // a toolbar press or a letter. The app decides
{ edit:   { seq: number, key?: string, target: Target, set: EditSet } }   // one finished gesture
{ mark:   { seq: number, target: Target, draw: Draw } }            // one new drawing; moving it later is an `edit` with its key
{ drop:   { key: string } }                                        // Delete on a selected drawing
{ note:   { key?: string, target: Target | null, x: number, y: number } } // Comment on a mockup: open the bubble here. null: the whole mockup
{ step:   "undo" | "redo" }                                        // Ctrl/⌘ Z, Shift Z, Y inside the frame
{ fault:  "redraws" }                                              // P2.2: previews are off on this page
{ settled: number }                                                // the answer to `do: settle`, after any `edit` it caused
```

- **The app owns the tool** for one reason: the desktop's main process must refuse the page's links *before* the frame
  stops clicks (today's rule, `usePagePins.ts`). On `{tool:{ask}}` the app sets the main process
  (`setPageCommentMode(tool !== "use")`), then sends `mantaTools`.
- `EditSet` is `{ size?, place?, text?, gone?, draw? }`: each key present replaces that part, `null` removes it. A change left with
  no words, edits or drawing is removed by the app.
- Text and drags show their own picture until the message whose `ack` ≥ their `seq` arrives. No answer in 1 s: the frame
  falls back to the last list.
- **Typing is submitted** when the frame loses the focus. Before Send, close or a version switch the app also asks
  (`do: settle`) and waits for `settled`, at most 1 s. Words typed are accepted even if a newer version or a send
  arrived meanwhile: they stay as an unsent change.
- **Esc** inside a mockup: a gesture or typing, the app's comment or list (`mantaPins.open`: the frame sends `esc`), the
  selection one level out, the tool back to Move, then `esc` as before. An app that never says `open` gets the order
  it had.
- **An old box** never answers `canvas`: 1,500 ms after load (the existing `SILENCE_MS`) the app shows today's "Add a note".
  **An old app** never sends `mantaTools`: the frame behaves exactly as today. No version numbers compared.
- On a page with no board, the app maps the tools onto today's messages: Comment = `mantaPins.mode: true`, Use = `false`.
  Nothing else changes there. On a mockup `mantaPins.mode` stays `false`: the tools stop the clicks and send `note`.

### P1.3 The change

One module, `src/shared/pageChanges.mjs` (+ `.d.mts`), used by the app, the box and the tests: `checkChange(value)`,
`checkTarget`, `checkEdits`, `checkDraw`, `outcomeOf`, and the caps. The renderer's frame validators call it; the box calls it
on every write. The in-page script can't import it, so a test feeds real frame output through it.

```ts
type PageChange = {
  id: string,                 // "chg_" + 16 hex, made by the app; never reused
  n: number,                  // shown on the pin; given by the box (P1.4)
  on: string,                 // the ARTIFACT ID of the version it was made on. Never compare version numbers: they shift
  version: number,            //   when old versions are pruned. `version` is what to print
  target: Target | null,      // null = the whole page
  text: string,               // the person's words, or the transcript; "" allowed when there is an edit
  voices: { id: string, durationMs: number }[],
  edits: Edits | null,
  draw: Draw | null,          // never together with edits
  state: "draft" | "sent",
  sent: { on: string, version: number, at: number } | null,
  outcome: Outcome | null,    // P1.6, written by the box only
  rev: number                 // the box's; 0 before the first save
};
type Target = {
  anchor: PinAnchor,          // as today: id?, tag, path, text, quote, ox, oy
  name: string,               // "Button “Start a sandbox”" (P2.3)
  board: string | null,
  shape: string,              // tag + sorted class names, ≤ 160: tells one element from another on a redrawn screen
  screen: Record<string, string> | null,   // 1a's screen
  view: { w: number, h: number },          // the frame's size when it was made
  alike?: number                           // parts of its tag and classes its container held, itself included, on the page as delivered
};
type Edits = {
  size?:  { from: { w, h }, to: { w?: number, h?: number } },           // CSS px, unzoomed; only the axes that changed
  place?: { from: Slot, to: Slot, order: Sig[], at: number, words: string, seq: number, stuck: boolean },
  text?:  { from: string, to: string },
  gone?:  true
};
type Slot = { in: Ref, before: Ref | null };                            // a place in the page as delivered
type Ref  = { path: string, id?: string };
type Sig  = { tag: string, text: string, id?: string };                 // `order`: the container's parts as previewed, `at`: ours
type Draw = { kind: "pen" | "arrow" | "box", pts: [number, number, number][], dx: number, dy: number, about: string };
```

| Cap | Value | Why |
|---|---|---|
| Unsent changes per page | 100 | More than anyone sends; bounds the frame message |
| Rows per page, all versions | 500 | Oldest *sent and settled* rows go first |
| One change | 16 KB of JSON | A 400-point pen stroke is about 6 KB |
| Pen points | 400 | Dropped under 2 px apart (as the example), then thinned evenly |
| Words | 4,000 characters | |
| Text `from` / `to` | 1,000 each | Longer: "Too long to edit here. Leave a comment." |
| Size | 8–4,000 px, whole numbers | |
| `name` 80, `board` 60, `about` / `words` 160, `order` 24 entries, `Sig.text` 40, paths 400 | | As today's `PIN_PATH_MAX` |

At most one change per element: the app merges an `edit` whose `key` is missing into the draft with the same `on`, screen and
`anchor.id` or `anchor.path`.

### P1.4 The box's store

Two tables, added in `artifactSchema.mjs` (additive, idempotent, `user_version` untouched, unread after a rollback):

```sql
CREATE TABLE IF NOT EXISTS page_change (
  lineage TEXT NOT NULL, id TEXT NOT NULL, n INTEGER NOT NULL, state TEXT NOT NULL, rev INTEGER NOT NULL,
  body TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (lineage, id)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS page_change_head (
  lineage TEXT PRIMARY KEY, rev INTEGER NOT NULL, sent_n INTEGER NOT NULL DEFAULT 0, sent_line TEXT, updated_at INTEGER NOT NULL);
```

Code: `src/server/work/pageChanges.mjs` (`createPageChanges({ handle, book, publish, now })`). Four `/rpc` channels next to
the other `artifacts:*` ones. All answer the same document:

```ts
type PageChangesDoc = { v: 1, lineage: string, rev: number, changes: PageChange[], sentLine: { text, version } | null };

"artifacts:page-changes"         { id }                                  → doc
"artifacts:page-changes-write"   { id, set: PageChange[], remove: string[] }  → doc & { refused: { id, why: "sent" | "full" }[] }
"artifacts:page-changes-sent"    { id, sent: { id, rev }[], line: string }    → doc
"artifacts:page-changes-checked" { id, results: Found[] }                → doc
```

- **Access.** `/rpc` behind the box token, as every `artifacts:*` channel. `id` is an artifact id; the box reads the row
  (`book.rowOf`), refuses anything but a page (400) and works out `lineage` itself. **A client never names a lineage.** Audio
  ids are kept as text; nothing here reads a file.
- **Errors: class 1** (BET-1460), through `ArtifactError` like its neighbours. 400 "That change can’t be kept: <plain
  reason>."; 409 "This page already has 100 changes waiting. Send them or remove some."; 503 "Couldn’t save your changes.
  Trying again." The cause goes to the log, without the person's words.
- `write`: one transaction, ≤ 100 `set` and ≤ 200 `remove`. It ignores the client's `state`, `sent`, `outcome` and `rev`. A
  sent change is never altered (refused, `why: "sent"`), but may be removed from view.
- **Numbers.** A new id asking for a free `n` keeps it; otherwise it gets `max(every n here, sent_n) + 1`. `sent_n` is the
  highest number ever sent, so a number the agent has seen never returns for something else.
- `sent`: marks only rows whose `rev` matches: one edited while Send was in flight stays a draft with its new content (today's
  rule). Sets `sent.on` to the latest version's id.
- `checked`: `id` is the version that was measured. The box computes the outcome itself (`outcomeOf`), only for sent changes
  older than that version. The first answer for a version stands; a second is ignored.
- After a write that changed something: `publish({ kind: "page.changes", payload: { lineage, rev } })` on `/events`.
- **End of life.** `artifactBook.prune` removes the rows of a lineage when its last version goes (90 days, unless still
  Ready). They cannot be reached without the page.
- Capability `page-changes-1`. Without it the app keeps notes in memory, as today.

### P1.5 Two devices

- Writes carry **only the changes touched**, so two devices working on different elements never collide. On the same element
  the last one wins, and the other device's screen shows it at once. No merge of one change's content: one person, two
  screens, a visible and undoable result.
- A device re-reads when `page.changes` carries a higher `rev`, on reconnect, and when the panel opens.
- Its own unsaved changes are laid over what it read. Two devices giving the same number: the box renumbers the second, before
  it has gone anywhere.
- An undo step holds the touched changes before and after, never the whole list, so undo never removes what the other device
  added. A change sent meanwhile is skipped. Undo is per device, in memory, ends at Send (§7.6).
- Both press Send at once: the agent may get the same changes twice. Rare and harmless; not guarded.
- The app dies between the message going out and `sent` being saved: the changes still show as waiting. Rare, visible; not
  guarded.

### P1.6 Checking the next version

**Who.** The app: the box has no browser. **When.** The page opens at its latest version (or a newer one arrives while it is
open), and there are sent changes made for an older version whose outcome is missing, `open` or `gone`. So something still open
in v4 is looked at again in v5.

**Where.** A second `PageFrame` with the same address and flags, in the same box as the visible frame, **behind it**
(`z-index`), `inert`, `aria-hidden`, sized to the change's `view`, removed when done. It gets no `mantaPins`, no `mantaTools`,
no preview, and its link requests are refused.

```ts
{ mantaCheck: { v: 1, seq: number, views: FrameViews, jobs: { id, target, edits }[] } }   // app → hidden frame, ≤ 100 jobs of ONE view size
{ checked:    { seq: number, results: Found[] } }                                          // the answer
type Found = {
  id: string,
  how: "id" | "quote" | "path" | "none",
  screenFailed?: string[],                                    // choices that could not be set
  size?:  { w: number, h: number },
  text?:  string,                                             // ≤ 1,000
  place?: { ok: boolean | null, words: string },              // null: the container was not found
  fewer?: boolean                                             // P1.6 rule for Delete
};
```

In the frame, jobs are grouped by screen; each screen is set once through declared choices (1a's `restore`), two animation
frames pass, then everything is measured.

**Finding the element**, first hit wins, only a *single* hit counts:

1. `data-feedback` = the id we asked the agent to keep (P1.7), or the element's own marked id;
2. in the board of the same name (else the whole page): same tag, and its text is the asked text, or the delivered one, or
   the stored quote at ≥ 0.8 (today's measure);
3. no text at all: same path, same `shape`, same label, and the only one of its `shape` in its board, then and now. A part
   that had a double when described (with words: same tag and words) is found by rule 1 only, and a lone hit among other words
   counts only for a move, between the neighbours it was asked to have. So the quote of a part with a double has no `exact`
   (with words) or carries a `suffix` (without), and its `prefix` is not words but a fingerprint of its row.

Several equal hits = not found. Better "couldn't be checked" than a wrong "built".

**On the same version** (the previews), an element found by its path must also be told apart from a copy of it:

- It had a double when described: its row must have the stored fingerprint, computed on the page as delivered (a short hash of
  what the row says and of its labels, never the words). The row is the box just below the closest one that also holds a
  double; where another row says the same, the box round them both, so the preview stays only while nothing in it changed.
- No words: its label and what stands round it must be the stored ones (numbers may tick).
- A double that appeared after the change was saved (no fingerprint): it must be the only one of them with the stored
  surrounding words (without words: surrounding words and label).

| Edit | Met when |
|---|---|
| Size | Each changed axis within 4 px, unzoomed, and closer to the asked size than to the old one |
| Place | The container is found and holds the element, and its nearest neighbours *among the parts both versions have* (from `order`) are the asked ones. Container not found, or none of the asked neighbours in it: not decided |
| Text | The same words, spaces collapsed |
| Gone | Not found by any rule, its container is found, **and** (below). Otherwise not decided: a reworded button must not read as deleted |

Gone, when it was the only one of its `shape` there (`alike` 1 or absent): no part of that `shape` is left in its board, the container holds fewer of its tag than
its path counted, and no part of the board reads its words. When it was one of several (`alike` > 1): the container holds fewer parts of its tag and classes, by at
least the number of such deletes there not yet accounted for; its words read neither as a part of the board nor anywhere in the container, numbers aside (where
several had the same words, the drop alone decides); and restyling that leaves none of them while the tag remains decides nothing.

**A claimed delete is asked of the older version too** (the app, `usePageCheck`): a part that only shows after an undeclared press is absent from a fresh load of any
version. The same check runs on the version the change was made on; if it also says gone, can't check or doesn't answer, `fewer` is dropped: "Not placed".

`outcomeOf(change, found)` (shared, run by the box):

```ts
type Outcome = { on: string, version: number, at: number, found: Found | null,
                 result: "built" | "open" | "gone" | "unchecked", met: { size?, place?, text?, gone?: boolean | null } };
```

- no edits, or a drawing → `unchecked`. Any edit `false` → `open`. Else any edit not decided, or the screen failed, or
  the element not found (and not a met Delete) → `gone` (shown "Not placed"). All met → `built`.
- **Only `built` reads as resolved.** Today's "a newer version exists, so it is resolved" stays for plain notes on pages with
  no board, and stops for changes.
- The sentences of §7.7 are made in the app from `met` and `found`. The box stores facts, never sentences.
- No answer within 10 s: nothing is stored, the list says "Not checked yet: the page didn’t answer.", and the next opening
  tries again.
- Nobody opens the new version: nothing is checked, and nothing claims otherwise.

**The agent's answer per change.** `deliver` takes an optional `answers: [{ n, text }]` for kind `page` (≤ 100, text ≤ 300,
plain). Stored in the version's payload, sent as `page.answers`, shown under the outcome as "@dev: …". Additive; an unknown
number is dropped and named in the tool's answer.

### P1.7 What the agent receives

One message, as today: head line, the whole-page words, then one entry per change. **Everything that came through the frame is
inside the `page-provided` fence**, escaped by today's `pageValue`, including the new text the person typed in place: it
passed through the page, so the page could have altered it. Only the bubble's words are outside.

````
3. Change to an element
   ```page-provided
   name: "Button “Start a sandbox”"
   keep_id: "chg-9f2c41d0"
   board: "A · Count first"
   screen: "Sandbox limit reached"
   tag, path, text, offset: as today
   size: wide 290 -> 274 px
   place: from "in Body, after List" to "first in List, before Row “web-preview”"
   text_from: "Start a sandbox"
   text_to: "Start sandbox"
   delete: yes
   drawing: "arrow from Count to Meter"
   ```
   Note: make it calmer
````

- `keep_id` is the element's own `data-feedback` id, else `chg-` + the first 8 hex of the change's id. The block's
  introduction asks: build these in the page itself, put `data-feedback="<keep_id>"` on each changed element still in the page (it
  draws nothing: 1a made a mark without a question an anchor only; a delete has no `keep_id` line), and answer refusals through `answers`. With a drawing it says once
  that it points at a place, is not built as drawn, and to ask if no words come with it. A container or neighbour is named as on the delivered page.
- **`FEEDBACK_MAX_CHARS` goes from 20,000 to 60,000.** An edit entry is about 400–700 characters (counted on the shape above),
  so today's cap stops at 30–50 changes. 60,000 characters is roughly 15,000 tokens at worst (4 characters per token), once
  per Send. Above it the app says by how much, before sending.

### P1.8 Agent-facing marks

| Mark | Task | Said in the `deliver` description |
|---|---|---|
| `data-manta-canvas`, `data-manta-board` | T2 | Two or more designs side by side: put each in an element with `data-manta-board="<name>"`, all in one row inside `<div data-manta-canvas>`, which gets no other styling; the row wraps by its own CSS |
| `data-feedback="chg-…"` and `answers` | T7 | As P1.7 |

The deliver answer gains one line when boards were written in the file: "Boards: A, B, C on a canvas." or "Boards found but no
`data-manta-canvas` around them: no pan and zoom." It is advice; the live document decides.

---

## P2. The in-page script

### P2.1 How it reaches the page

- As today: inline in the page's `<head>`, added by `withPageScripts` when the box serves a page to the app's frame. Never in
  the stored file, a widget, the public copy, or at top level (`parent === window` returns at once, which is the iPhone).
- **Each module is one self-contained factory function**, turned to text and joined in one closure: the pattern 1a set with
  `viewsKit` → `pinFrame`. No bundler: the box runs from source and the release ships `src/` as it is, so a build step would
  add a generated file to keep in step on every box.
- `pageTools/index.mjs` joins them and removes whole-line comments and indentation. Tests: every factory is run through
  `new Function` in a bare context (a stray import or outer name fails), and the result parses.
- perfect-freehand 1.2.3 sits in the repo as text with its MIT notice.
- Size: today's pin script is 17 kB, the example's 44 kB minified. Expect **about 90 kB per page load, inline**. Pages may be
  5 MB, so this is not worth a cache or a second request. T5 reports the number; over 150 kB it must say why.
- One rule: this code never throws into the page. Each entry point is guarded; an error turns the tools off (`fault`) and
  leaves the page working.

### P2.2 Modules (new folder `src/server/pageTools/`)

```
pins (pinScript) ─ kit (1a)
        │
locate ─┬─ layer ─┐
        └─ parts ─┼─ tools ── index        check uses locate + kit only
canvas ───────────┤
ink ──────────────┘
```

| Module | Owns | Task |
|---|---|---|
| `canvas.mjs` | Boards, plane, pan, zoom, fit, full size, narrow | T2 |
| `index.mjs` | Joining, the one `message` listener for the new messages, order of keys and Esc | T2, then T5 |
| `locate.mjs` | Describe an element (`Target`, `Ref`, `Sig`, name) and find it again: on this version, and on the next | T3 |
| `layer.mjs` | Previews: take back, find, apply; watching the page | T3 |
| `parts.mjs` | What a click selects; places for a move; what a drag would do | T3 |
| `ink.mjs` | Drawings: shape, `about`, drawing on a board | T5 |
| `tools.mjs` | Toolbar, glass, selection, handles, gestures, typing, keyboard | T5 |
| `check.mjs` | P1.6 | T7 |

**`layer.mjs`, the heart:**

- `apply(changes)`: (1) stop watching; (2) take back our writes, newest first, each only if the page still holds what we
  wrote (otherwise the page changed it, and its value is the new base); (3) find *every* element, on the delivered page;
  (4) apply place by `seq`, then size, text, gone; (5) drop what the watcher saw of our own work; (6) watch again.
- Writes: inline style with `!important` (it must beat the page's CSS), child nodes for text, `moveBefore` or `insertBefore`
  for a place. The `style` attribute is removed if it wasn't there. Nothing else is ever left on the page's elements.
- Applied only if it is the same thing: found by id or path, **same tag, and** the declared screen matches or its text or
  `shape` does. Otherwise it waits: a page that draws each state in the same box would otherwise show an edit on another
  element.
- The page changes something: `apply` again, once per animation frame. More than 20 passes in a second = the page redraws in
  answer to us: previews off, `{ fault: "redraws" }`, and the app says "This mockup redraws itself, so your changes are kept but
  can’t be shown." Paused while typing or dragging.

### P2.3 What must be designed new (the example had names written into its markup)

- **Parts.** Every showing element inside a board, except: `script`, `style`, `template`, `br`, `wbr`, `option`, `source`;
  anything inside an `<svg>` (the drawing is one part); and pass-through wrappers (one element child, no text of its own, the
  same box within 1 px).
- **Names.** Role word + short text: aria-label, else own text, else `alt` / `placeholder`; ≤ 40 characters. "Button “Start a
  sandbox”", "Row “web-preview”", "List", "Image", else "Box". Words by tag and role: button, link, field, title (h1–h6), list,
  row (li, tr), table, image, picture (svg), text, box.
- **A path must lead back.** After describing, the script looks the path up; if it is not the same element (over 12 levels,
  closed parts) the edit is refused with "Can’t edit this part. Leave a comment."
- **Finding on the next version** (P1.6). **Clean undo on a page that redraws itself** (above).

### P2.4 Reuse map

| Example lines | What | Verdict |
|---|---|---|
| 500–563 | The mockup, its render | Not product. Becomes the test fixture, without `data-n` / `data-k` |
| 565–612 | Read and press controls, status line | Dropped: 1a's `viewsKit` does it. Keep only the wording and look of the short status |
| 614–645 | Fit, zoom, zoom at pointer, wheel | **Reuse.** New: choose the plane width (P2.5); markers hidden when clipped |
| 647–691 | One-pointer state machine, 4 px threshold, touch rule, swallowed click | **Reuse**, split: pan to `canvas`, the rest to `tools` |
| 692–709 | Narrow mode, full size | Rewrite: full size is the canvas element as a popover, not a moved viewer |
| 713–726 | Names, `kids`, `boardOf` | Rewrite (P2.3) |
| 728–748 | History, one change per element | Rewrite in the app: the frame has no history |
| 750–776 | Applying order, sizes, text | Rewrite as `layer.mjs`; keep the arithmetic (`changed`, `asSize`) |
| 780–850 | Drawings, `aboutOf` | **Reuse.** Board and points from P1.3; drawn in our overlay, not in the board |
| 852–889 | Overlay: selection, handles, size label, edges | **Reuse** the geometry; numbered pins stay `pinScript`'s |
| 891–945 | Select, go in, go out, siblings | **Reuse** the logic on `parts.mjs` |
| 947–959 | Resize | **Reuse**; one message at release instead of one per move |
| 961–1039 | Place finding, edges 8/4/2 px, keyboard steps, drop line, animation | **Reuse** the logic; the best-tested part of the example |
| 1041–1059 | Typing in place | **Reuse**; add: the page removed the element while typing → keep the words as a change |
| 1067–1086 | Comment bubble | Dropped: the app's note popover (P3, T6) |
| 1096–1120, 1122–1170 | Toolbar, keys | **Reuse**; undo keys send `step`; tips as in §19's departures |
| 1172–1204 | List of changes | Rewrite in React, from today's Notes list |
| 1206–1255 | Next version, comparison | Keep the comparison and the sentences; the rest was simulated |
| 1257–1287 | Voice | Out |
| `src/checks/*` | 238 checks | Port tools, keyboard, phone, locked-frame, next-version to the served page (T5, T7) |

### P2.5 Decisions inside the frame

- **Where our pieces live:** one element on `<html>` with a closed shadow root, itself `popover="manual"`, full frame, letting
  the pointer through except on our pieces. It is shown again after the canvas goes full size, so it stays on top. The pins'
  own host is re-shown the same way.
- **The glass** covers the canvas only, so the mockup's own switcher above it stays usable (§7.1). A canvas-less mockup: it
  covers the boards. Key events are caught on `window` first, as pins do today.
- **Canvas size:** full width, height = frame height minus `foot`, at least 320 px. Plane width: try 1, 1.5, 2 and 3 times the
  canvas width and one single row; take the one that fits largest. Same inputs, same result, so the hidden check frame lays
  out the same way.
- **Esc**, first match wins: typing → a drag → the app's bubble (`{esc}`) → selection one level out → nothing selected → tool
  back to Move → nothing. It never closes the panel from inside the frame while a tool is on.
- **Full size:** the canvas fills the *frame*; the viewer's head stays, because it holds Undo, Send and the way out. The rest of
  the page is `inert` meanwhile; every attribute touched is put back exactly.
- Every page load starts with Use on, nothing selected, fitted.

### P2.6 In the app

| File | Owns | Task |
|---|---|---|
| `src/shared/pageChanges.mjs`, `.d.mts` | Shapes, caps, `outcomeOf` | T1 |
| `src/renderer/work/pageTools.ts` | The messages of P1.2 and P1.6 | T2 creates it (`mantaTools`, `canvas`), T6 completes it |
| `src/renderer/work/pageNotesStore.ts` | Same exported functions, now a copy of the box's list with a save queue | T6 |
| `src/renderer/work/usePageTools.ts` | Tool, undo, applying `edit` / `mark` / `drop`, saving | T6 |
| `src/renderer/work/PageToolsHead.tsx` | Undo, Redo, "N changes", Send; Full size (T2) | T2, T6 |
| `src/renderer/work/usePageCheck.ts` | The hidden frame and its jobs | T7 |

The save queue: one write in flight, later gestures joined into the next; retry after 2, 5, 10, then every 30 s, at once on
reconnect.

---

## P3. Tasks

```
1a (running) ──┬── T2 boards ───────────┬── T5 toolbar in the page ──┐
               ├── T3 editing engine ───┘                            ├── T7 next version, switch on
voice line ────┴── T4 notes keep their screen ── T6 changes in app ──┘
T1 box store (now) ─────────────────────────────┘
```
(T6 also starts from T2's small app files.)

| Task | Needs merged | Runs beside | What a user has after the merge |
|---|---|---|---|
| **T1** The box keeps changes | nothing: **start now** | 1a, voice | Nothing visible |
| **T2** Boards: pan, zoom, full size | 1a | T1, T3, T4 | Step 2, whole and working |
| **T3** Editing engine | 1a | T1, T2, T4 | Nothing: code no page loads |
| **T4** Notes keep their screen (1b) | 1a, **voice line** | T1, T2, T3, T5 | Step 1, whole |
| **T5** Toolbar and gestures in the page | T2, T3 | T4, T6 | Nothing: silent until the app speaks to it |
| **T6** Changes in the app | T1, T2, T4 (so **voice line**) | T5 | Notes survive a restart and show on both devices. The toolbar is behind a switch in the code, off |
| **T7** Next version checked, switch on | T5, T6 | — | Step 3, all at once |

- **Only T4 and T6 truly need the voice line**: they change the files it owns first. T1, T2, T3 and T5 don't touch them, so
  four of seven tasks can finish while it waits for its approval.
- If the voice line is refused, T4 starts as it stands, and T6 makes "send takes the notes to send" itself. If it is only slow
  when T5 is done, letting T4 go first is the lead's call; the voice line then rebases.
- One switch: `PAGE_TOOLS` in `src/renderer/work/pageTools.ts`, a constant, `false` until T7. Not a setting. Tests and the
  demo turn it on.
- Editing is not released before the check exists: without it a sent change would read as resolved as soon as v4 arrives,
  the claim §7.7 forbids.

**Who owns which file** (a task touches no other product file without saying so in its report):

| Task | New | Changed |
|---|---|---|
| T1 | `src/shared/pageChanges.mjs`, `.d.mts`, `src/server/work/pageChanges.mjs` + tests | `artifactSchema.mjs`, `artifactRpc.mjs`, `artifactBook.mjs` (prune only), `rpc.mjs` (one line), `boxCapabilities.mjs`, `src/shared/api.ts`, `httpApi.ts`, `demoWork.ts`, `tests/app-contract/*` |
| T2 | `pageTools/index.mjs`, `canvas.mjs`, `src/renderer/work/pageTools.ts`, `PageToolsHead.tsx`, `scripts/visual/wm-boards-electron.cjs` | `framedHtml.mjs`, `pinScript.mjs` (redraw hook, clipped markers), `PageFrame.tsx`, `PagePanel.tsx`, `wmPage.css`, `deliver.mjs`, `deliver.ts` (description) |
| T3 | `pageTools/locate.mjs`, `layer.mjs`, `parts.mjs` + tests, `scripts/visual/page-engine.mjs` | `pinScript.mjs`: only to return its describe and quote functions |
| T4 | — | `pagePins.ts`, `usePagePins.ts`, `pageNotesStore.ts`, `pageNotesView.ts`, `PageNotes.tsx`, `PageFrame.tsx` if needed |
| T5 | `pageTools/tools.mjs`, `ink.mjs`, `perfectFreehand.mjs`, `scripts/visual/page-tools.mjs` | `pageTools/index.mjs` |
| T6 | `usePageTools.ts` + tests | `pageTools.ts`, `PageToolsHead.tsx`, `PagePanel.tsx`, `PageComposer.tsx`, `pageNotesStore.ts`, `pageNotesView.ts`, `PageNotes.tsx`, `usePagePins.ts`, `pageFeedback.mjs` (cap), `wmPage.css` |
| T7 | `pageTools/check.mjs`, `usePageCheck.ts`, `scripts/visual/wm-page-tools-electron.cjs` | `pageTools/index.mjs`, `pageTools.ts`, `PagePanel.tsx`, `pageNotesView.ts`, `PageNotes.tsx`, `deliver.mjs`, `deliver.ts`, `artifactBook.mjs` (`answers`), `src/shared/workTypes.ts`, `README.md` |

T2 and T3 both touch `pinScript.mjs`, in different places: whoever merges second rebases.

---

## P4. Briefs

Each brief is ready to paste. It names this file; if the file is not on `main` yet, get it from the branch that carries it
(`git_fetch` with that branch, then `git show origin/<branch>:docs/superpowers/specs/2026-12-28-visual-mockups-technical.md`).

### P4.0 Rules in every brief

> - Read `AGENTS.md`, then the sections named. The contracts in P1 are fixed: if one can't work, stop and report, don't adapt it.
> - Any HTML, CSS or client-side script: load the `modern-web-guidance` skill **first** (search → retrieve → build → cross-check,
>   `DISABLE_TELEMETRY=1`) and end the report with its disclosure section. The app's window is Chromium 126: no `moveBefore`,
>   `closedby`, `interestfor` or `popover="hint"` without a fallback. No container query in the page's head: it kills the
>   renderer there (`src/renderer/work/README.md`).
> - Builds, full suites, full typechecks and browser runs go to a Freestyle VM only: `~/.local/bin/fs-run.sh better-ui
>   <worktree> '<cmd>'`, in the background. One test file may run locally: `npm run test:file -- <path>`.
> - While iterating, only related tests. The full check (`npm run typecheck`, `npm test`) **once at the end**, again only if code
>   changed after it.
> - No control, step, setting or confirmation beyond the spec and the approved example. A need you find is reported, not built.
> - A press always does something visible, says why not, or isn't there. No empty handlers, no swallowed errors.
> - No new dependency. No test made to pass by loosening it. Every bug you fix gets a test that failed before.
> - Never write what the person typed, or page text, to a log.
> - New branch from `main`, small commits, a draft pull request through `git_publish`. Don't merge, tag or deploy.
> - Weigh edge cases by likelihood and damage. Rare and recoverable: one line in the report, no code.
> - **Report:** what a user has now; what you checked, with the command and its result; the browser checks with screenshots;
>   anything that differs from this plan and why; what you did not check; the commit.

### P4.1 T1: the box keeps changes to a page

> **Goal.** The box stores a person's notes and changes on a delivered page, so a later task can make them survive a restart
> and show on a second device. Nothing in the app uses it yet.
>
> **Read.** P1.3, P1.4, P1.5, P1.6 (`outcomeOf` and its table only), P4.0. Spec §7.6, §10. `src/server/work/artifactRpc.mjs`,
> `artifactSchema.mjs`, `artifactBook.mjs` (`rowOf`, `pageOf`, `prune`), `src/server/requests/AGENTS.md`.
>
> **Build.** `src/shared/pageChanges.mjs` + `.d.mts`; `src/server/work/pageChanges.mjs`; the two tables; the four channels; the
> `page.changes` event; the capability; `window.api` methods (`artifactsPageChanges`, `…Write`, `…Sent`, `…Checked`,
> `onPageChanges`) in `api.ts` and `httpApi.ts`; an in-memory version in `demoWork.ts`; removal in `prune`; the contract
> inventory (a case, or a reason a person can check).
>
> **Constraints.** Follow P1.4 to the letter: the box derives the lineage, ignores client-set `state` / `sent` / `outcome` /
> `rev`, never alters a sent change, gives the numbers. Pure validation in `src/shared`, no new dependency. Task 1a has small
> edits in `artifactBook.mjs` and `workTypes.ts`: put new types in `pageChanges.d.mts`, touch neither more than needed.
>
> **Done when.** Tests show: each cap accepted at the limit and refused one above, with the plain sentence; a non-page or
> unknown id refused; two writers on different changes both kept; same change, last wins; two writers with the same new
> number end with two numbers; a sent number never comes back after removal; a change edited after Send started stays a
> draft; a sent change can't be rewritten; `checked` twice for one version keeps the first; `outcomeOf` on every row of
> P1.6's table, including "not found, container unchanged" for Delete = `gone`, never `built`; prune removes the lineage's rows
> only with its last version; an existing database opens and keeps its data; no table scan (`artifactPlans.test.mjs`);
> channel list and class 1 error tests updated.
>
> **Browser checks.** None: no screen changes.
>
> **Report.** P4.0, plus the size of a stored change with a 400-point pen stroke.

### P4.2 T2: boards

> **Goal.** Step 2 of the spec, whole: a page with boards opens fitted; you pan, zoom, jump to a board, go full size. On a
> phone the boards stack.
>
> **Needs.** Task 1a merged.
>
> **Read.** Spec §5 and §12 step 2; P1.1, P1.2 (`mantaTools`, `canvas`), P1.8, P2.1, P2.2, P2.4 (lines 614–709), P2.5, P4.0.
> `pinScript.mjs`, `framedHtml.mjs`, `pageEndScript.mjs`, `usePageEndSpace.ts`, `PagePanel.tsx`.
>
> **Build.** `pageTools/index.mjs` (joining, comment stripping, bare-context test) and `canvas.mjs`; the served page gets them.
> The canvas works by itself once the page is in a frame, without waiting for the app. Zoom figure in the canvas corner.
> `pageTools.ts` with `mantaTools` and `canvas` only, `PAGE_TOOLS = false`; the app sends the whole
> `mantaTools` message with `tool: "use"`, `can: "none"`, `changes: []`, and `do` for Full size. Full size button in the head, drawn only when the frame said `zoom`
> and not `narrow`. Pins follow the canvas while it moves and are not drawn where it clips them. `deliver`: description and answer
> line of P1.8. Convert one real mockup of `docs/screens` with 2 to 4 designs as the fixture.
>
> **Constraints.** No toolbar, no Hand button and no H key yet: they come with T5; Space + drag, and dragging what is not a
> control, work now (§5). In the page a plain wheel scrolls the page. Below 760 px no transform at all. Leaving full size
> returns the page's markup exactly. A page without boards is byte-for-byte as today apart from the script. The message box
> stays where it is in this task.
>
> **Done when.** Every line of §12 step 2 has a test or a browser check, plus: 12 boards at 1440 × 900 are readable enough to
> choose from (screenshot; state the zoom); a page with boards and no canvas mark is a plain page and the agent is told; a
> board added by the page's script later is included; the public copy and the top-level page (iPhone) get no script effect.
>
> **Browser checks** (`scripts/visual/wm-boards-electron.cjs`, the app's own Electron, real mouse, wheel and keys, light and
> dark, served by the real box code as `wm-pins-electron.cjs` does): 1440 × 900, 1024 × 768, 390 × 844 touch; Ctrl + wheel
> keeps the point under the pointer within 1 px; a click in a board reaches it, a drag doesn't; pins stay on their element at
> 30%, 100% and 200%; full size with a pin visible, then back; Esc and Tab in full size; no console message.
>
> **Report.** P4.0, plus script size before and after.

### P4.3 T3: the editing engine

> **Goal.** The three parts that decide whether editing can be trusted: describing and finding an element, showing a preview that
> can be taken back exactly, and working out what a click selects and where a drag lands. No screen, no wiring.
>
> **Needs.** Task 1a merged. Can run beside T2.
>
> **Read.** Spec §7.2, §7.3, §7.6; P1.3, P1.6 ("Finding the element"), P2.1 to P2.4 (lines 713–776, 891–903, 947–1018), P4.0.
>
> **Build.** `src/server/pageTools/locate.mjs`, `layer.mjs`, `parts.mjs`, each one factory touching only its arguments.
> `pinScript.mjs` changes only to hand out its own describe and quote functions: one way to describe an element, not two.
> - `locate`: `describe(el)` → Target; `ref(el)`; `sig(el)`; `nameOf(el)`; `here(target)` (this version); `next(target, edits)` (a
>   later version) → `{ el, how }`.
> - `layer`: `apply(changes)`, `pause()`, `resume()`, `clear()`, `onFault`.
> - `parts`: `pick(x, y, deep)`, `down`, `up`, `siblings`, `slotAt(x, y, el)`, `step(el, dir)`, `placeOf(el)` → Slot, order, words.
>
> **Constraints.** `layer` and `next` as written in P2.2 and P1.6; no thresholds tuned to one mockup. Test on pages the author
> did not write for this: **`docs/screens/servers/freestyle-mockup.html` (redraws by script), `docs/screens/asks/mockup.html` and
> `docs/screens/failed-tasks/mockup.html`**, each with a board mark added by the test in memory.
>
> **Done when.** In a real browser, on each of those pages and on the example with its `data-n` / `data-k` removed:
> - 200 random edits (seeded, seed printed) then `apply([])` gives back the exact markup and every element's position; the test
>   first proves the page differed;
> - the same after the page redrew itself in between; after a text ticked; with `moveBefore` removed;
> - an edit made on one screen never shows on another screen's element; it is back when the screen is back;
> - every selectable part of the page: `describe` then `here` returns the same element, or refuses. Report the refusal rate;
> - `next` on a later version made by the test (reworded, moved, removed, two alike, renamed classes): **no wrong hit**; report how
>   many are found;
> - no part's name is empty; the names of one page are in the report, so a person can judge them;
> - a page that redraws in answer to us raises the fault and stays usable.
>
> **Browser checks.** `scripts/visual/page-engine.mjs`: Chromium for all of it, and once in the app's Electron.
>
> **Report.** P4.0, plus time of one `apply` with 100 changes on the largest page (over 16 ms: say what costs).

### P4.4 T4: notes keep their screen (step 1b)

> **Goal.** A note made on "Sandbox limit reached" says so in the list, reopens that screen, and tells the agent. The box's
> half is done (1a); this is the app's.
>
> **Needs.** Task 1a **and the voice line** merged. Start from what they left; this brief names behaviour, not lines.
>
> **Read.** Spec §4, §6, §8 (anchor only), §12 step 1; P4.0. In `pinScript.mjs` and `pageViewsScript.mjs` on `main`: the fields
> 1a added (`mantaPins.views`, `pin.screen`, mark `screen`, placement `"away"`, `spot.failed`). `pagePins.ts` **drops any message
> with a key it doesn't know**: this task teaches it exactly those.
>
> **Build.** Validators; the note keeps `screen`; marks and `views` are sent; list text "on “Sandbox limit reached”" from the stored
> labels (undeclared: today's text); "away" is not "Not placed": the row says its screen and pressing it goes there; a failed
> choice is named and the note opens anyway; the message carries `screen` inside the fence with labels; a marked spot without a
> question makes no row and no number.
>
> **Constraints.** Only declared choices are replayed; the box's script does it, the app never presses. An undeclared page and a
> box without 1a behave exactly as today. No new control.
>
> **Done when.** The app-side lines of §12 step 1 each have a test; a page's made-up `screen` (too long, unknown choice, 9
> choices, wrong type) is dropped; existing tests pass unchanged except where a marked spot without a question was expected.
>
> **Browser checks.** Extend `wm-pins-electron.cjs`, on `freestyle-mockup.html` served by the box's code: note on the limit
> screen, switch to the usual case, open it from the list → the limit screen is *visible*; the "Start" action was not run; a
> choice made impossible → named, and the note opens; light and dark.
>
> **Report.** P4.0, plus the exact message the agent receives for one such note.

### P4.5 T5: the toolbar and the gestures, in the page

> **Goal.** Everything the approved example does inside the canvas, on real pages: Use, Move, Hand, Text, Comment, Draw; select
> and go deeper; drag, resize, type, delete, draw; by mouse, keyboard and finger. The app still sends
> `can: "none"`, so nothing is visible after this merge.
>
> **Needs.** T2 and T3 merged.
>
> **Read.** Spec §7 whole, §12 step 3, §19 (guides used and the two departures); P1.2, P1.3, P2 whole, P4.0. The example, open in a
> browser: **it is the approved behaviour**; where it and the spec differ, the example wins and you say so.
>
> **Build.** `tools.mjs`, `ink.mjs`, `perfectFreehand.mjs` (1.2.3, with notice); wire them in `index.mjs`. With
> `can: "none"`, or no message at all, no toolbar is drawn and no tool can be on; boards keep working as T2 left them.
> Every gesture ends in one named operation (§7.8: resize, move, setText, remove, mark, comment), one function each, called by
> pointer and keyboard alike: voice will call the same ones. Each sends one message at release.
> On a page with no board: a toolbar with only Use and Comment, which only asks for the tool; the click itself stays
> `pinScript`'s.
>
> **Constraints.** No history, no saving, no bubble, no list here: they are the app's. Comment sends `{note}` with the place. While a
> tool other than Use is on, no page handler sees a click, a key or a touch on the canvas, and the switcher above it still
> works. Letters act only with focus on the canvas or toolbar. Left out stays out (§7.1). No Delete button.
> With Comment on, a click on empty canvas sends `{note}` with `target: null` (the whole mockup); a click on a part or a
> board's name works as above.
> `can: "old"`: Move, Text and Draw are `aria-disabled`, and a press says "This is v3. Open v4 to edit."
>
> **Done when.** `tools`, `keyboard`, `phone` and `locked-frame` checks of the example are ported to
> `scripts/visual/page-tools.mjs`, against pages served by the box's code with a small test parent that plays the app. State
> for each of the four how many were ported, changed or dropped, and why. Plus: one gesture = one message; the drag's picture
> never jumps between release and answer; no answer within 1 s falls back to the last list; every message passes
> `src/shared/pageChanges.mjs`; after any mix of edits Use leaves a mockup whose own controls work; targets ≥ 24 px, 44 by
> finger; visible focus; `prefers-reduced-motion`; contrast ≥ 4.5 in light and dark; typing with an input method (Enter that
> ends a composition does not end the edit).
>
> **Browser checks.** Chromium at 1440, 1024, 780 and 390 touch; the app's Electron once. Fixtures: the example without its
> names, and `freestyle-mockup.html` with one board. Screenshots of each state in §7 "States" next to the example's.
>
> **Report.** P4.0, plus the script's size, and every place where behaviour differs from the example.

### P4.6 T6: changes in the app

> **Goal.** The app's half: the list of changes, undo, saving on the box, the viewer's head, one Send. Notes kept on the box go
> live with this merge; the toolbar stays behind `PAGE_TOOLS = false`.
>
> **Needs.** T1, T2, T4 and the voice line merged. Can run beside T5: the messages are P1.2; test with a scripted frame.
>
> **Read.** Spec §7.1 (head), §7.5 (comment), §7.6, §7.7 (Send), "States"; P0, P1.2 to P1.5, P1.7, P2.6, P5, P4.0.
>
> **Build.**
> - `pageNotesStore.ts` keeps its exported functions and becomes a copy of the box's list with the save queue of P2.6. Box
>   without `page-changes-1`: memory, as today.
> - `usePageTools.ts`: tool (main process told **first**), undo and redo (100 steps, touched changes only), `edit`, `mark`, `drop`,
>   `note`, `step`; sends the real `can` and `changes` when `PAGE_TOOLS`, else `can: "none"`.
> - Head on a mockup: Undo, Redo (once there is something), "N changes", **Send**, Full size. The list is today's Notes list with
>   each change in words and a remove button, the agent's questions first as today.
> - Comment on a mockup opens **today's note popover** at the place, titled "Comment", with Done and Remove. Its microphone stays:
>   it exists today, and the words never enter the page.
> - Other pages: the "Add a note" and "Done" button goes (the toolbar's Comment does it); the "Notes N" button stays when there is
>   something to list; the message box and its Send stay.
> - No message box on a mockup. A `note` with a null target opens the same comment popover for the whole mockup, is stored with
>   `target: null`, and goes into the message as whole-page words.
> - Send: the voice line's function, given all unsent changes; the message of P1.7; the cap at 60,000, checked before sending with
>   "Too long by N characters".
> - "Not saved on the box yet. Trying again." while the queue is failing. Retry a 503 only: a 400 refuses the whole write, so
>   set the refused change aside and send the others. A failed load has its own words, not "Couldn’t save your changes".
> - Drafts made on v3 when v4 arrives: listed under "Made on v3", no preview, still sendable.
>
> **Constraints.** With the switch off, the screen is as today; only the storing differs. Everything a frame sends is validated,
> and `edit` / `mark` / `drop` are accepted only for the tool that is on and never on an older version. Reuse `InputArea`, the note
> popover and the list; build no second one. The page never receives a comment's words (test on the posted message).
>
> **Done when.** Tests for: undo with another device's change in between; a box away for a minute, then back: nothing lost,
> nothing twice; closing and opening the panel mid-queue; a change edited while Send is in flight; the fence: a page-made name, text
> and `text_to` containing backticks, new lines and "Note:" can't leave it; old box; old app with new page script; two pages open one
> after the other never mix.
>
> **Browser checks.** The app's Electron, switch on, real box code with a real database: make each kind of change, quit, start →
> all there and previewed; second window shows a change within 2 s; Send makes one message; note popover at the right place at
> 50% zoom and in full size; switch off: today's checks (`wm-pins-electron.cjs`) pass.
>
> **Report.** P4.0, plus the full message sent for one change of each kind.

### P4.7 T7: the next version is checked, and the switch goes on

> **Goal.** When the agent delivers the next version, each change is measured on it and says what became of it. Then step 3
> goes live.
>
> **Needs.** T5 and T6 merged.
>
> **Read.** Spec §7.7, §12 step 3 whole, §18; P1.6, P1.7, P1.8, P4.0. The example's lines 1206–1255 for the sentences.
>
> **Build.** `check.mjs`; `usePageCheck.ts` with the hidden frame; the outcome in the list, on the pin and in the bubble; "v4 · N answers",
> the list staying closed until it is opened (#2355), the four counts; `deliver`'s `answers` and the text about `keep_id`; `PAGE_TOOLS = true`; the README sections
> on pages; `docs/screens/visual-mockups` fixtures used by the tests.
>
> **Constraints.** Only `built` looks resolved. No preview, no pin and no tool ever in the checking frame. Never place it off
> screen (animation frames stop there). It is removed on answer, timeout, version switch and close. It can't take focus, open a
> link or be read by a screen reader. Only the latest version is measured. A page that never answers says "Not checked yet",
> never an outcome.
>
> **Done when.** `next-version` checks ported, plus an **independent case: a next version of a real mockup written by an agent that
> did not see the tests**, from the real message of P1.7; compare each outcome with the page by eye and report every wrong or
> missed one. **No false "built" is accepted; "not placed" is allowed and counted.** Delete with a reworded element is never
> "built". A page whose screen can't be set says so. Two devices opening v4 together show the same outcomes. v5 looks again at
> what was open in v4. All of §12 step 3 has a test or a browser check, listed line by line.
>
> **Browser checks.** `scripts/visual/wm-page-tools-electron.cjs`: the whole path in the app's Electron, light and dark: open, edit,
> restart, send, v4 arrives, outcomes. The person sees no flicker while v4 is checked. 390 px touch in Chromium. Plain page: Use and
> Comment only. Page delivered before this change: works as a plain page.
>
> **Report.** P4.0, plus the outcome table, and the time from opening v4 to its outcomes.
>
> **On return.** Send the branch to @tech-lead for review before merge. After the release: open one real mockup with boards, move
> one thing, resize one, change one text, Send; on the next version each says what became of it, and a second device shows the
> same list.

---

## P5. For the user

1. **The message box at the foot of a mockup.** Today every page has it. The approved example has none: only the toolbar, the
   list and one Send. Without it, there is no place for words about the mockup as a whole.
   **Answered by the user on 28 Dec 2026: a, approved.**
   - **a. (Recommended)** As in the example, no box; with the Comment tool, a click on the empty canvas makes a comment on the
     whole mockup. That click is new: today's example does nothing there.
   - b. Keep the box as well, with its own Send: two Send buttons on one screen, and the box covers part of the canvas.
   - c. As in the example, and no whole-mockup comment.

To know, no decision needed:

- Mockups already delivered get Use and Comment only. Editing starts with mockups delivered after T2, when agents mark boards.
- The comment bubble keeps today's microphone, which the example doesn't show.
- The outcomes appear when someone opens the new version, not before: only a browser can measure a page.
- Changes are deleted with the page, 90 days after its last version, like the page itself.

Unapproved proposals: none. No money is spent by any task; Freestyle runs are already approved.

---

## P6. Libraries considered

Only needs the spec's §15 doesn't cover. Versions, dates, licences and downloads from the npm registry, 28 Dec 2026 (downloads:
week of 21–27 Dec). Sizes: own esbuild bundle of the whole package, minified / gzipped.

| Need | Library | Version (date) | Licence | Downloads | Size | Verdict |
|---|---|---|---|---|---|---|
| A path that finds an element again | @medv/finder | 4.0.2 (13 Dec 2024) | MIT | 0.94 M | 3.4 / 1.6 kB | No. The pin script already makes and reads paths, and stored notes use that form; two forms would have to be matched. It answers "same version" only, which is the easy half |
| Same | css-selector-generator | 3.9.5 (15 Nov 2026) | MIT | 0.10 M | 10.8 / 4.3 kB | No, same reason |
| Finding a text that changed a little | approx-string-match | 2.0.3 (15 Nov 2026) | MIT | 0.33 M | 1.7 / 0.9 kB | No. Quotes are 32 characters and the 0.8 measure exists and is tested. The one to take if long quotes come |
| Naming an element | dom-accessibility-api | 0.7.1 (27 Nov 2025) | MIT | 203 M | 15.1 / 4.9 kB | No. It gives the full accessible name; we need a short word a person recognises, and most parts (rows, boxes) have no such name |
| Two devices editing | yjs | 13.6.33 (23 Sep 2026) | MIT | 18.9 M | 93.4 / 28.8 kB | No. It merges the inside of a document; here separate changes never collide, and one person editing one change twice is settled by "last wins". It would also make the box's rows unreadable to the box |

Everything else is in the platform: popover and `inert` (guides `toolbar`, `tooltip`, `dialog`, `move-dom-element-without-losing-state`,
`ime-safe-enter-submit`, as in §19), and SQLite, already there. No concrete problem was found that would reopen "selection, move,
resize, text, pan and zoom are our own code".

---

## P7. Risks, and where each is caught

| Risk | Likelihood | Answer |
|---|---|---|
| A real agent doesn't keep the id, and too many changes come back "Not placed" | Real; untested with an agent | T7's independent case counts it. The rule prefers "couldn't check" to a wrong "built", so the harm is a weaker promise, not a false one |
| Mockups that redraw everything on each press lose or misplace previews | Common in our mockups | T3 runs on three of them before any screen exists; the fault state is the fallback |
| Selection feels wrong on real markup (wrappers, odd names) | Likely at first | T3 reports the names; T5 runs on a real mockup, not only the example |
| Chromium 126 differs from the browser used in the probes | Possible | Each of T2, T3, T5, T6, T7 runs once in the app's Electron |
| Heavy page loaded twice for the check (up to 5 MB from the box) | Some pages | Only when there is something to measure, once per version and page size |
| The voice line changes the notes files more than expected | Possible | T4 and T6 describe behaviour, not lines; four tasks don't wait for it |
