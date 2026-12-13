# Background messages in a chat — conformance notes (desktop)

Rows: `background-messages-rows` (proposal A), `-grouped` and `-grouped-open` (proposal B: blocks closed and the first one opened), `-old` (an older
box: no origin on the wire). Demo state
`?demo&desktop&state=background-messages&variant=<rows|grouped|old>`, fixture `src/renderer/api/demoBackgroundMessages.ts`. Compared with
`npm run visual:compare -- <id>` (app left, `proposals.html` right: tab A for `-rows`, tab B for `-grouped*`, tab Today for `-old`; `.chatcol` region). Wire contract: `wire-contract.md`.

Last reviewed: 2026-12-13 (5b0791e6). Differences left on purpose or open:

## Deliberate

- **The time is in the row, not in the left gutter.** The mockup draws each row's time as the transcript's hover-stamp column (`.stamp`) and hides the
  row's own copy; the app's rows are inside Virtuoso items whose gutter stamp belongs to `MessageRow`, so the row carries its time at the right end of its
  first line (the brief asks for "label · name · cadence · time"). Same value, one place.
- **No "NEW" tags, no "Since you were here" divider, no topic card, no status chips** in the capture: they are page chrome of the proposal page or other
  features (topics) that the demo state does not turn on. The window chrome, sidebar, session header and composer meta row are the real app's.
- **The "didn't reach the chat" row is not built** (the user decision: a separate, later item). The mockup's last row and the "needs box work" tag are absent.
- **A task result keeps today's card, is never part of a block, and ends one.** The mockup's block lists "Task result · Dev · …" as one of its events and
  folds Manta's follow-up under the card into a one-line disclosure; the brief says task results keep today's card, so the app draws the card and the
  reply as before and the blocks on either side are separate ("4 background updates" twice where the mockup draws one of 5 and one of 3).
- **Grouping has no "didn't reach the chat" line and no "needs box work" tag** (out of scope); a failure is a plugin job that did not finish "done".
  A failed check inside a block shows in red in the closed digest and as "· N failed" in the header (the mockup words it "N didn't go as planned").
- **A webhook that asks is its own row between two blocks**, drawn with its reply and question open (as the mockup does), so the evening reads
  block · row+question · block.
- **The block's rows show their time at the right end** like the single rows (the mockup's block also does).
- **`-old` compares with the mockup's Today tab** (every background message as a typed bubble). The mockup's Today tab is the same evening as the
  fixture, so the two read alike; the demo's app column is scrolled to the end of a taller transcript, which the mockup's is not.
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
