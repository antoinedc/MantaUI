# Research sources: visual QA of the build (PR #1785)

**Verdict: CHANGES.** The build follows the design closely, so these are four small layout fixes and one fixture string. Nothing needs redesigning. The profile sources line is **APPROVED** as built.

- **Build checked:** branch `research-layer-slice-3-settings` @ `7fb97613`. It was built (`npm run build`) and captured with Playwright (bundled Chromium) on a throwaway Freestyle VM.
- **Compared against:** `docs/screens/research/sources.html` and `profile-and-suggestion.html` (`?screen=profile`), captured in the same browser.
- **Captures:** 900 and 1280 px, light and dark, for every `&variant=`:
  - migrated, renamed, fresh, loading, error, unsupported, missing, weboff, limit;
  - savefail, reached by pressing ↓ on Bookface.
- **Interactions captured** on `migrated`: Test → works, the ⋯ menu, Edit…, Remove…, Add source.
- **Profile:** `?demo&desktop&state=agents&researchLine`, agent SEO → Research tab.
- **Result:** 136 captures, no page errors.

**How to read the screenshots:** each file in [`qa/`](qa/) puts the build on the left and the mockup on the right, split by a red bar.

- The mockup draws its own simplified Settings chrome (no eyebrow, no card frame), so differences in the window frame are expected and not findings.
- The mockup falls back to system fonts, so text widths differ slightly.

## Findings (ranked by harm)

### P2 — Built-in rows' controls don't line up with user-source rows
- **Evidence:** [`qa/zoom-row-controls.png`](qa/zoom-row-controls.png) and [`qa/migrated-1280-light.png`](qa/migrated-1280-light.png).
  - On built-in rows, Test, ↑ and ↓ sit 8 px left of the same buttons on Bookface / Bookface posts.
  - The cause is the empty ⋯ slot: it is `w-8` (32 px), but the `IconButton` it stands in for is 24 px wide (`p-1` + 16 px icon).
- **Why it matters:** decision 3 keeps the slot so the columns line up. Ragged columns make the list harder to scan.
- **Fix:**
  - **Where:** `ResearchSourcesCard.tsx`, the built-in placeholder `<span data-testid="source-menu-slot" … className="inline-block w-8" />`.
  - **Change:** `w-8` → `w-6`.
  - **Check:** Test, ↑, ↓ and the switch line up exactly on every row at 900 and 1280.

### P2 — Disabled ↑ (first row) and ↓ (last row) look the same as enabled ones
- **Evidence:** [`qa/zoom-row-controls.png`](qa/zoom-row-controls.png). Row 1's ↑ has the same colour as every other arrow; the mockup dims it.
  - The buttons are disabled, but `IconButton` only drops its hover fill when disabled. It doesn't change the colour.
- **Why it matters:** the user presses ↑ on the top source and gets no feedback. It reads as a broken button.
- **Fix:**
  - **Where:** `ResearchSourcesCard.tsx`, the two wrapper spans `<span data-move="up-wrap">` and `<span data-move="down-wrap">`.
  - **Change:** add `className="[&_button:disabled]:opacity-40"` to both. Don't change the `IconButton` primitive, so other screens don't move.
  - **Check:** in light and dark, the first row's ↑ and the last row's ↓ are visibly dimmer than the other arrows.

### P2 — The Test result panel has no visible background
- **Evidence:** [`qa/testok-1280-light.png`](qa/testok-1280-light.png) and [`qa/zoom-test-panel-dark.png`](qa/zoom-test-panel-dark.png).
  - The query field, result line and sample float inside the row with no panel around them. The mockup draws a tinted panel under the row.
  - The cause: the panel uses `bg-bg-soft`, which is the card colour, and the list already sits on the card. The panel paints white on white, and the same colour in dark.
- **Why it matters:** the result doesn't read as attached to the row it tested. The sample's grey left rule floats on its own.
- **Fix:**
  - **Where:** `ResearchSourcesCard.tsx`, `<div data-testid="source-test" className="… bg-bg-soft …">`.
  - **Change:** `bg-bg-soft` → `bg-inset`, the same inset token as the `Segmented` track.
  - **Check:** the panel shows as a tinted rounded block in light and dark.

### P3 — "How Manta reaches it" switch stretches the full dialog width
- **Evidence:** [`qa/zoom-dialog-segmented.png`](qa/zoom-dialog-segmented.png) and [`qa/add-1280-light.png`](qa/add-1280-light.png).
  - The two segments sit at the left of a 560 px track that is mostly empty. The mockup's track fits its two options.
  - The cause: `Segmented` is a block-level `flex`, and its wrapper is a plain `<div>`.
- **Fix:**
  - **Where:** `ResearchSourceDialog.tsx`, the `<div>` that wraps `<Segmented label="How Manta reaches it" …>`.
  - **Change:** `<div>` → `<div className="flex">`. The track then fits its content (it already has `shrink-0`).
  - **Check:** in Add and Edit, the track ends just after "Web address".

### P3 — The demo's "skipped" notice doesn't match what the box sends
- **Evidence:** [`qa/renamed-1280-light.png`](qa/renamed-1280-light.png). The renamed variant shows `source "yc-jobs": the url must contain {query} as one query value`.
  - The real migration (`architectSources.mjs`) prefixes every skip with `Skipped a source: `.
  - Without that prefix, the line doesn't say the entry was left behind.
- **Fix:**
  - **Where:** `demoResearch.ts`, `renamed` fixture.
  - **Change:** use `Skipped a source: source "yc-jobs": the url must contain {query} as one query value`, the exact string the server produces.
  - **Check:** the demo and its baseline show what a user will actually see.

### Not blocking: the Web row's description shows internal tool names
- **What it says:** `Anything; discovery; official docs with site: (use the websearch tool; read pages with research_fetch)` (`src/shared/researchSources.mjs`).
  - The row shows the description agents read, which is intended (decision 3). This one, though, is written for agents and is the only row that reads like an instruction.
- **Recommendation:**
  - drop the parenthetical from this description, if the research base block already tells agents which tools to use;
  - otherwise leave it.
- This changes what agents read, so it is a call for the lead or the user, not a visual fix. Not part of this verdict.

## Declared deviations

| Deviation | Decision | Why |
|---|---|---|
| No drag handle | **Accept** | Visible ↑/↓ were always the primary path for keyboard and pointer (decision 4). The grip was an extra. The position number in its place reads well. Pointer drag can come later without changing the layout. |
| Migration notices shown verbatim | **Accept** | The contract gives `notices: [string]` with no structure. Parsing the box's sentences in the renderer to rebuild the mock's wording would be brittle, and it would go wrong the day the server rewords one. The bold summary line ("N sources moved here from the Architect: … Every agent can search them now.") carries the important part. The rest reads fine as a list, as long as the demo uses the real strings (finding P3 above). |
| Per-device "Hide this note" | **Accept** | This was open decision B's recommended option. The label "Hide this note" plus the status line "Note hidden on this device" make the scope clear. |

## What matches and should stay

- **Hierarchy and wording:**
  - intro;
  - the "Sources, in priority order · N of 20 of your own" header with Add source on the right;
  - the Private / Outside legend;
  - rows showing name, mono id, label, description and meta line.

  All of it matches the mockup's copy word for word, in both themes and at both widths.
- **States:**
  - **Empty (fresh):** the dashed hint with Add source. ([`qa/fresh-1280-light.png`](qa/fresh-1280-light.png))
  - **Loading:** skeleton rows.
  - **Load error:** a danger callout with Try again.
  - **Older box:** `UpdateBoxNote`.
  - **Missing secret:** a warn line, plus "Add it in Secrets".
  - **Web off:** the row dims, and the warn line reads "Off: agents can't search the web".
  - **At the limit:** Add is disabled, with the reason under it.
  - **Save failed:** the red line reads "Couldn't save the new order: … The list is back to how it was; try again."
- **Dialogs:**
  - Add and Edit follow the field order, help text and footer.
  - Unticking Private in Edit shows the "Outside: …" consequence line.
  - Remove keeps its confirmation, with the exact copy.
  - The ⋯ menu offers Edit… and Remove… only on your own sources.
- **The reserved "Saved" line:** it sits above the list, so a save never shifts the rows.
- **Profile sources line:**
  - it sits at the top of the Research tab;
  - it shows "Searches, in order" with lock icons, "Library 214 entries · 12 saved by SEO", and "The same for every agent on this box. Change in Settings → Research sources";
  - it wraps cleanly at 900 px and reads well in dark ([`qa/profile-1280-light.png`](qa/profile-1280-light.png), [`qa/profile-900-dark.png`](qa/profile-900-dark.png)).

## Not checked

- **Narrow widths:** 420 px and the ≤ 820 px Settings layout were outside the requested 900 / 1280.
- **Test failure:** the Test-failed state and Test on a built-in had no demo variant, so they were not captured.
- **Add refused:** the Add-refused field errors were not captured, because I didn't type invalid values.
- **Keyboard and screen readers:** focus order and screen-reader output were reviewed in code only, not driven.
- **Impeccable launcher:** not run, because it lives under Manta's own folders. The judgement here rests on the mockups, the screenshots and the component source.
