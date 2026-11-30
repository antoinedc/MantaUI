# Fleet polish (PR #1786): design QA

- **Date:** 2026-11-29.
- **Reviewed:** branch `fleet-polish-text-hierarchy-simp`. I read the diff to `FleetRows.tsx`, `FleetDetails.tsx`, `FleetPage.tsx`, `SlidePanel.tsx` and `index.css`, and Dev's captures (light and dark, at 900 and 1280, list and Details, plus Agents with an Ended row open).
- **Reference:** `docs/screens/fleet/mockup-v10.html`, now updated to **v10.1** so it matches what is approved below.

**Verdict: CHANGES.** The hierarchy and the Details simplification are approved. Three layout fixes are left: one P1 and two P2.

## The user's feedback, item by item

| Feedback | Built | Verdict |
|---|---|---|
| A project title looks the same as a row label | Group headings (project, agent, "Ended today") are 12 px, semibold, uppercase and muted, like the sidebar's "Workspace". Row titles stay at 14 px / 500, with a muted line under them. | **Approved.** This is a deliberate departure from v10's 16 px headings. The mockup now has it too. |
| The Details panel is too compact; simplify it | Branch, start and end times, the checklist and the "Technical record" heading are gone. Padding is 20 px and sections are 24 px apart. What's left: title, status with spinner, current step, agent, project, asked by, model, subagents, actions. | **Approved.** |
| Don't show the branch | Removed | Approved (no design call needed) |
| The current task spins | Spinner | Approved (as asked; not reopened) |
| Open and close with the Explorer's slide | `SlidePanel` uses the same tokens and the same reduced-motion behaviour | Approved (as asked; not reopened) |

## Changes for Dev

1. **P1: the row whose Details are open isn't marked.**
   - *Now:* with Details open, nothing in the list shows which row the panel belongs to (see `fleet-light-1280-details.png`). Neither does the Agents capture.
   - *Wanted:* the open row (running or Ended) gets a `bg-fill-active` background that runs 12 px past the row on each side, so it isn't flush with the text. Use an inset box-shadow or negative margin plus padding, so the text doesn't move. Its title button gets `aria-current="true"`. The marking clears when Details close.
   - *Test:* open a row → exactly one row has `aria-current`. Close the panel → none does.
2. **P2: titles get squeezed between 560 and 849 px.**
   - *Where:* this is the list width with Details open at 1280, and in a window of about 900 px.
   - *Now:* `TASK_ROW` and `ENDED_ROW` use `minmax(0,1fr) 190px 200px` in this band. That leaves the title about 160 px, so titles and their lines are cut after two lines, while the actions column is mostly empty.
   - *Wanted:* two columns, `minmax(0,1fr) 184px`.
     - Running row areas: `'tt stat' 'who acts'`.
     - Ended row areas: `'body badge' 'body acts'`.
     - In this band the actions sit under the status, left-aligned with it (`justify-content:flex-start`, with `-8px` margin-left so the link text lines up with the status text).
   - *Unchanged:* below 560 (stacked) and at 850 or more (four columns).
   - *Test:* a 620 px list gives the title at least 360 px. "Resume" and "Open session" both fit in 184 px.
3. **P2: an Ended row reads in a different order from a running row.**
   - *Now:* title, then "Dev · Manta · 40m ago" (with the agent name in body colour and medium weight), then the sentence.
   - *Wanted:* title, then the sentence (13 px, muted), then the meta line (12 px, all muted, agent name in regular weight). That is the same order as a running row: title, line, who.

Nothing else changes. Spacing between groups (40 px), the heading summary, badges, the Details width (400 px) and taking the full width below 720 px are all fine as built.

## Things that work and should stay

- **One step between levels:** label, then title, then muted line. The uppercase heading reads as a divider, not as another row.
- **One status column:** the Ended badge sits in the same column as the running rows' status, so the eye scans straight down.
- **Details opens on the outcome:** "Done. Its changes are in the project." comes first, and the facts follow.

## Not checked

- I measured no contrast. The headings use the same `text-muted` token on the same background as existing app text.
- I made no fresh captures of the built app. Dev's captures were enough to judge the work, and the box was under load.
