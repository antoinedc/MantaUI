# Fix design: stale scroll checks on the routine pages (2026-12-24)

Item #489. Reviewed at origin/main fe321400: `scripts/visual/wm-routine-report.mjs`, `wm-routine-settings.mjs`, `wmPairs.mjs`, `RoutineReportPage.tsx`, `wmShell.css`, `wmChrome.css`.
Choice: **the page is right, the check is wrong. Scroll and measure the element that really scrolls, everywhere the same assumption is made.**

## Problem and root cause (CONFIRMED in Chromium 149, headless, Linux)
The window redesign (#2047, 9fa39531) made `.wm-screen` clip (`wmShell.css:89-93`) and moved scrolling into its child `.wm-scroll` (`wmChrome.css`). The checks still scroll and measure the outer element, or the document, neither of which can scroll now.

The page itself, scrolled with a real mouse wheel (`evidence/item-489/probe-fe321400.txt`): a long report reaches its end (1704 of 1704 px at 1300 px wide, 3335 of 3335 at 390), the composer stays at the window's bottom (0-1 px), and the last line stops 28 px above it. Same in light and dark. The settings page also reaches its end with its Save bar in place.

One check fails, but others pass without testing anything:

| Check | Today | Shown by |
|---|---|---|
| "a long report scrolls the page" (`wm-routine-report.mjs:74`) | Red, wrongly | outer scroll range 0, inner 1704 |
| "composer still there at the end" (`:71-73`), "Save bar still there at the end" (`wm-routine-settings.mjs:170-172`), the `long` screenshot | Never scroll: they repeat the check at the top | scroll position stays 0 |
| "the page does not scroll sideways" (`wm-routine-report.mjs:86`) and "390 px: no sideways overflow" (`:117`, `wm-routine-settings.mjs:200`, `wmPairs.mjs:196`, and the same expression in `wm-project`, `wm-polish`, `wm-failed`, `wm-sheet-expand`) | Blind to a page that is too wide | content 1224 px too wide at 390 px: document reads 0, inner reads 1224 |

## Options
| Option | Failing case and neighbours | Cost | Verdict |
|---|---|---|---|
| Change the one selector that fails | Goes green; the blind checks stay blind | 1 line | Rejected |
| Make the outer element scroll again | Undoes the approved window design (the top bar would scroll away) | App change | Rejected |
| **Measure the real scroller; one shared sideways measure in `wmPairs.mjs`** | Fixes the red check and the blind ones | About 8 small edits, scripts only | **Chosen** |

The sideways expression appears in seven files, so a shared function is due. The "scroll to the end" code exists twice: leave it in each script.

## Build brief for @dev
- **Goal:** both routine scripts pass on main, and go red when the page can't scroll, the bar isn't docked, or content is too wide.
- **Build**, only in `scripts/visual/`:
  1. `wmPairs.mjs`: export `sidewaysOverflow(page)`, the largest of the document's overflow and that of every visible `.wm-scroll`. Use it in `narrowChecks` and in place of the document-only expression in `wm-routine-report`, `wm-routine-settings`, `wm-project`, `wm-polish`, `wm-failed`, `wm-sheet-expand`.
  2. `wm-routine-report.mjs`: `toEnd` turns the mouse wheel over the left edge of `${SCREEN} > .wm-scroll`, then waits until its position is at the end. The scroll check asserts it moved more than 50 px, is within 1 px of the end, and the report's bottom is at or above the composer's top.
  3. `wm-routine-settings.mjs`: the same wheel scroll before "still there at the end of the page", and assert the end was reached.
- **Out of bounds:** no app or CSS change; no looser threshold; no fault switch left in; don't touch `wm-notify` and `wm-settings` (not these pages) or the Electron scripts.
- **Settled:** use the wheel, not `scrollTop`: setting `scrollTop` also works on a page a person can't scroll (`overflow: hidden`). If the end isn't reached, report a failed check, don't throw. Keep the pointer at the left edge so no table takes the wheel.
- **Acceptance:** the six scripts, plus `wm-artifacts` (it uses `narrowChecks`), exit 0 in both themes. Then three temporary faults, each red in both themes, removed after; paste the FAIL lines:
  - `.wm-scroll { overflow: hidden }`: the end is not reached, on both pages;
  - `.wm-rr-dock, .wm-savebar { position: static }`: the docked checks;
  - report card and settings form `min-width: 1600px`: the sideways checks (the independent case: all green today).
- **Size:** S, one PR. No release needed.
- **On return:** @reviewer checks the branch, including the fault runs.

## Trial (temporary edits, reverted)
With the edits above in rough form, all scripts named in the acceptance exit 0, so no real overflow was hiding behind the blind checks. Faults: `evidence/item-489/trial-faults.txt`; each went red where expected. The can't-scroll fault was tried on the report page only, and the "last line above the composer" assertion was measured by the probe, not tried as a check.

## Found on the way (filed separately)
- App bug: right-click on a session row opens its menu and releasing the button closes it at once. `wm-sessions` is red for this on main.
- None of these browser scripts runs automatically; #342 covers the Electron ones only.

## Decisions for the user
None.

## Unverified
- Measured in headless Chromium on Linux, not in the desktop app's own Electron, nor on macOS or Windows.
