# Topics in the project chat — conformance notes (phase 3b, desktop)

Rows: `topics-new`, `-two`, `-back`, `-focus`, `-move`, `-panel`, `-outcome`, `-unsupported` (`scripts/visual/screens.mjs`; demo state
`?demo&desktop&state=topics&variant=<moment>`, fixture `src/renderer/api/demoTopics.ts`). Compared with `npm run visual:compare -- <id>`
(app left, `mockup-r4.html` right; the compare script follows the capture's colour scheme, `VISUAL_COLOR_SCHEME=dark` for the dark pairing).

Last reviewed: 2026-12-11 (6c1f56de). Differences left on purpose or open:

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
- **Chip row: round 5 (`chips-r5.md` / `chips-r5.html`), not mockup-r4.** The row scrolls (no "+N"), up to two waiting chips are pinned, a widened chip
  stays wide until the pointer leaves the row, and the row is one tab stop with arrow keys. The bundled Chromium (126) has no `interpolate-size`, so
  the 200 ms ease is a `width` transition between measured pixel widths (checked in Chrome for Testing 126); under reduced motion a chip never
  changes width and a label above it shows the whole title. The structure snapshots read `toolbar "Topics"`. The row carries
  `focusgroup="toolbar wrap"`; the arrow-key handler and roving tab stop are installed only where the browser has no native focusgroup. Leaving the
  row scrolls it back only as far as keeps the selected chip, and a chip with keyboard focus, clear of the fades. Pixel baselines: the `topics-*` rows
  were regenerated on a Freestyle VM (bundled Chromium); only `topics-focus` changed because of round 5 and was re-recorded (checked against the
  chip look in `chips-r5.html`: same pill, dot, "Replying in" lead and ×). `topics-outcome` also differs on regeneration but only because it
  holds dates computed from "now" (and a sidebar change), so it is not re-recorded here.
- **Screenshots do not show the edge fades.** The capture harness sets `animation: none`, which also switches off the scroll-driven fades, so a
  baseline shows a hard cut at the row's edges where the app shows a 24 px fade. The fades are checked by the acceptance probe (`--fade-start` /
  `--fade-end` at the start, middle and end of the row), not by pixels.
- **The Move menu is placed by script on today's Electron.** CSS anchor positioning (`position-area`) is declared for browsers that have it; on
  Chromium 126 the menu is placed from the ⋯'s rectangle (same place, same flipping at the viewport edge). The declarative invoker
  (`commandfor`) is not available either, so the ⋯ opens the popover from its click.
- **Motion is not pixel-verified.** Entering and leaving a focus (a view transition), the chip widening, the menu's open and the divider's
  arrival flash are transitions; every row captures the settled state. They are covered by unit tests and are off under reduced motion.
- **Agent work rows show the model by its catalogue name** (`Claude Sonnet 4`), as every other card does, not as `anthropic/claude-sonnet-4`.
- **The live progress card and "Handled quietly" are not here** (phase 4 and the founder's override).

- **The demo shows no "server not supported" banner.** The topics state uses the Explorer demo's version override (`1.0.0`), so the rows capture the screen, not the skew banner.

## Open

- Baselines for the rows were recorded on a throwaway VM with the bundled Chromium; re-record on the maintainer's runner if fonts differ
  (`npm run visual:update`, review the diff).
- `topics-focus` / `-move` / `-panel` reach their state by clicking real controls; the mockup's moment 3 is used for the pairing.
