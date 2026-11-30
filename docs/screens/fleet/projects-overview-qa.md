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
