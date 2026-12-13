# Background messages in a chat — conformance notes (desktop)

Rows: `background-messages-rows` (proposal A; step 2 adds the grouped and older-box rows). Demo state
`?demo&desktop&state=background-messages&variant=<rows|grouped|old>`, fixture `src/renderer/api/demoBackgroundMessages.ts`. Compared with
`npm run visual:compare -- background-messages-rows` (app left, `proposals.html` tab A right, `.chatcol` region). Wire contract: `wire-contract.md`.

Last reviewed: 2026-12-13 (811e4493). Differences left on purpose or open:

## Deliberate

- **The time is in the row, not in the left gutter.** The mockup draws each row's time as the transcript's hover-stamp column (`.stamp`) and hides the
  row's own copy; the app's rows are inside Virtuoso items whose gutter stamp belongs to `MessageRow`, so the row carries its time at the right end of its
  first line (the brief asks for "label · name · cadence · time"). Same value, one place.
- **No "NEW" tags, no "Since you were here" divider, no topic card, no status chips** in the capture: they are page chrome of the proposal page or other
  features (topics) that the demo state does not turn on. The window chrome, sidebar, session header and composer meta row are the real app's.
- **The "didn't reach the chat" row is not built** (the user decision: a separate, later item). The mockup's last row and the "needs box work" tag are absent.
- **A task result keeps today's card** and Manta's follow-up under it stays an ordinary reply (the mockup folds that reply into a one-line disclosure
  under the card; that was not asked for in step 1 and is left as it is).
- **The asking row's one-line preview is the sent text** (a webhook's payload on one line), where the mockup draws a hand-written summary ("Envie 2.4
  rejected — Guideline 2.1"). The box sends no summary and no model is called, so the app shows what was actually sent. The reply and the question card
  below it are drawn open, as in the mockup.
- **The sender's name comes from what the chat already lists** (its schedules and hooks), else from the box's own wrapper text (peer, webhook, plugin
  job name, tracker item title). A deleted schedule reads "Scheduled check" alone.
- **The disclosure marker is the chevron the tool-activity line uses** (`DisclosureChevron`), a native `<details>`/`<summary>`; the open state is kept
  across scrolling and re-renders in the shared expansion store, and the opened body is mounted only while open.
- **No capture shows an opened row**; the open state is covered by `Transcript.background.test.tsx`.

## Open

- The baseline was recorded on a throwaway Freestyle VM with the bundled Chromium; re-record on the maintainer's runner if fonts differ
  (`npm run visual:update`, review the diff).
- The capture is 1440×1300 (taller than the 900 default) so the six rows and the open question fit without scrolling.
