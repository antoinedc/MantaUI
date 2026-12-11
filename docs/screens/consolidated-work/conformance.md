# Topics in the project chat — conformance notes (phase 3b and 4b, desktop)

Rows: `topics-new`, `-two`, `-back`, `-focus`, `-move`, `-panel`, `-outcome`, `-unsupported`, and (4b) `-livecard`, `-livecard-news`, `-livecard-ended`, `-note`, `-livecard-focus` (`scripts/visual/screens.mjs`; demo state
`?demo&desktop&state=topics&variant=<moment>`, fixture `src/renderer/api/demoTopics.ts`). Compared with `npm run visual:compare -- <id>`
(app left, `mockup-r4.html` right; the compare script follows the capture's colour scheme, `VISUAL_COLOR_SCHEME=dark` for the dark pairing).

Last reviewed: 2026-12-11 (9f5c7dfd11bb47f5c8d59c30c3d741bbc65989e9). Differences left on purpose or open:

## Deliberate

- **The founder's overrides are not drawn.** Mockup r4 still draws "Handled quietly · N", "Keep as chat", "Make this a topic" and "Keep here";
  the app draws none of them (spec §11 overrides, brief "Rules for this task"). "Looks related to …" carries only **Move it there**.
  The mockup's "Mock:" buttons and its design-notes tab are page chrome, not product UI.
- **Window chrome, sidebar content and the session header are the real app's.** The mockup draws a bare window with a project list; the app
  shows its own sidebar, the session header (branch, context pill, menu) and the composer's meta row. The rows compare the transcript ·
  chips · composer composition, not the chrome around it.
- **Brand-new project (`topics-new`): the first-use page is built; the composer is not moved into it.** An empty project chat shows "Tell Manta
  what you need in {project}" and the paragraph from `mockup-r4.html` (moment 1), word for word, in place of the Welcome line (owner review item 4;
  any other chat and every old box keep the Welcome line). The mockup draws the box in the middle of the page under the paragraph; here the
  composer stays where it is in every chat, at the bottom of the pane, so only the text is centred — moving the composer would be a layout
  change of the chat pane. The heading uses the `title` type role (17 px) where the mockup draws 20 px, and sits 4 px above the paragraph where the mockup has 6 px: the type and spacing scales have no 20 px / 6 px step.
  Chips and the All topics button correctly do not exist.
- **The ⋯ sits under the right edge of the user message, not to the left of the bubble.** The mockup puts it left of the bubble. The
  transcript rows are shared memoized components whose bubble width is not known to the layer that draws the ⋯, so the ⋯ is placed in the gap
  below the bubble (hover or focus shows it). Same menu, same choices.
- **Chip widening has no animation on today's Electron.** The bundled Chromium (126) has no `interpolate-size`, so a chip jumps to its full
  title on hover and keyboard focus instead of easing; the width, the shrinking of the other chips and the "+N" chip are as drawn. Newer
  Chromium animates it (reduced motion: never).
- **The Move menu is placed by script on today's Electron.** CSS anchor positioning (`position-area`) is declared for browsers that have it; on
  Chromium 126 the menu is placed from the ⋯'s rectangle (same place, same flipping at the viewport edge). The declarative invoker
  (`commandfor`) is not available either, so the ⋯ opens the popover from its click.
- **Motion is not pixel-verified.** Entering and leaving a focus (a view transition), the chip widening, the menu's open and the divider's
  arrival flash are transitions; every row captures the settled state. They are covered by unit tests and are off under reduced motion.
- **Agent work rows show the model by its catalogue name** (`Claude Sonnet 4`), as every other card does, not as `anthropic/claude-sonnet-4`.
- **"Handled quietly" is not here** (the founder's override). The live progress card is: see "Live progress card (4b)" below.

## Live progress card, notes and background labels (4b)

Rows `topics-livecard` (the release's card at the end of the chat), `-livecard-news` (the card moved: the older anchor's message is still in the
transcript and draws nothing), `-livecard-ended`, `-note` (Manta's note, a message a background source sent as one line, and the card) and
`-livecard-focus` (the release topic focused). Same demo state, `&variant=livecard|livecard-news|livecard-ended|note`.

- **The card's header says "Check-ins · {what is watched}", not "Check-ins · every 30 min".** The wire card (`LiveCard`) carries no cadence, and the app does not
  derive one from two timestamps.
- **"Earlier check-ins · N" counts the history lines** (identical consecutive results are already one line, at most 50), not every check made
  (the mockup's 141).
- **Times are clock times, re-read once a minute.** "checked 14:30 · next 15:00" today; another day says "yesterday 14:30" / "Tue 14:30".
  An ended card says "Check-ins stopped · last checked 14:30" with no next time and keeps its final status; the mockup turns it into the outcome card
  (the topic's own outcome card is a separate message, drawn as for any topic).
- **Pinned = the first thing under the focus line, not sticky.** The mockup's pinned block sticks while the chat scrolls. Here the focus line, the pinned card and
  the "Earlier, in …" fold are the transcript's header (3b), which scrolls with the transcript; sticking one card would mean taking the focus line out of
  the scroller (a 3b layout change).
- **No flash on an update, no "new" markers.** The mockup flashes the card when a check-in changes it; the app changes it in place and says it once to a screen
  reader (one polite live region per chat, only when the status text changed).
- **The live-card moments open at the end of the chat, with no "Since you were here" divider.** The divider would scroll the chat up to it and the card, which sits
  at the end, would be off screen.
- **A note and a one-line origin note are not in the mockup** (it posts only outcome cards and the live card). A note is Manta's own text as an assistant
  reply is drawn, with "From the scheduled check-in" in the 12.5 px meta tone under it; a message a background source sent is that same meta line,
  "Manta was asked to check this with you · from the scheduled check-in" (its prompt text is not shown).
- **A box-posted message is not part of the turn before it.** The turn footer ("Reflected for …") used to hang on a topic outcome, a live card or a note
  that followed a reply, stretching the reply's time to the moment the box posted it (`topics-outcome` read "Reflected for 71h58m0s"); the footer stays on the reply now
  (`transcriptView.mjs`). The `topics-outcome` baseline was re-recorded for that.

- **The demo shows no "server not supported" banner.** The topics state uses the Explorer demo's version override (`1.0.0`), so the rows capture the screen, not the skew banner.

## Open

- Baselines for the rows were recorded on a throwaway VM with the bundled Chromium; re-record on the maintainer's runner if fonts differ
  (`npm run visual:update`, review the diff).
- `topics-focus` / `-move` / `-panel` reach their state by clicking real controls; the mockup's moment 3 is used for the pairing.
