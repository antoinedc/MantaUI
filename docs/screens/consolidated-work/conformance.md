# Topics in the project chat — conformance notes (phase 3b, desktop)

Rows: `topics-new`, `-two`, `-back`, `-focus`, `-move`, `-panel`, `-outcome`, `-unsupported` (`scripts/visual/screens.mjs`; demo state
`?demo&desktop&state=topics&variant=<moment>`, fixture `src/renderer/api/demoTopics.ts`). Compared with `npm run visual:compare -- <id>`
(app left, `mockup-r4.html` right; the compare script follows the capture's colour scheme, `VISUAL_COLOR_SCHEME=dark` for the dark pairing).

Last reviewed: 2026-12-11 (10ebfdeabe). Differences left on purpose or open:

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
  changes width and a label above it shows the whole title. Regenerated for round 5: `topics-focus-visual-linux.png` (the only pixel
  baseline the round changed: the selected chip's "Replying in" width and the row's scroll); the structure snapshots of all rows read
  `toolbar "Topics"`. The other `topics-*` pixel baselines still match and were not touched. `topics-outcome` is not re-recorded: its structure
  snapshot holds dates computed from "now" and fails on `main` too (filed separately). The capture harness sets `animation: none`, which also
  switches off the scroll-driven edge fades, so the screenshots show a hard cut where the app shows a 24 px fade; the fades are checked by the
  acceptance probe, not by these images. Compared with `chips-r5.html` (the pairing the compare script draws is still `mockup-r4.html`).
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

# Sidebar, phase 3 — conformance notes (live feedback, desktop)

Rows: `workspaces-running`, `-waiting`, `-terminal`, `-transient`, `-manta`, `-mixed`, `-oldbox` (`scripts/visual/screens.mjs`; demo state
`?demo&desktop&state=workspaces&variant=<moment>`, fixture `src/renderer/api/demoWorkspaces.ts`, this box's real workspace names). The region is the
sidebar, compared with the mockup's `#sb` (`renderSb` in `mockup-r4.html`): `npm run visual:compare -- workspaces-running` (`VISUAL_COLOR_SCHEME=dark` for
the dark pairing). `-oldbox` has no mockup on purpose: it is today's sidebar, kept as the baseline the fallback is checked against.

Differences left on purpose:

- **The rest of the real sidebar is drawn around the list.** The mockup's sidebar is Needs you, Fleet, Projects. The app keeps Routines, the Agents
  section (New agent, Manta and the specialists) and "New workspace" between Fleet and Projects, because the brief keeps those controls; so the "Projects"
  heading comes below them and the rows sit lower than in the mockup. The Projects list itself (heading, one row per workspace in the box's order,
  dot + name, the selected one solid with the accent bar) matches.
- **Terminal windows and the one transient row are drawn under their workspace row, as the app's child rows** (26 px indent, the tree connector); the
  mockup has none (its workspaces have no terminals and it draws no old chat on screen). `-terminal` and `-transient` have nothing to compare against there.
- **The dots are the app's.** The mockup draws idle as a faded grey; the app's idle dot is the plain `--tx4` one every other row uses (`SessionDot`).
  Waiting is red and pulsing, running blue and pulsing, as in the mockup; the state is also said in words (visually hidden) so colour is not the only signal.
- **The ✕ (close workspace) appears on hover at the right of the row.** The mockup does not draw it; it is the workspace's existing close action,
  moved from the old group header onto the row with the same confirmation (brief: rename and delete move onto the row).
- **Manta's row** carries the conversation's dot at its right (the lead tag stays); the mockup has no Agents section.

