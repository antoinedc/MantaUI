# Fix design: iPhone chat snippet takes its content's height (2026-12-24, item #562)
Reviewed: `mobile/native/MantaUI/Widget*.swift`, `src/server/framedHtml.mjs`, `src/renderer/work/InlineHtml.tsx`, main @ faf07612.
Choice: **load the snippet in one locked frame inside the phone's web view, and use the height the box's script already reports** - one height rule for desktop and phone, and it also fixes snippets drawn at a third of their size.

## Does the new iPhone app (#515) replace this card?
Not in the code. The four new-app pull requests on main (#2216, #2234, #2236, #2237) change this same app, and none touches the card. The #515 spec (ca20916f) is on no branch I could fetch, so whether it plans a new card is **unverified**. The work below sits under the card's look (loading, height), so a restyle would keep it.

## Problem and root cause
1. **The height never comes from the content.** CONFIRMED (code). `WidgetCard.swift` `WidgetBoxSizeModifier` uses declared height, else ratio, else *the width as a height*, else 120. The box's height script exits when the page is not in a frame (`framedHtml.mjs`, `if (parent === window) return`), and the phone loads the snippet as the top document.
2. **A page with no viewport tag is laid out 980 px wide and shrunk to fit.** CONFIRMED in mobile WebKit 26.5 and Chromium 149; Apple documents the 980 default ([Configuring the Viewport](https://developer.apple.com/library/archive/documentation/AppleApplications/Reference/SafariWebContent/UsingtheViewport/UsingtheViewport.html), updated 2016-12-12). Our tool text never asks for the tag. This is the more common "tall empty box", and the item did not have it.
3. **The live card has no height at all.** CONFIRMED (code): only the dormant states are wrapped in `WidgetBox`; `LiveWidgetCard`'s `.live` case is a bare web view. Same finding as #570, which was folded into this item. The height it really gets on a phone is a HYPOTHESIS until seen in the Simulator.

General cause: the phone kept the old "declared size" contract when the box and the desktop moved to "the page says its height".

## Measured
Phone card 361 pt wide, real box scripts and CSP. Figures are WebKit's; Chromium gives the same within 16 pt. "Box today" is the declared-size rule. Synthetic pages: no stored user snippets were available here. Script and output: `evidence/item-562/`.

| Snippet | Box today | Content today | In a frame, height reported |
|---|---|---|---|
| Four charts, declared 1000x280 | 280 | 1004 (724 cut) | 1004 |
| Same, no viewport tag | 280 | 96, tiny | 1004 |
| Same, width only | 1000 | 1004 | 1004 |
| Before/after, 960x260 | 260 | 604 (344 cut) | 604 |
| Small chart, 520x196 | 196 | 190 | 190 |
| Small chart, no viewport tag | 196 | 70, tiny | 190 |
| `min-height:100vh` + padding | 300 | 360 | 396, then stops |
| Panel added after 400 ms | 120 | 296 (176 cut) | 296 |

## Options
| Option | Right on the cases | Fit | Cost | Verdict |
|---|---|---|---|---|
| **A. Frame + the box's height script** | All of the above; the frame has the phone's width, so no viewport tag is needed | Same contract as desktop; fixes to the script (#239, #241, #258) reach the phone without app work | Medium; no box change | **Chosen** |
| B. Watch the web view's own content size | Never shrinks (content size is at least the frame); 980 px pages stay tiny unless patched | A second height rule | Small | No |
| C. Inject our own measuring script and viewport tag | Yes, but repeats the full-height-page problems that took #226 to #258 | A second copy of a hard script | Medium | No |
| D. Only drop "width as height" and frame the live card | Fixes the 1000 pt box; still cut, still tiny | - | Small | Included in A, not enough alone |

## Build brief for @dev
**Size: M, one pull request, `mobile/native` only.** No server, desktop or tool-text change.

**Start by merging #375's branch** (`needs-build-iphone-a-snippet-wit`, 5049805f5c, built and awaiting review): it already replaces "width as height" with 16:9 in the same code. It can also ship first on its own.

Build
1. **Wrapper.** The scheme handler answers `manta-widget://<id>/card` with a constant page: device-width viewport, no margin, one `<iframe sandbox="allow-scripts" src="manta-widget://<id>/">` filling it, own CSP (`default-src 'none'`, inline style, `frame-src manta-widget:`), and no script in the page. The snippet's own response and CSP stay as they are. The card and the expand sheet both load the wrapper.
2. **Height in.** A user script in the wrapper's main frame only, in `WKContentWorld.defaultClient`, listens for `message`, checks that `event.source` is the frame, accepts exactly `{height: number}`, and passes it to one message handler registered **only in that content world**. Swift re-checks main frame, finite, and clamps to 32...6000. Hold the controller weakly from the handler. Update the "deliberately NO WKUserContentController" comment: snippets still get no bridge.
3. **Navigation gate.** Main frame: only this id's `/card`. Child frame: only this id's document. Cancel everything else.
4. **Height kept by snippet id** in `WidgetLiveStore`, so every state (live, snapshot, placeholder, stopped) and a recycled cell use the same height. Reports from the expand sheet are ignored.
5. **One pure height rule** in `WidgetMetrics`, used by all states *including live*; delete the copy in `WidgetBoxSizeModifier`. Reported height if known; else declared height; else declared ratio; else 16:9 of the card's width when only a width was declared (#375's rule, as on desktop); else 120. Always at most 600 pt.
6. **Past 600 pt**: clip with a fade at the bottom. The existing expand button shows the rest.
7. Apply a new height only if it differs by 2 pt or more, at most once per 100 ms, last value wins.
8. Update the "never from content" comments and `docs/screens/widgets/conformance.md`.

Out of bounds
- No new button: desktop's Show all / Show less is not part of this.
- No change to the height script, row ids, row order, or the two-live-snippets limit.
- No `allow-same-origin`, no handler in the page's world, no token near the web view.
- Not in this PR: snippets are missing after the app restarts, because the phone ignores the `view.widgets` the box already sends with the transcript (found by reading; noted on #562).

Settled
- 600 pt, not desktop's 300: a phone stacks what desktop shows side by side, and the phone has no Show all. It is one constant.
- An older box sends no height: the card stays at its starting size. No error state.
- Links stay inert, as today.

Do first: a Simulator spike of steps 1 and 2 (`ios-mantaui` plugin). Linux WebKit proves layout and reporting, not the custom scheme inside a frame or the content-world handler. **If either fails on iOS, stop and return to @tech-lead.**

Acceptance
- Unit tests (`test-unit`): the height rule for each input, width-only gives 16:9, cap, clamp, malformed or wrong-frame message ignored, 2 pt step, height survives live -> snapshot -> live.
- Simulator, light and dark, a screenshot for each table row: nothing cut below 600 pt, no empty space over 16 pt except the `100vh` page, text at normal size without a viewport tag.
- Reader at the bottom stays at the bottom when a card grows; reader scrolled up does not jump. If the list can't hold its place, stop and return; don't patch the list.
- Expand sheet: a 1004 pt snippet scrolls to its end; rotation re-fits.
- Security: a snippet that reads `window.webkit.messageHandlers`, touches `parent.document`, navigates the top page or fetches a URL gets nothing.
- Independent case (not the trigger): the late-added panel grows the card to 296 pt.

**On return: when @dev returns the branch, send it to @tech-lead for review**, with the Simulator screenshots. After release: open one wide and one no-viewport snippet on a real iPhone.

## Decisions for the user
None needed to build. Optional later: Show all / Show less on the phone, as on desktop.

## Unverified
- Everything on real iOS, including today's live-card height.
- The #515 spec's plan for this card.
