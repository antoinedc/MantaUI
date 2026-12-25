# Start work: a new project or one you have (item #503)

Mockup: `mockup.html` beside this file (clickable; the pink strip on top is the mockup's own control bar).
Spec: `docs/superpowers/specs/2026-12-24-start-work-new-or-existing-project.md` (behaviour, AC numbers, box contract).
Status: **waiting for the user's OK.** Don't build before it: the project chip and the new wording are proposals.

## Problem
- **Who:** someone with at least one project who presses "+" or ⌘N to get something done in it.
- **In the way:** the screen only makes new projects; picking the project's folder opens a second workspace and hides earlier chats.
- **Worked if:** starting from "+" in a project you have adds one chat to it, and never a second workspace.

## Scope
- **In:** the "+" / ⌘N screen (`src/renderer/NewSessionScreen.tsx`), the "+" tooltip (`src/renderer/shell/WmSidebar.tsx`).
- **Out:** iPhone, Sessions → New chat, ⌘T, the Clone screen, the folder picker. No search, no setting.

## Flow
1. **"+" / ⌘N** → the choice: *Your projects*, then *New project*. Nothing preselected.
2. **Click a project** → the box is asked where it starts (row shows a spinner) → the composer, project named, cursor in the message.
   **Browse, or a repository while a message waits** → the composer; the box says which project the folder belongs to.
3. **Project chip** → back to the choice, everything kept. Clicking the same project again keeps folder and branch as they were.
4. **Send** → one new chat opens. **Escape in the message** leaves, as today; nothing was created.

New project costs the same clicks as today: repository 2 (tick, Set up), Browse, Clone and Start from scratch 1 to open.

## States

| State | What you see | Acceptance check |
|---|---|---|
| 2 projects | One line of projects, then today's repositories and buttons | AC-1.1: all visible, nothing preselected |
| 15 projects, long names | Two columns, sidebar order; names cut with "…", full name on hover; buttons pinned | Buttons never scroll away |
| Narrow window (under 520 px of card) | One column; the list scrolls under the pinned buttons | No sideways scroll at 390 px |
| Project chosen | "Your message starts a new chat in **Webapp**." and the project chip first in the row | AC-1.2, 1.3 |
| Known folder browsed | "This folder belongs to **Webapp**. Your message starts a new chat there." | AC-2.1: chat opens in the picked folder |
| Unknown folder browsed | Chip "New project"; "Your message starts a new project in **notes**." | AC-2.2 |
| Coming back with a message or files | The message on one line; every row is one click; no tick boxes | AC-1.4: message, files, model, plan kept |
| Checking a folder | Chip "Checking…"; send off, reason in its tooltip; typing works | Send can't run before the answer |
| Check failed | Red card with the reason and Retry; send off; chip "Choose a project" | AC-3.3: never makes a new project |
| Project's folder gone | Stays on the choice; red card "Webapp has no folder on this box" | AC-3.1 |
| Projects loading | Two grey bars; new-project ways work | |
| Projects failed | "Couldn’t load your projects" and Retry, in place | AC-3.2 |
| Repositories loading / scan failed | Said beside "New project"; projects can be picked | |
| Every repository is a project | "No other repositories to set up."; no "Set up" button | AC-2.4 |
| Creating fails | Red card with the reason; everything kept; send again | AC-3.4 |
| No projects, or an older box | Exactly today's screen: no project area, no project chip, today's words | AC-3.5, 4.1 |

## Wording (all proposals)

| Where | Text |
|---|---|
| Title | "What's up next?" (unchanged: it fits both) |
| Under the title | "Pick a project, or start a new one." · with a message waiting: "Where should this go?" |
| Sections | "Your projects" · "New project" |
| Beside "New project" | "Found 3 repositories that aren’t projects yet." (one: "Found 1 repository that isn’t a project yet.") · "No other repositories to set up." · today's scanning and scan-failed sentences |
| "+" tooltip and label | "New chat or project (⌘N)" (older box: "New project") |
| Project chip | project name · "New project" · "Checking…" · "Choose a project"; label "Project: Webapp. Change" |
| Check failed | "Couldn’t check which project this folder belongs to." with a Retry button. The box's spec text ends in "Try again."; drop those words where the button is shown |

## Components
Reused as they are: `ListRow`, `Chip`, `Checkbox`, `Button`, `Skeleton`, `Card danger`, `ScrollFrame`, `StatusLogo` (`still`), `FolderPickerModal`, the composer.
Project names, order and marks come from the sidebar's own read. No new component.
- Project grid: one column; two from 520 px of card width (container query); 8 px column gap.
- Section heading 13px/600; the sentence beside it 12px in `--tx3`; 20 px between sections.
- The bottom fade while the list has more is the sidebar's (`wmChrome.css`, `.wm-side`).
- The GitHub line moves beside "New project".

## New concepts

| New concept | Asked for? | Value | To build | Decision |
|---|---|---|---|---|
| 1. *Your projects* on the "+" screen | Yes, by the user | Start in a project you have | Screen, plus the box read in spec §7 | None |
| 2. Project chip in the composer | Proposal | Says where the message goes before you send, and is the way back | Screen only | User's OK |
| 3. One-click rows while a message waits | Proposal | Ticking several repositories would drop the message: Set up creates workspaces and sends nothing | Screen only | User's OK |

## Decisions and why
- **The chip goes back to the choice, not to a dropdown.** Same two clicks to change, and a dropdown would repeat the project list and all four new-project ways.
- **The chip always follows the folder.** If you chose Webapp, then browse to a folder of Docs, the chip changes to Docs; for a folder of no project, to "New project". Otherwise the chat would land in one project and work in another. Spec AC-1.3 says the folder behaves as in New chat, which stays in the project; AC-2.1 and 2.2 say the folder decides. This follows 2.1 and 2.2.
- **The worktree box** starts as in New chat (the user's setting) for a chosen project, and unticked for a browsed folder: you picked that exact folder.
- **Clone from GitHub is hidden while a message waits,** because cloning creates workspaces and would drop the message. It is there again once the message is cleared.
- **Start from scratch** gains the chip too, so a message isn't stuck there. The rest is unchanged.

## Accessibility and platform
- Tab order: projects, repositories, buttons. After a choice, focus goes to the message; after going back, to the chosen project's row.
- Chosen row: `aria-current` and a check mark, not colour alone. Busy row: `aria-busy`. Error cards: `role="alert"`.
- Targets at least 24 px; no motion beyond the spinner.
- Guides (modern-web-guidance): `accessibility`, `forms`. No dropdown is used, so `viewport-aware-dropdowns` doesn't apply.

## Must keep
Today's click counts, the unsent message, the folder picker's "One per worktree" question (its chats open in the project's own workspace, AC-2.5), `data-screen="welcome"` and every `manta-*` class.

## Open decisions (don't invent)
1. New concepts 2 and 3 and the wording above. Recommended: as drawn.
2. A message starts a new chat, not the project's current one (spec question 1). Recommended: new chat.

## Not checked
The real app was not run: the mockup was drawn from its code and tokens and checked in Chrome at 1280×800 and 390×844. Not every state was looked at in dark or narrow.
