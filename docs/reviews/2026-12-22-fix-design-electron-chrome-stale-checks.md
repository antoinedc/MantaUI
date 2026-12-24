# Fix design: four stale failures in the Electron chrome check (2026-12-22)

Item #303. Reviewed: `scripts/visual/wm-chrome-electron.cjs`, `ProjectTopBar.tsx`, `wmProject.css` at origin/main 48fb1123.
Choice: **the check is wrong, the app is right. Test dragging with a real mouse press, and measure the breadcrumb in a window wide enough to show it.**

## Problem and root cause (CONFIRMED, run in Electron 31 on a VM)
The full check on 48fb1123 gives exactly these 4 failures and 718 passes (`evidence/item-303/check-48fb1123.txt`, 6.5 min). Both come from the one-bar change (#2068, 77b1f5169), which changed the bar on purpose and did not update these two older checks.

| Failure | What the check assumes | What is true now |
|---|---|---|
| Empty part of the bar draggable (`wm-chrome-electron.cjs:329-335`) | The element under the pointer is the bar itself | It is the bar's left wrapper, `.wm-top-lead` (`wmProject.css:14`, `flex: 1 1 0`), which fills the empty space. It sets no region of its own, so the bar's drag region still applies |
| Breadcrumb contrast (`:256`) | "Projects /" is on screen at 1120 px | At 1120 px the bar is 864 px wide, and under 900 px the breadcrumb is hidden by design (`wmProject.css:28-29`, README "Narrowing"). There is nothing to measure |

Real mouse presses (`evidence/item-303/probe-48fb1123.txt`; same result in light and dark, at 1120 and 1440 px):

| State | Press on the empty part | Press on the project's name | Press on a tab | "Project top bar is a drag region" (`:326`) |
|---|---|---|---|---|
| App as is | window takes it (drags) | drags | reaches the tab | green |
| Fault: bar loses drag | reaches the page | reaches the page | reaches the tab | red |
| Fault: left wrapper opts out | reaches the page | reaches the page | reaches the tab | **green: missed** |

So the last row is a real blind spot today. The one-bar check's press (`:959`) does not cover it either: it presses above the tabs, not in the left wrapper (from its coordinates; not run with the fault).

## Options
| Option | Failing case and neighbours | Cost | Verdict |
|---|---|---|---|
| A. Accept the wrapper as "the bar" in the existing assertion | Green now, but breaks at the next wrapper; accepting region "none" says nothing about dragging | 1 line | Rejected |
| B. Walk up from the element to the first one that sets a region | Catches both faults above; misses a no-drag element laid over the bar that isn't an ancestor | ~3 lines | Rejected: still infers what the window does |
| **C. Real press with the script's own `nativeClickAt`** | Tests the behaviour itself, whatever the markup | A frameless window per width; `xdotool`, already needed by the full run | **Chosen** |

Contrast: showing the breadcrumb again at 1120 px would undo an intended layout, and skipping the check when the text is absent would hide a real loss. Measure at 1440 px and keep "no text box on screen" as a failure.

## Build brief for @dev
- **Goal:** the full check passes on main, and it goes red when dragging or breadcrumb contrast is really lost.
- **Build**, only in `scripts/visual/wm-chrome-electron.cjs`:
  1. Remove the `hit` block and its assertion (`:328-335`). Keep the computed-style checks before it.
  2. Add `projectBar(scheme)`, called in the full run and in `CHROME_ONLY=onebar`. For 1120 and 1440 px: `open(scheme, "", { width, frameless: true })`, `openProject`, then:
     - press midway between the right edge of the project's name and the left edge of the tabs: the page sees nothing;
     - press on the project's name: the page sees nothing;
     - press on the current tab (Overview) at the same height: the page sees exactly one press, on that tab. This is the control: without it, a missed press would pass as "drags".
  3. Move the breadcrumb out of `CONTRAST_GROUPS.project` into its own group and measure it in the 1440 px window above. Sidebar labels and body text stay at 1120 px. Give the new screenshot its own name so it does not overwrite `chrome-contrast-project-*`.
  4. At 1120 px, assert the breadcrumb is hidden and the project's name is visible, so the narrowing rule is checked on purpose.
  5. Correct the header comment (`:11`, `:21`) and the contrast comment (`:246`) to match.
- **Out of bounds:** no app or CSS change; no lower contrast threshold; no skip when text is absent; no rewrite of the other checks; no fault switch left in the script.
- **Settled:** compute press points from the elements' boxes, never fixed pixels (#336 is changing the bar's height). Declare any helper before it is used.
- **Acceptance**, on a Freestyle VM (`evidence/item-303/job.sh` is a working setup; Electron's own installer left no binary under Node 26, so the job downloads it):
  - full run: exit 0, no FAIL, both themes;
  - three temporary faults, each making the new check red in both themes, then removed: `.wm-top-project` no-drag; `.wm-top-lead` no-drag (the independent case: today's computed check misses it); `.wm-top-project .wm-crumb` coloured `var(--border-subtle)`. Paste the FAIL lines in the report.
- **Size:** S, one file.
- **On return:** @reviewer checks the branch, including the three fault runs.

## Found on the way (filed separately)
- App: "Projects" in this bar is painted link blue though it can't be pressed. The Team page's `.wm-crumb` rule (`wmTeam.css:59`) is global and wins over the bar's grey. The approved mockup (r9) has it grey. Grey also passes contrast: about 4.61:1 light and 5.07:1 dark, against 4.77 and 6.27 for the blue (sampled from pixels just above and below the text).
- Nothing runs this check automatically, which is why it stayed red after #2068.

## Decisions for the user
None.

## Unverified
- macOS and Windows dragging was not exercised: the presses ran on Linux under Xvfb.
- The new check itself is not written; the probe tested the same presses and faults, but not the contrast fault.
