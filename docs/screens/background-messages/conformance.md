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

# iPhone (mobile/native) — conformance notes

Built from `proposals.html` A then B and `wire-contract.md`, to the desktop's behaviour (`src/renderer/backgroundMessages.ts`). The pure planning is
`MantaUI/BackgroundMessages.swift` (tested on Linux, `BackgroundMessagesTests`); the mapper puts the plan in the list as one `TranscriptBlock.background`
per row (`BackgroundRowViews.swift`, `BackgroundTranscriptTests` on the Mac). No capture or simulator run was possible from the box: the looks are
**not** compared against the mockup yet.

- **One row id per row or block**: `bg-<first background message id>`. A check joining a row updates it in place; the open state is kept apart for a
  row (`bg-src-…`) and a block (`bg-grp-…`) in `TranscriptExpansionStore`, not in the recycled cell.
- **Folded replies are nested blocks**, not hidden rows, so the list never inserts or removes rows when a row is opened. The live tail, the run summaries,
  the task statuses and the Activity sheet look inside (`flattened`, `deepMapped`). A live tool call of a turn whose earlier part is already folded is drawn as
  a separate live row until the turn settles (it is not upserted into the folded run).
- **An asking row stays flat**: the source row (closed on what was sent) is followed by the reply as ordinary rows. "Asking" = a question tool part in the
  reply, or a live pending question on it (`QuestionRequest.tool.messageID`, remembered for the life of the chat store so an answered question does not fold back).
- **Names**: the chat's schedules and hooks are read once (`schedule:list`, `webhook:list`) when the transcript first holds a check or hook they could name;
  a failed read leaves the row named from the box's wrapper text or by its label alone. Desktop already holds those lists.
- **Opened row**: the sent text is shown in full; the row grows to fit (desktop: a 200px scroll box).
- **`info.background`** is read too (desktop's rule for a message the box posted); the contract lists only `origin`.
- **Open for review**: the "didn't reach the chat" row is not built (out of scope), no new controls beyond the two disclosures.

- **Opened group order (2026-12-14, user request):** an opened block lists its updates newest first, oldest last, on desktop and iPhone. The closed digest is unchanged.
