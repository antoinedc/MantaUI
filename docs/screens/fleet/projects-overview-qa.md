# Fleet · Projects overview — typography check of the built page (round 9)

Built: `origin/main` at `ec6b5d5c`, `src/renderer/agents/FleetProjects.tsx`. Compared against the user's screenshot of the live app
(light theme, real data) and the updated mockup `projects-overview.html` (round 9). The previous check of PR #1793 is in git history
(`git show ec6b5d5c:docs/screens/fleet/projects-overview-qa.md`).

Not in scope here, being fixed by Dev on its own branch: the wrong duration ("498897h27m"), removing "Summary by Manta ·", and the
stray trailing "·". This document assumes those are fixed.

## What was wrong

The build followed the round 8 mockup closely. The mockup itself was the problem once real text arrived:

- **Name and headline were the same size.** The project name is `text-title` (17 px, semibold). The headline was 17 px semibold too, and
  longer, so it out-shouted the name. A real headline like "Pilot1 step 3 of 7; r12 checks done, r11 awaits merge" made it worse.
- **The summary was nearly the same size as the headline.** It was 15 px (`text-prose`), only one step below the headline and set
  in the same block.
- **The rule split each project.** The line sat between the project's name and its own text, so the name read as belonging
  to the project above rather than as the title of what follows.
- **The by-line was squeezed under the summary.** It was 12 px, 6 px under the summary, and competed with "More details".
- **"Working now" read like content.** The label was 12/600, the agent name 13/600 and the task 13/400, so three neighbouring weights
  looked the same.
- **The duration is not monospace.** It is Inter with tabular figures (`tabular-nums`); it only looked monospaced because of the
  ten-digit wrong value. Keep it.

## The system (round 9)

One step down per role, using size, weight and colour together. Every value comes from the existing scale in `tailwind.config.js`:

| Role | Size / weight / colour | Class |
|---|---|---|
| Project name | 17 / 600 / `text` | `text-title font-semibold` (unchanged) |
| Headline | 15 / 500 / `text` | `text-prose font-medium` |
| Short summary | 14 / 400 / `text-muted` | `text-body text-text-muted` |
| "Updated …", durations | 12 / 400 / `text-muted` | `text-meta text-text-muted` |
| "Working now" label | 12 / 500 / `text-muted` | `text-meta font-medium text-text-muted` |
| Agent name / task line | 13 / 600 · 13 / 400 / `text` | `text-label` (unchanged) |

Checked in the mockup with the bundled Inter at 900 and 1280 px, light and dark. Each role is recognisable without reading it, and
the two real summaries (Cantina, Ronda) wrap cleanly at both widths. Text colours are the existing tokens, so their contrast is
unchanged (`text-muted` on canvas is well above 4.5:1 in both themes).

## Changes for @dev

All in `src/renderer/agents/FleetProjects.tsx`. Typography and spacing only: no features are added or removed.

1. **P2: move the rule above each project, not under its name.**
   - *Now:* the heading row has `border-b border-border-subtle pb-[10px]`, and the section list is `flex flex-col gap-10`.
   - *Wanted:* remove `border-b border-border-subtle pb-[10px]` from the heading row (both the project sections and "Not in a
     project"). Put `border-t border-border-subtle pt-5` on each `<section data-testid="fleet-project">` and on
     `fleet-project-none`. Change the list to `gap-8`. The space between projects goes from 40 px to 32 + 20 px around the rule, and
     the name now sits with its own text.
2. **P2: the headline drops to one step under the name.**
   - *Now:* `fleet-title` is `mt-[14px] text-[17px] font-semibold leading-[1.35] tracking-[-0.01em]`.
   - *Wanted:* `mt-3 text-prose font-medium leading-[1.4] text-text`, no tracking. Keep `max-w-[60ch] [text-wrap:balance]`, and add
     `[overflow-wrap:anywhere]` for long technical tokens.
3. **P2: the short summary drops to body size.**
   - *Now:* `fleet-short` is `mt-1 text-prose leading-[1.55] text-text-muted`.
   - *Wanted:* `mt-1 text-body leading-[1.55] text-text-muted`. Keep `max-w-[72ch] [text-wrap:pretty]`.
4. **P2: "Updated …" moves to the right end of the heading row.**
   - *Now:* `<p data-testid="fleet-summary-by" class="m-0 mt-[6px] text-meta text-text-muted">` sits under the summary. In an untitled
     (v1) entry it is the `<span class="mt-1 block …">` inside the paragraph.
   - *Wanted:* one `<span data-testid="fleet-summary-by" class="ml-auto whitespace-nowrap text-meta tabular-nums text-text-muted">`,
     the last child of the heading row, after the status. Keep the `title` tooltip. Use the wording from Dev's fix ("Updated 9m ago",
     from `relativeAgo`). Draw it whenever a stored summary is shown, titled or untitled.
   - With no stored summary (writing / couldn't write / never written), the row has no "Updated". The state note stays under the
     factual line, as now.
   - The block under the heading becomes headline → summary → More details.
   - On a narrow list the heading row already wraps (`flex-wrap`); `ml-auto` keeps "Updated" right-aligned on its own line.
5. **P2: "Working now" reads as a label, not content.**
   - *Now:* the `h3` is `m-0 mb-2 text-meta font-semibold text-text-muted`.
   - *Wanted:* `m-0 mb-1 text-meta font-medium text-text-muted`. The first agent row's own `py-[10px]` gives the rest of the space.
     The agent name (`text-label font-semibold`) and the task line (`text-label`) stay as they are.
6. **P3: a little more air above the open-question line.**
   - *Now:* `fleet-question` is `mt-3`, directly after "More details".
   - *Wanted:* `mt-4`.
7. **No change, for the record:**
   - the project name (`text-title font-semibold tracking-[-0.015em]`);
   - More details and its bullets;
   - the decision card;
   - the Quiet heading (`text-body font-semibold`; the mockup now matches it);
   - the duration's `tabular-nums` (Inter, not monospace);
   - the agent badge sizes.

## Acceptance

At 900 and 1280 px, light and dark, in the demo state (`?demo&desktop&state=agents`, Projects view) and on the live box:

- the computed sizes and weights per role match the table above;
- each project section starts with a rule, then the name, status and "Updated …" on one line;
- no by-line sits under the summary;
- a 60-character technical headline wraps without overflowing, and stays visibly smaller than the project name.

Retake the committed captures in `projects-overview-captures/` after the change. The current ones show the round 8 type.

## Proposed for the user to confirm (not part of the changes above)

- None. Nothing on the page needs removing for the type to work.

---

# Design check: refresh icon next to "Updated …" (PR #1795, 2026-11-30)

Checked from Dev's screenshots (demo build, `?demo&state=agents&scenario=busy&refresh[=ms|fail]`, 1280, light and dark, idle / writing / failed,
plus reduced-motion writing), the code in `FleetProjects.tsx` / `IconButton.tsx` / `projectSummaries.mjs`, and the mockup rendered at 1280.
The spinning itself was checked from code only (`motion-safe:animate-spin`); a still image can't show it.

**Verdict: the icon matches; three small fixes, plus a mockup correction (done on this branch).**

## What matches

- **The icon is subtle, as asked.** Lucide refresh at 12px (the size of the "Updated" text), `text-faint` (`--tx3`, same as the mockup), 4px after
  "Updated 12 minutes ago", vertically centred on it, at the right end of the heading row. It reads as part of that line, not as a button row. Light and
  dark both fine.
- **Hit area** is 20×20. Under 24px, but nothing else clickable sits within 24px of it, so it passes WCAG 2.5.8's spacing exception. Acceptable.
- **Writing:** disabled, tooltip "Writing a fresh summary…", spins with normal motion; still under reduced motion with "Writing…" beside it. Focus goes
  back to the icon when it settles. Matches.
- **Failure line:** placed under the heading row, above the headline, 12px regular `text-danger`, `role="alert"`. Placement and weight are right: it is
  noticed without outshouting the project name. Contrast holds in both themes.
- **Better than the mockup, kept:** on a failed or running refresh the build keeps the old summary and "Updated 12 minutes ago". The mockup (Dev's
  edit) hid "Updated" there, because it drew these looks on the *first-write* states. The mockup is corrected, see below.

## Changes for @dev

1. **P2: the reduced-motion "Writing…" runs into "Updated".**
   - *Built:* "Updated 12 minutes ago Writing…" with a 4px gap, reading as one phrase.
   - *Expected:* "Updated 12 minutes ago · Writing…". Render `· ` before "Writing…" only when the "Updated" span is shown (in the first-write state
     there is no "Updated", so "Writing…" stands alone). Same `text-meta text-text-muted`.
2. **P2: the failure sentence stacks two colons.**
   - *Built:* "Couldn’t write the summary: the model refused: OAuth access token has been revoked."
   - *Expected:* "Couldn’t write a new summary. The model refused: OAuth access token has been revoked." In `projectSummaries.mjs` (the
     `Couldn’t write the summary: ${reason}.` line): `Couldn’t write a new summary. ${reason with its first letter capitalised}.` Update the demo's
     `refresh=fail` answer in `demoAgents.ts` to the same text. "No model is available…" and "Couldn’t write the summary just now — try again." stay.
3. **P2: the red line outlives the problem.**
   - *Built:* the error stays until the next press, so after the box's own next write succeeds the page shows "Updated just now" above
     "Couldn’t write a new summary…" — two contradicting statements.
   - *Expected:* the red line goes when that project's summary is next written, by a press or by the box (clear the entry when the section's stored
     summary time changes). It still goes at once on the next press, as now.

## Mockup correction (done here, in `projects-overview.html`)

Dev drew the refresh looks onto the states for a summary that doesn't exist yet. In "Summary couldn’t be written" that showed two failure messages
at once (the red refresh line plus "Couldn’t write a summary just now. Manta tries again in a few minutes."), and both states hid "Updated".
Now:

- New states **"Refresh pressed: writing"** and **"Refresh pressed: failed"** draw the press over an existing summary: "Updated 12m ago" stays; reduced
  motion reads "Updated 12m ago · Writing…"; the failure is the red line with the fixed wording above.
- **"Summary couldn’t be written"** (the box's own failure, no press) no longer shows the red line, which is what the build does.
- "Summary being written" keeps the turning icon (the build also spins it when the box is writing on its own).
