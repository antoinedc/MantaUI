# Background receipts — conformance notes (desktop)

Rows: `background-chat`, `-open`, `-narrow`, `-focus`, `-error`, `-old` (demo state `?demo&desktop&state=topics&variant=receipts | receipts-error |
receipts-old`, fixture `src/renderer/api/demoReceipts.ts`) and `background-fleet` (`?demo&state=agents&desktop&orphans`), all in
`scripts/visual/screens.mjs`. Spec: `docs/specs/consolidated-work/2026-12-13-fix-design-background.md` §4.

**There is no mockup.** The spec describes the surface in words, so every row has `mockup: null` and the pixel baselines compare the app to its own
approved past only; `scripts/conformance-freshness.test.mjs` skips mockup-less rows, so this record carries no "Last reviewed" sha. What was judged,
by looking at the captures at 1440 px and at 760 px wide (sidebar open):

## What each row shows

- **`background-chat`** — the project chat: a scheduled check and a webhook the box confirmed as automated inputs are source rows (closed `<details>`:
  source, outcome, time; one carries "2 identical repeats merged"); the human messages and every reply are as before. Beside the cards at the tail,
  one closed **Background** line: the newest receipt ("Scheduled check · Waiting for the chat to be free", with the sidebar's pulsing blue dot) and
  "· 2 not delivered" in red text, so a failure is said without opening it.
- **`background-open`** / **`-narrow`** — the line open: the history newest first (its own scroll, max 18 rem), each receipt a closed `<details>`;
  the failed webhook open to its original text, plain text with a long unbroken address wrapping inside the box. At 760 px the summary wraps onto a
  second line rather than cutting the failure count off.
- **`background-focus`** — one topic selected: only its receipts and source rows; the failure that belongs to another topic is a count in the line
  ("· 1 not delivered in other topics"), never listed.
- **`background-error`** — the box failed the read: the transcript is untouched (no source rows), and under the closed line, in words: "Couldn't reach
  the box to read background activity." with **Try again**.
- **`background-old`** — a box without the channels: the chat draws exactly as before; nothing extra (compare `topics-*`).
- **`background-fleet`** — Fleet: the same disclosure above the page's content for failures that reach no chat, grouped by project name (the box's project list, else the names the page's task rows carry; a project neither knows
  — `ronda-…` in the capture — shows its id; none → "Not in a project"). The pixel gate's tolerance (0.2 %) hides a renamed group; the structure snapshot does not.

## Deliberate

- **Only the disclosures themselves are controls.** No menu, setting, dismissal, routing action or badge; "Try again" appears only on a read or a page
  that failed. A source row cannot be dismissed or moved; the ⋯ **Move to topic…** of the existing topics feature still sits under a user message
  that is now a source row (it is the existing seam, not a new control).
- **A focused topic searches the history until it finds its receipt or the history ends** (no page cap); while it searches nothing is drawn, and a
  stalled search (a failed page) is said under the closed line with **Try again**. Failures are counted as "· N not delivered across all topics" until
  every failed receipt has been read; only then is a failure attributed ("in other topics"). A box that repeats a cursor ends the list there: "Earlier
  background activity couldn't be read any further." No capture changes (the demo box returns every receipt on one page).
- **Status is not colour alone.** Failures say "Not delivered · …" in words; the in-progress dot is the sidebar's (`SessionDot` "run"), a failed one a
  static red dot.
- **"Delivered to the chat" never claims the model acted on it** (spec §3.4: posted means it reached the transcript).
- **A source row's text is the message's own**, shown on open (no request); the history's rows read it from `background:detail` on open, once.
- **A box-posted result (job card, outcome), a message with an attachment or no text, and any message no receipt names keep their ordinary drawing.**
- **Motion:** the chevron turn is a CSS transition off under reduced motion; the captures are settled states.

## Open

- Baselines were recorded on a throwaway VM (the repository's usual way); re-record on the maintainer's runner if fonts differ (`npm run visual:update`).
- No row captures a page being read (`Loading earlier background activity…`) or the older-page error; both are covered by `BackgroundActivity.test.tsx`.
