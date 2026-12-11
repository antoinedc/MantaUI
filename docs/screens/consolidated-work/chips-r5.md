# Topic chips, round 5: a scrolling row, a hover that doesn't move, eased widening

Prototype: `docs/screens/consolidated-work/chips-r5.html`. Open it in a browser; the bar at the top switches between Round 5 and Today (3b),
project (Tenanture / Envie / Two topics), width, theme and reduced motion. Once approved, the prototype wins on looks and motion over
`mockup-r4.html` for the chip row only. Everything else in r4 stands.

## Problem

- **Who:** a founder in a project chat with several topics running (Tenanture: 8).
- **What they need:** read a topic's full title and pick it, then go to the next one.
- **What's in the way:** hovering a chip makes it wider and the others narrower. When the pointer moves on, the row reflows, so the chip
  under the pointer is whichever one now sits there, not the one the founder was aiming at. The widening snaps with no easing on the
  app's Chromium (126 has no `interpolate-size`). Topics past the fourth are hidden behind "+N", which opens a panel instead of showing them.
- **How we'd know it worked:** with the pointer on a chip, the chip under it never changes until the pointer moves to another chip. The
  founder can reach every active topic from the row by scrolling it, without opening All topics.

The user decided three things: the row scrolls instead of "+N", widening animates, and moving to the next chip doesn't jump.

## Options weighed (pointer hover)

| | How it works | Next chip after a widened one | Verdict |
|---|---|---|---|
| A · Overlay in place | The full title is drawn as a layer on top of the chip, extending over its neighbours. Nothing reflows. | Hidden under the layer. Moving right means crossing the whole layer, so the pointer lands one or two chips further on. | No: same miss as today, just without the motion. |
| B · Hint above, chips never change | Chips keep their width. The full title appears in a small label above the chip. | Exactly where it was. | Most stable, but there is no widening at all, and the user asked for smooth widening. **Kept for reduced motion.** |
| **C · Widen in place, toward the side with room (chosen)** | The hovered chip eases to its full title. Chips never shrink to make room: the row scrolls instead. A widened chip stays wide until the pointer leaves the row. | Right at the widened chip's edge, not moved, and it widens in turn. | **Yes.** Nothing between the start of the row and the pointer ever changes size, so the target can't move under the pointer. |

Why C holds in every direction:

- **Moving right:** the chip you enter widens to its right, and the chips you passed stay as they are, so the new chip stays under the pointer.
- **Moving left:** the chip you enter widens to its right, pushing only the chip you came from, so its left edge (under the pointer) stays put.
- **No room on the right:** the chip widens to the left instead, and the row scrolls with it frame by frame, so its right edge stays where it
  was (or ends at the fade, but never left of the pointer). Chips further left slide left; the pointer isn't on them.

Checked in a headless browser (Chromium) on the prototype: hover "Duplicate ACH payments…", then move onto "TurboTenant sign-in…". The
second chip stays under the pointer while it widens. In Today's version the same move lands on the chip after it.

## Exact behaviour

### The row

- One row above the composer, in the composer column (680 px in a wide window). Two parts side by side:
  1. **Pinned:** up to two Waiting-on-you chips. They never scroll. At rest the pinned chips take at most half the row; each is capped at
     220 px (today's cap), and at ½ row ÷ n (minimum 96 px) when that is narrower.
  2. **Scrolling part:** every other active topic, in today's order (waiting first, then in progress, then open; see `sortByStatus`).
     A third or later Waiting-on-you chip leads this part.
- **No "+N".** Every active topic has a chip. A selected Older topic keeps its chip, added at the end of the scrolling part (as today).
- The header's **All topics** button is unchanged, but now appears only for Done or Older topics. "More than four active" no longer counts.
- Rest widths (unchanged): a chip shows its whole title up to 260 px (220 px waiting, 300 px selected), then truncates with an ellipsis. A chip
  in the scrolling part is never wider than the space between the two fades, at rest or widened, so a selected chip's × is always reachable.
- Chips never shrink to make room for another chip. The minimum width and the "others shrink" rule are removed.

### Scrolling

- **Scrolling part:** `overflow-x: auto`, scrollbar hidden. A 24 px fade at each edge appears only when there is more in that direction (it is
  driven by the row's own scroll position).
- **Wheel and trackpad:** a horizontal swipe scrolls the row natively. A vertical wheel or swipe over an overflowing row scrolls it sideways.
  `Shift` + wheel works as usual. While the pointer is on an overflowing row, the chat behind it doesn't scroll. When the row doesn't
  overflow, the wheel scrolls the chat as before.
- **No scroll snapping.** Chromium re-snaps when a snapped element changes size, which would move the row under the pointer as a chip widens.
- End padding of 24 px lets the last chip scroll fully clear of the right fade.
- **Selected chip kept in view:** after a selection, after the row is drawn again, and when the window is resized, the row scrolls (only the
  row) so the selected chip sits clear of both fades. Clicking a chip that is half under a fade selects it and brings it into view, along with
  part of its neighbour.
- When the pointer leaves the row, a scroll made only by widening a chip to the left is undone, smoothly. A scroll the founder made by wheel or
  swipe stays.

### Pointer

| Step | What happens |
|---|---|
| Pointer rests on a truncated chip for 120 ms | It eases to its full title (200 ms, ease-out), to the right; if that would pass the right fade, to the left as described above. A quick sweep across the row widens nothing. |
| Pointer moves to another chip | The new chip widens the same way. Widened chips stay wide. |
| Pointer leaves the row for 250 ms | Every widened chip eases back together (160 ms), and the row returns to where it was (see Scrolling). Coming back within 250 ms cancels this. |
| Chip already shows its whole title | Nothing changes on hover except the existing hover border. |
| Click | Toggles the selection, as today. Widened chips stay wide, so the click itself never moves the row. The selected chip gains "Replying in" and ×, growing to its right. |
| Wheel over the row | Scrolls it. The chip now under the pointer widens after 120 ms, like any other hover. |
| Touch | No hover widening. Tap selects; swipe scrolls. |

Widened width = the full title, capped at the space between the fades (scrolling part) or ¾ of the row (pinned).

### Keyboard

- **One tab stop** for the whole row (`role="toolbar"`, `aria-label="Topics"`): the selected chip, otherwise the first chip. The row
  remembers the last chip focused.
- `←` / `→` move to the previous or next chip across both parts and wrap at the ends. `Home` / `End` go to the first or last chip.
- The focused chip widens. Only the focused chip is wide: the one you left eases back, since no pointer is involved and nothing can be
  missed. The row scrolls (smoothly, at the same time as the widening) so the focused chip ends clear of both fades.
- `Enter` / `Space` toggle the selection, and focus stays on that chip. `Esc` goes back to the whole chat (unchanged).
- `Tab` / `Shift+Tab` leave the row. Focus leaving the row collapses its chip, unless the pointer is still on the row.

### Reduced motion (`prefers-reduced-motion: reduce`)

- Chips never change width. Nothing in the row moves except by the founder's own scrolling.
- On hover (after 300 ms; at once when moving from one chip to the next while a label is showing) and on keyboard focus, a truncated chip
  shows its whole title in a small label just above it, left-aligned with the chip and kept inside the window. The label goes away when the
  pointer leaves the row, when the row is scrolled, or when focus leaves it.
- Scrolling the row to keep a chip in view jumps instead of gliding. The status dots don't pulse (as today).

### Timings and sizes (constants)

| Name | Value |
|---|---|
| Hover delay before widening | 120 ms |
| Widen / narrow | 200 ms / 160 ms, `--ease-out` |
| Leave grace before narrowing | 250 ms |
| Reduced-motion label delay | 300 ms (0 while one is already showing) |
| Edge fade | 24 px |
| Pinned waiting chips | up to 2, ≤ ½ row at rest, ≤ ¾ row widened |
| Rest caps | 260 normal · 220 waiting · 300 selected (unchanged) |

## States

| State | When | What the founder sees |
|---|---|---|
| No chips | No active topic (new project, or all done) | No row (unchanged). |
| Fits | All chips fit | A plain row with no fades and no scrolling. The wheel scrolls the chat. |
| Overflows | More chips than room | The right fade, plus a chip cut off under it. After scrolling, the left fade too. |
| Waiting on you | 1–2 waiting topics | Pinned red chips at the start, always visible. |
| Many waiting | 3+ waiting topics | Two pinned; the rest lead the scrolling part. |
| Selected | A chip is pressed | Solid chip, "Replying in … ×", kept in view. Its full title is also in the focus line at the top of the chat. |
| Narrow window | Composer narrower than ~500 px | Same rules. With a pinned chip, the scrolling part is small, and a selected chip may show only its first words; the focus line carries the full title. |
| Reduced motion | OS setting | As above: no widening, a label above the chip. |
| Loading / error | The thread isn't loaded | No row (unchanged; `useProjectTopics` draws chips only from a loaded thread). |

## What changes from today

| Today (3b) | Round 5 |
|---|---|
| Up to 4 chips, then "+N" (opens All topics) | Every active topic has a chip; the row scrolls; "+N" removed |
| Hovered chip widens, the others shrink to 44 px | Hovered chip widens; nothing else shrinks |
| Widening snaps on Chromium 126 | Eases (width between measured pixel values) |
| Leaving a chip collapses it at once and the row reflows | Widened chips stay wide until the pointer leaves the row |
| Every chip is a tab stop | One tab stop; `←` `→` `Home` `End` move between chips |
| Waiting chips first, but can be crowded out by "+N" | Up to two waiting chips pinned at the start |
| Reduced motion: chip jumps to full width | Reduced motion: no width change; a label above the chip |
| All topics button also when > 4 active | Only for Done or Older topics |

## Accessibility

- **Name:** each chip's accessible name is its whole title. The text is always in the DOM; the ellipsis is only painting. The
  "Replying in" lead, the "?" and the × stay `aria-hidden`. The status stays in `aria-description` (unchanged).
- **Role:** the container becomes `role="toolbar"` with `aria-label="Topics"`. Chips stay `aria-pressed` toggle buttons. The chips act on
  the chat (they filter it and set the reply target), which is what a toolbar is for.
- **Keyboard:** a single tab stop with arrow keys (`focusgroup`'s behaviour). Chromium 126 has no `focusgroup`, so use the roving-tabindex
  fallback from the `toolbar` guide. Install it only when `'focusGroup' in HTMLElement.prototype` is false. Call `preventDefault` only for
  the keys handled.
- **Focus visible:** the existing 2 px accent ring with a 2 px offset. The scrolling part has 4 px of padding top and bottom and 3 px at the
  start so the ring isn't clipped. `scroll-padding-inline: 24px` keeps a focused chip out of the fades.
- **Scroller not a tab stop:** set `tabindex="-1"` on the scrolling part. Newer Chromium makes a scroller whose children all have
  `tabindex=-1` a tab stop of its own; the prototype hit this.
- **Hidden scrollbar:** the fades plus a cut-off chip are the cue. Keyboard users reach every chip with the arrows, and the row follows focus.
- **Targets:** chips are 28 px tall; the × is 20 × 20 inside a 28 px chip, and the whole chip is the target. That's above 24 × 24.
- **Reduced motion:** no width animation, no glide, no layout change on hover (see above). The label is `aria-hidden`, because it only
  repeats the name.
- **Selection announcement:** unchanged ("Showing *topic*…" through the existing live region, as `useProjectTopics` does today).

## New concepts

| New concept | Asked for, or my proposal | Value to the user | What it takes to build | Decision needed |
|---|---|---|---|---|
| Scrolling chip row (no "+N") | Asked | Every active topic is one scroll away; no panel detour | Renderer only: CSS + a small hook | No |
| Eased widening on Chromium 126 | Asked | The change is visible and calm instead of a snap | Measure widths, transition `width` | No |
| Arrow keys between chips (one tab stop) | Asked | Fast keyboard movement; `Tab` gets past the row in one press | Roving tabindex fallback | No |
| Widened chips stay wide until the pointer leaves the row | My proposal (it is how "doesn't jump" is met) | The chip you aim for never moves | Part of the hook | **Yes: approve the rule** |
| Waiting-on-you chips pinned at the start (up to 2) | My proposal | "Waiting on you" can't be scrolled out of sight | Split the row in two parts | **Yes: pin, or let them scroll with the rest** |
| Reduced motion: a title label above the chip instead of widening | My proposal | Full title with nothing moving | A `popover="manual"` label placed by script (like MoveMenu) | **Yes** |
| Vertical wheel scrolls the row sideways | My proposal (part of "mouse wheel") | Mouse users without a sideways wheel can scroll | A `wheel` listener | No (follows from the request) |

None of these is a control. No setting, button or menu is added; "+N" is removed.

## Open decisions (recommendations)

1. **Hold-wide rule:** a widened chip stays wide until the pointer leaves the row. **Recommend yes.** The alternative (collapse on leave,
   then correct the scroll to make up for it) fails at the start of the row, where there's nothing to scroll.
2. **Pin waiting chips:** **Recommend pinning up to two.** The alternative is to let them scroll with the rest, which is simpler but lets a red
   chip sit out of sight.
3. **Reduced motion:** **Recommend the label above the chip.** The alternative is an instant width change, which moves the row.

## Build-ready changes (for @dev)

Don't start until the user approves the prototype. Front-end only; no server or wire changes. Run tests on a Freestyle VM, not this box.

1. **`src/renderer/topics/model.ts`**
   - `chipSet(thread, selectedId, older)` → returns `{ pinned: TopicSummary[], rest: TopicSummary[] }`: all active topics sorted as
     today, the first `MAX_PINNED = 2` waiting ones in `pinned`, everything else in `rest`, and a selected Older topic appended to
     `rest` if not already present. Remove `MAX_CHIPS` and `overflow`.
   - `showAllTopicsButton`: drop the `activeTopics(thread).length > MAX_CHIPS` clause.
   - Update `model.test.ts`: no cap, pinned split (0/1/2/3 waiting), selected Older appended, and the All topics rule.
2. **New `src/renderer/topics/chipRow.ts`** (pure, unit-tested): `restWidth(full, cap, room)`, `pinnedCap(rowW, n)`,
   `growsLeft(chipLeft, wideW, visibleRight)`, `leftGrowthTarget(startRight, visibleRight, pointerX)`, `revealDelta(chipRect, rowRect,
   fade, width?)`, `nextIndex(i, n, key)`. These are the decisions in the prototype's `measureAll`, `widenUnderPointer`, `ensureInView`
   and keydown handler.
3. **New `src/renderer/topics/useChipRow.ts`:** the behaviour hook, owning only refs and timers:
   - Measure each chip's full width (`width: max-content` with transitions off, one layout read for all chips) on mount, on title or
     selection change, on `document.fonts.ready`, and on a `ResizeObserver` of the row. Store rest and widened widths; write
     `style.width` in px.
   - Keep the widened ids in a ref so a re-render (selection change) keeps them wide.
   - Pointer: `pointerover` with a 120 ms delay; `pointerleave` on the row with 250 ms; the leftward growth keeps the chip's right edge
     on its path with a `requestAnimationFrame` loop that adjusts `scrollLeft` while the width transition runs; restore the hover-start
     `scrollLeft` on leave unless a wheel happened.
   - `wheel` (non-passive) on the row: map vertical delta to `scrollLeft` only when the scrolling part overflows; handle `deltaMode`.
   - Keyboard: the roving-tabindex fallback (toolbar guide). Focus widens only the focused chip and calls the reveal with its widened
     width. Don't use `scrollIntoView({container})`: it isn't in Chromium 126, and without it the call can scroll the chat.
   - Reduced motion: read `matchMedia('(prefers-reduced-motion: reduce)')` live; no widening; show the title label (`popover="manual"`,
     placed from the chip's rectangle as `MoveMenu.tsx` does on 126).
4. **`src/renderer/topics/TopicChips.tsx`:** render `role="toolbar"` → a `.manta-topic-pinned` group and a `.manta-topic-scroller`
   (`tabIndex={-1}`); chips keep their markup, `data-*` hooks, `aria-pressed`, `aria-description` and the Esc handler. Remove the "+N"
   button and the `onOpenAll` prop. Update the header comment.
5. **`src/renderer/topics/topics.css`:**
   - Remove: `interpolate-size`, `max-width: max-content` on hover/focus, the `:has(...)` shrink rule, `min-width: 96px`, `.ovf`,
     `flex: 0 1 auto`, and `overflow: clip` on the row.
   - Add: `.manta-topic-chip { flex: none; overflow: hidden; transition: width 200ms var(--ease-out) }` (160 ms when narrowing), off
     under reduced motion.
   - Add the scroller rules from the prototype: hidden scrollbar, `overscroll-behavior-x: contain`, padding `4px 24px 4px 3px` with
     matching negative margins, `scroll-padding-inline: 24px`, and the `@property --fade-start/--fade-end` mask with
     `animation-timeline: scroll(self inline)`. Scroll-driven animations, `@property` and unprefixed `mask` with `no-clip` all exist in
     Chromium 126.
   - Keep the `manta-topic-chips` / `manta-topic-chip` class names (visual-gate hooks); the new parts get new `manta-*` classes.
6. **`src/renderer/topics/useProjectTopics.tsx`:** stop passing `onOpenAll`. The header button stays.
7. **Tests:**
   - `TopicChips.test.tsx`: no "+N"; every active topic rendered; pinned split; a single tab stop; arrows, `Home`, `End` and wrapping;
     `Enter` keeps focus; `Esc` unchanged.
   - `chipRow.test.ts` for the pure helpers.
   - Check `ChatPanel.topics.test.tsx`, `ChatPanel.topicsMoved.test.tsx` and `useProjectTopics.test.tsx` for `topic-chip-more` or
     4-chip assumptions.
8. **Docs:**
   - `rules.md` §1 table: "Chip" column unchanged; anywhere chips are "up to four then +N", say "a scrolling row, waiting on you
     pinned first".
   - `decisions.md`: add a short "Round 5 · chips" entry pointing here.
   - `conformance.md`: replace the "Chip widening has no animation on today's Electron" note once built.
   - `AllTopicsPanel.tsx` comment: no "more than four".

**Acceptance (each checkable by a test or a look):**

1. With the pointer on a widened chip, moving it onto the visible next chip leaves the pointer on that chip during and after its widening,
   in both directions and at the right edge.
2. No chip changes width when another chip is hovered, except the one hovered.
3. Leaving the row returns all chips to rest width within ~0.4 s, and the row to its earlier scroll position unless the founder scrolled it.
4. A vertical wheel over an overflowing row scrolls the row, not the chat; over a row that fits, it scrolls the chat.
5. Fades appear only on a side with more chips.
6. The selected chip is fully visible (× included) after selection, re-render and resize.
7. One tab stop. `←` `→` `Home` `End` work, and the focused chip ends clear of both fades.
8. With reduced motion, no chip width changes on hover or focus, and the label shows the full title.
9. Up to two waiting chips stay visible while the row scrolls.
10. No "+N" anywhere. All topics appears only for Done or Older topics.

Builds and visual runs don't run on this box. The prototype was checked in a headless Chromium (current, not 126): light and dark, wide and
narrow, reduced motion, and the Today comparison. The behaviour on Electron's Chromium 126 is reasoned from the features used: no
`interpolate-size`, no `position-area`, no `focusgroup`, no `scrollIntoView` container option, and none of them is relied on. @dev should
confirm motion in the app.

## Modern Web Guidance

Guides used (retrieved with `DISABLE_TELEMETRY=1 npx -y modern-web-guidance@latest retrieve …`):

- `tabs` (§ Handling tabs that don't fit → Strategy 1, scrolling): a single-row scroller, `flex: none`, edge fades, keep the selected item
  in view. Departures: no scroll snap (it re-snaps as chips change size), and a manual reveal instead of `scrollIntoView({container})`
  (not in Chromium 126).
- `scrollability-affordance-hints` (§ Fades): the scroll-driven mask with registered `--fade-start/--fade-end`, and
  `scroll-padding-inline` equal to the fade.
- `single-line-overflow` (§ Expand the element; § Fallbacks for `interpolate-size`): widening keeps the whole title as the accessible
  name. Because Chromium 126 lacks `interpolate-size`, the width transitions between measured pixel lengths (the fallback the guide gives,
  made exact by measuring).
- `animate-to-intrinsic-sizes` (§ Fallback strategies, reduced-motion rule): confirms keyword interpolation is limited availability;
  transitions off under reduced motion.
- `toolbar` (§ Keyboard navigation; § Fallbacks for `focusgroup`): `role="toolbar"`, a single tab stop, arrows with wrap,
  `Home`/`End`, the roving-tabindex fallback installed only without native `focusgroup`.
