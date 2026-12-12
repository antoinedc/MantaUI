# Finding topics in a project chat — options weighed (2026-12-12)

Clickable comparison: `docs/screens/consolidated-work/topic-navigation-proposals.html`. The bar at the top switches between Today, A, B, C and D,
the project (envie 60 topics, ronda 12, mantaui 3, none), the window width and the theme. Topic titles are real, taken from the box's topics store.
Statuses, agents and the waiting items are made up for the mockup. This is a proposal only: nothing is approved and nothing goes to @dev until the user picks one.

## Problem

- **Who:** the founder in a project chat with many active topics (envie ~60, mantaui ~28, ronda ~24).
- **Need:** see what waits on him and what is moving, then get to any topic by name.
- **In the way:** today's row (chips-r5) shows 3–4 truncated chips. Every other topic means scrolling sideways and hovering titles one at a time.
  A topic's state is a 7 px dot. A waiting topic can read just "Waiting on you": `TopicCard` and the All topics row both drop the item when the
  box sends no `waiting.text` (kinds `tracker` / `failed` / `ask` often have none). That is probably the envie case he reported.
- **We'd know it worked when:** every waiting item can be read without opening anything, and any topic is reached in two keystrokes or one click,
  with 3 topics or with 60.

## Proposals

| | What you see | At 60 | Waiting / in progress | Keyboard | Cost |
|---|---|---|---|---|---|
| Today | Pinned red chips + a sideways row | 3–4 visible | "?" chip, item hidden / dot | ← → chip by chip | — |
| A · Topic list | All topics panel open by default on a wide window, with search; only the "Replying in … ×" chip stays above the box | Whole list, scrolls down | Own sections, item in full + Answer / who · how long | Search, ↑ ↓, Enter, Esc | ~310 px of width; reverses round 3's "panel closed by default"; Explorer/Artifacts share the slot |
| B · By status | Three count buttons above the box; each opens that group's list | Always 3 buttons | Red/blue counts; item one click away | ← → groups, ↓ into list | No names at rest; no search |
| **C · Find a topic (recommended)** | Waiting items as lines above the box (max 2, "+N more"), then one "Whole chat ▾" switcher with counts beside it; the switcher opens a search + grouped list | Same height at 3 or 60; type to filter | Item in full on screen + Answer / blue count, who · how long in the list | ⌘J (proposed) or Tab+Enter, type, ↑ ↓, Enter, Esc | Waiting lines take up to ~130 px; one new list control |
| D · Colour + wrap | Chips wrap onto two lines, coloured initials per topic, "Show all" | ~8 shown | Border colour; item hidden | ← → | 8 colours repeat; most envie titles start "Reel…" so initials collide; colour fights red/blue status |

## Recommendation: C

It stays the same at 3 or 60 topics and keeps the chat full width. It puts what is waiting on screen in plain words, with a way to answer it, and
finding a topic becomes typing part of its name. Its list reuses the All topics row (dot, title, one line), so a topic reads the same everywhere.
A is the alternative if he wants every topic visible all the time.

## Existing or new (C)

| Concept | Exists? | In C |
|---|---|---|
| Topic statuses, sidebar dots | Yes (`TopicDot`, `SessionDot`) | Reused |
| "Replying in … ×" selected chip, focus line, Esc back | Yes (`TopicChips`, `TopicFocusHeader`) | Reused; the chip is the switcher's selected state |
| All topics panel row (dot + title + one line) | Yes (`AllTopicsPanel` `Row`) | Reused in the switcher's list |
| All topics button for Done / Older | Yes | Unchanged |
| Scrolling chip row (`useChipRow`, pinned chips, fades) | Yes | **Removed** |
| Waiting lines above the box | No | **New**: UI only, from `waiting` |
| Words for a waiting item without text | No (shows a bare "Waiting on you") | **New, derived** from `waiting.kind`: "A question for you", "Work stopped — decide what next", "An item for you in Needs you", … |
| Topic switcher (popover + search, grouped list) | No | **New**: UI only, filters the thread's topics on the client |
| ⌘J to open it | No (⌘J is free in `App.tsx`) | **New**: proposal, needs the user's OK |

No new data, no box change.

## Platform notes (for the hand-off once one is chosen)

The switcher is a `popover="auto"` anchored to its button (CSS anchor positioning, available in the desktop's Chromium 126 through `anchor()` insets).
The search is a combobox (`aria-activedescendant` over a `listbox`). The waiting lines are plain buttons. Guides: `viewport-aware-dropdowns`, `toolbar`
(the B variant's roving focus), `forms` (the search field).

## Not in this round

- Background-job cards of other topics showing while a topic is selected: a filter bug, reported separately to @dev.
- The envie "waiting" topic that shows nothing: the derived words above fix the display. Whether the item is still really open is the stale
  Needs-you investigation @tech-lead is running.
